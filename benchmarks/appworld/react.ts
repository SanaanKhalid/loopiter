import { experimentName, type ArmName } from "./constants.js";
import type { DocLookup, EnvClient, RequirementCheck, TaskScore } from "./env.js";
import {
  extractPython,
  observationMessage,
  observationNotes,
  plainMessages,
  taskCredentialValue,
  type ChatMessage,
  type JitNotes,
  type TaskView,
} from "./messages.js";
import { redactKnownSecrets, secretSpellings } from "../../src/declared-secrets.js";
import {
  AuthStop,
  CapStop,
  resolveHarnessSecrets,
  type ChatModel,
  type ChatResult,
  type ModelCallContext,
} from "./model.js";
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
  heldOut?: boolean;
  crossFitArm?: "baseline" | "full" | "retrieved" | "placebo" | "user" | "jit" | "jit-placebo";
  repeat?: number;
  servedBulletIds?: string[];
  modelCalls?: Omit<ChatResult, "text">[];
  outputTokensPerStep?: number[];
  stopPoint?: { step: number; stopReason: StopReason; completeTaskCalled: boolean };
  docLookupCalls?: number;
  docLookups?: DocLookup[];
  notesShown?: number;
  /** Also present on explicitly recorded held-out episodes. */
  trace?: ReflectorStep[];
  /** Recorded requirement checks from the task evaluation. */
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
  recordHeldoutTraces?: boolean;
  recordMetrics?: boolean;
  recordDocLookups?: boolean;
  jit?: JitNotes;
  includeApiNames?: boolean;
  context?: ModelCallContext;
  runId?: string;
  candidateHash?: string;
  secrets?: readonly string[];
}): Promise<EpisodeResult> {
  const opened = await input.env.open(input.taskId, experimentName(input.runId ?? "", input.arm), input.includeApiNames);
  const usage = { input: 0, output: 0, cached: 0, reasoning: 0 };
  let steps = 0;
  const trace: ReflectorStep[] = [];
  const recordTrace = input.split === "train" || input.recordHeldoutTraces === true;
  const calls: Omit<ChatResult, "text">[] = [];
  let docLookupCalls = 0;
  const docLookups: DocLookup[] = [];
  const shown = new Set<string>();
  let completeTaskCalled = false;
  const secretSet = new Set<string>(resolveHarnessSecrets(input.secrets));
  const absorbCredentials = (values: readonly string[] | undefined) => {
    for (const value of values ?? []) {
      const credential = taskCredentialValue(value);
      if (credential) secretSet.add(credential);
    }
  };
  absorbCredentials(opened.credentials);
  const secrets = () => [...secretSet];
  let closedOnce = false;
  let closeFailure: unknown;
  const takeClose = async (): Promise<TaskScore | undefined> => {
    if (closedOnce) return undefined;
    closedOnce = true;
    let score: TaskScore | undefined;
    try {
      score = await input.env.close(opened.sessionId);
      return score;
    } catch (error) {
      closeFailure = error;
      return undefined;
    } finally {
      // A thrown close still carries the credentials read before it failed.
      absorbCredentials(score?.credentials);
      absorbCredentials(credentialsOn(closeFailure));
    }
  };
  // The trace stays raw until close, when the full credential set is known.
  // Redaction happens once, before the row is returned for persistence.
  const deliver = (episode: EpisodeResult, checks?: RequirementCheck[]): EpisodeResult => {
    const active = secrets();
    const error = episode.error ? clampError(redactStoredText(episode.error, active)) : null;
    const closeWarning = episode.closeWarning ? redactStoredText(episode.closeWarning, active) : "";
    const { closeWarning: _rawWarning, ...rest } = episode;
    const base: EpisodeResult = {
      ...rest,
      ...(input.jit ? { notesShown: shown.size, servedBulletIds: [...shown] } : {}),
      ...(input.recordDocLookups ? {
        docLookups: docLookups.map(({ app, api }) => ({ app: storedText(app, active), api: storedText(api, active) })),
      } : {}),
      ...(input.recordMetrics ? {
        modelCalls: calls,
        outputTokensPerStep: calls.map((call) => call.outputTokens),
        docLookupCalls,
        stopPoint: { step: steps, stopReason: episode.stopReason, completeTaskCalled },
      } : {}),
      error,
      ...(closeWarning ? { closeWarning } : {}),
    };
    if (!recordTrace) return base;
    const stored = checks?.map((check) => storedCheck(check, active));
    return {
      ...base,
      trace: trace.map((step) => ({
        action: storedText(step.action, active),
        output: storedText(step.output, active),
        ...(step.injectedNotes ? { injectedNotes: storedText(step.injectedNotes, active) } : {}),
      })),
      ...(stored ? { checks: stored } : {}),
    };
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
    error: error instanceof Error ? error.message : String(error),
  });
  try {
    let messages = await input.messagesFor(opened);
    let completed = false;
    while (steps < input.maxSteps && !completed) {
      if (input.context?.signal?.aborted) {
        await takeClose();
        return deliver({ ...blank(), stopReason: "interrupted" });
      }
      let reply;
      try {
        reply = await input.model.complete(messages, input.context);
      } catch (error) {
        await takeClose();
        if (error instanceof CapStop)
          return deliver({ ...blank(), stopReason: "cap", capReason: error.reason });
        if (error instanceof AuthStop) throw error;
        return deliver(infra(error));
      }
      if (input.recordMetrics) {
        const { text: _text, ...tokens } = reply;
        calls.push(tokens);
      }
      steps += 1;
      usage.input += reply.inputTokens;
      usage.output += reply.outputTokens;
      usage.cached += reply.cachedInputTokens;
      usage.reasoning += reply.reasoningTokens;
      const code = extractPython(reply.text);
      messages = [...messages, { role: "assistant", content: reply.text }];
      const executed = await input.env.exec(opened.sessionId, code,
        input.jit || input.recordDocLookups ? true : input.recordMetrics);
      const lookups = executed.docLookups ?? [];
      if (input.recordDocLookups) docLookups.push(...lookups);
      const injectedNotes = input.jit ? observationNotes(input.jit, lookups, shown) : "";
      if (input.recordMetrics) {
        docLookupCalls += executed.docLookupCalls ?? (code.match(/\bapis\.api_docs\.\w+\s*\(/g) ?? []).length;
        completeTaskCalled ||= executed.completeTaskCalled ?? (executed.completed || /\bapis\.supervisor\.complete_task\s*\(/.test(code));
      }
      absorbCredentials(executed.credentials);
      completed = executed.completed;
      if (recordTrace) {
        trace.push({
          action: code.trim() ? code : reply.text,
          output: executed.output,
          ...(injectedNotes ? { injectedNotes } : {}),
        });
      }
      messages = [...messages, { role: "user", content: observationMessage(executed.output) + injectedNotes }];
    }
    const score = await takeClose();
    if (!score) return deliver(infra(closeFailure ?? new Error("close failed")));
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
        ...(score.closeWarning ? { closeWarning: score.closeWarning } : {}),
      },
      score.checks,
    );
  } catch (error) {
    await takeClose();
    if (error instanceof CapStop) return deliver({ ...blank(), stopReason: "cap", capReason: error.reason });
    if (error instanceof AuthStop) throw error;
    return deliver(infra(error));
  }
}

export { secretSpellings };

function credentialsOn(error: unknown): readonly string[] | undefined {
  if (!error || typeof error !== "object" || !("credentials" in error)) return undefined;
  const value = (error as { credentials?: unknown }).credentials;
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

/**
 * A declared credential is removed everywhere it appears, including when the
 * value is an ordinary word. That is accepted. Case-changed copies are included.
 * One newline between two characters is covered at every split position.
 * Shaped tokens are removed even when no secret was declared.
 */
export function redactStoredText(text: string, secrets: readonly string[]): string {
  return redactKnownSecrets(text, secrets);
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

function clampError(text: string): string {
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
