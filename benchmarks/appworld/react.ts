import { experimentName, type ArmName } from "./constants.js";
import type { EnvClient, RequirementCheck } from "./env.js";
import {
  extractPython,
  observationMessage,
  plainMessages,
  taskCredentialValue,
  type ChatMessage,
  type TaskView,
} from "./messages.js";
import { redactSecrets } from "../kb-qa/live.js";
import { AuthStop, CapStop, secretValues, type ChatModel, type ModelCallContext } from "./model.js";
import {
  fitText,
  STORED_TRACE_FIELD_CHARS,
  type ReflectorCheck,
  type ReflectorStep,
} from "./reflector.js";

export type EpisodeSplit = "held-out" | "train" | "validation" | "audit";
export type StopReason = "completed" | "step_cap" | "cap" | "error" | "interrupted";

export interface EpisodeResult {
  taskId: string;
  scenarioId: string;
  arm: ArmName;
  split: EpisodeSplit;
  success: boolean;
  incomplete: boolean;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  reused: boolean;
  stopReason: StopReason;
  capReason: CapStop["reason"] | null;
  error: string | null;
  runId: string;
  /** Sha256 of the prompt or playbook this row was scored with. */
  candidateHash: string;
  /** Null when this row was written before evaluator counts were stored. */
  passCount: number | null;
  failCount: number | null;
  numTests: number | null;
  difficulty: number | null;
  /** Present when evaluation finished and closing the task still reported an error. */
  closeWarning?: string;
  /** Train episodes only. The reflector reads this, not held-out rows. */
  trace?: ReflectorStep[];
  /** Train episodes only. Requirement checks from the task evaluation. */
  checks?: ReflectorCheck[];
}

export async function runEpisode(input: {
  env: EnvClient;
  model: ChatModel;
  taskId: string;
  arm: ArmName;
  split: EpisodeSplit;
  maxSteps: number;
  messagesFor: (task: TaskView & { sessionId: string }) => ChatMessage[] | Promise<ChatMessage[]>;
  context?: ModelCallContext;
  runId?: string;
  candidateHash?: string;
  secrets?: readonly string[];
}): Promise<EpisodeResult> {
  const opened = await input.env.open(input.taskId, experimentName(input.runId ?? "", input.arm));
  const usage = { input: 0, output: 0, cached: 0, reasoning: 0 };
  let steps = 0;
  const trace: ReflectorStep[] = [];
  const recordTrace = input.split === "train";
  const taskSecrets = (opened.credentials ?? []).flatMap((value) => {
    const credential = taskCredentialValue(value);
    return credential ? [credential] : [];
  });
  const configured = input.secrets ?? secretValues(process.env);
  const secrets = [...new Set([...configured, ...taskSecrets])];
  const deliver = (episode: EpisodeResult, checks?: RequirementCheck[]): EpisodeResult => {
    if (!recordTrace) return episode;
    const stored = checks?.map((check) => storedCheck(check, secrets));
    return { ...episode, trace, ...(stored ? { checks: stored } : {}) };
  };
  const blank = (): EpisodeResult => ({
    taskId: input.taskId,
    scenarioId: opened.scenarioId,
    arm: input.arm,
    split: input.split,
    success: false,
    incomplete: true,
    steps,
    ...usageFields(usage),
    reused: false,
    stopReason: "error",
    capReason: null,
    error: null,
    runId: input.runId ?? "",
    candidateHash: input.candidateHash ?? "",
    passCount: null,
    failCount: null,
    numTests: null,
    difficulty: null,
  });
  const infra = (error: unknown): EpisodeResult => ({
    ...blank(),
    incomplete: true,
    stopReason: input.context?.signal?.aborted ? "interrupted" : "error",
    error: shortError(error, secrets),
  });
  try {
    let messages = await input.messagesFor(opened);
    let completed = false;
    while (steps < input.maxSteps && !completed) {
      if (input.context?.signal?.aborted) {
        await input.env.close(opened.sessionId).catch(() => undefined);
        return deliver({ ...blank(), stopReason: "interrupted" });
      }
      let reply;
      try {
        reply = await input.model.complete(messages, input.context);
      } catch (error) {
        await input.env.close(opened.sessionId).catch(() => undefined);
        if (error instanceof CapStop)
          return deliver({ ...blank(), stopReason: "cap", capReason: error.reason });
        if (error instanceof AuthStop) throw error;
        return deliver(infra(error));
      }
      steps += 1;
      usage.input += reply.inputTokens;
      usage.output += reply.outputTokens;
      usage.cached += reply.cachedInputTokens;
      usage.reasoning += reply.reasoningTokens;
      const code = extractPython(reply.text);
      messages = [...messages, { role: "assistant", content: reply.text }];
      const executed = await input.env.exec(opened.sessionId, code);
      completed = executed.completed;
      if (recordTrace) {
        trace.push({
          action: storedText(code.trim() ? code : reply.text, secrets),
          output: storedText(executed.output, secrets),
        });
      }
      messages = [...messages, { role: "user", content: observationMessage(executed.output) }];
    }
    const score = await input.env.close(opened.sessionId);
    return deliver(
      {
        ...blank(),
        scenarioId: opened.scenarioId,
        success: score.success,
        passCount: score.passCount,
        failCount: score.failCount,
        numTests: score.numTests,
        difficulty: score.difficulty,
        incomplete: false,
        stopReason: completed ? "completed" : "step_cap",
        ...(score.closeWarning ? { closeWarning: redactStoredText(score.closeWarning, secrets) } : {}),
      },
      score.checks,
    );
  } catch (error) {
    await input.env.close(opened.sessionId).catch(() => undefined);
    if (error instanceof CapStop) return deliver({ ...blank(), stopReason: "cap", capReason: error.reason });
    if (error instanceof AuthStop) throw error;
    return deliver(infra(error));
  }
}

/** Same shape as the failure-detail JWT rule. Values next to ordinary words are left alone. */
const STORED_JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

/** Raw value plus its URL-encoded and JSON-escaped spellings. */
function secretSpellings(secret: string): string[] {
  if (secret.length < 4) return [];
  const forms = [secret];
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) forms.push(encoded);
  const escaped = JSON.stringify(secret).slice(1, -1);
  if (escaped !== secret) forms.push(escaped);
  return forms;
}

export function redactStoredText(text: string, secrets: readonly string[]): string {
  return redactSecrets(text, secrets.flatMap(secretSpellings)).replace(STORED_JWT, "[redacted]");
}

function storedText(text: string, secrets: readonly string[]): string {
  return fitText(redactStoredText(text, secrets), STORED_TRACE_FIELD_CHARS);
}

function storedCheck(check: RequirementCheck, secrets: readonly string[]): ReflectorCheck {
  const label = check.label ? storedText(check.label, secrets) : "";
  return {
    requirement: storedText(check.requirement, secrets),
    passed: check.passed,
    message: storedText(check.message, secrets),
    ...(label ? { label } : {}),
  };
}

function shortError(error: unknown, secrets: readonly string[]): string {
  const text = redactStoredText(error instanceof Error ? error.message : String(error), secrets);
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

function usageFields(usage: { input: number; output: number; cached: number; reasoning: number }) {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    cachedInputTokens: usage.cached,
    reasoningTokens: usage.reasoning,
  };
}

export function staticMessages(system: string, extra = ""): (task: TaskView) => ChatMessage[] {
  return (task) => plainMessages(system, task, extra);
}
