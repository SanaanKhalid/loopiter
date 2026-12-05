import { experimentName, type ArmName } from "./constants.js";
import type { EnvClient } from "./env.js";
import {
  extractPython,
  observationMessage,
  plainMessages,
  type ChatMessage,
  type TaskView,
} from "./messages.js";
import { redactSecrets } from "../kb-qa/live.js";
import { AuthStop, CapStop, type ChatModel, type ModelCallContext } from "./model.js";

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
    error: shortError(error, input.secrets ?? []),
  });
  try {
    let messages = await input.messagesFor(opened);
    let completed = false;
    while (steps < input.maxSteps && !completed) {
      if (input.context?.signal?.aborted) {
        await input.env.close(opened.sessionId).catch(() => undefined);
        return { ...blank(), stopReason: "interrupted" };
      }
      let reply;
      try {
        reply = await input.model.complete(messages, input.context);
      } catch (error) {
        await input.env.close(opened.sessionId).catch(() => undefined);
        if (error instanceof CapStop)
          return { ...blank(), stopReason: "cap", capReason: error.reason };
        if (error instanceof AuthStop) throw error;
        return infra(error);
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
      messages = [...messages, { role: "user", content: observationMessage(executed.output) }];
    }
    const score = await input.env.close(opened.sessionId);
    return {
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
    };
  } catch (error) {
    await input.env.close(opened.sessionId).catch(() => undefined);
    if (error instanceof CapStop) return { ...blank(), stopReason: "cap", capReason: error.reason };
    if (error instanceof AuthStop) throw error;
    return infra(error);
  }
}

function shortError(error: unknown, secrets: readonly string[]): string {
  const text = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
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
