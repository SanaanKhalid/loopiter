import type { ArmName } from "./constants.js";
import type { EnvClient } from "./env.js";
import {
  extractPython,
  observationMessage,
  plainMessages,
  type ChatMessage,
  type TaskView,
} from "./messages.js";
import { AuthStop, CapStop, type ChatModel, type ModelCallContext } from "./model.js";

export type EpisodeSplit = "held-out" | "train" | "validation" | "audit";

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
  stopReason: "completed" | "step_cap" | "cap" | "error";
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
}): Promise<EpisodeResult> {
  const opened = await input.env.open(input.taskId);
  const blank: EpisodeResult = {
    taskId: input.taskId,
    scenarioId: opened.scenarioId,
    arm: input.arm,
    split: input.split,
    success: false,
    incomplete: true,
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    reused: false,
    stopReason: "error",
  };
  try {
    let messages = await input.messagesFor(opened);
    let completed = false;
    let steps = 0;
    const usage = { input: 0, output: 0, cached: 0, reasoning: 0 };
    while (steps < input.maxSteps && !completed) {
      let reply;
      try {
        reply = await input.model.complete(messages, input.context);
      } catch (error) {
        if (error instanceof CapStop) {
          await input.env.close(opened.sessionId).catch(() => undefined);
          return { ...blank, steps, ...usageFields(usage), incomplete: true, stopReason: "cap" };
        }
        throw error;
      }
      steps += 1;
      usage.input += reply.inputTokens;
      usage.output += reply.outputTokens;
      usage.cached += reply.cachedInputTokens;
      usage.reasoning += reply.reasoningTokens;
      const code = extractPython(reply.text);
      messages = [
        ...messages,
        { role: "assistant", content: reply.text },
      ];
      const executed = await input.env.exec(opened.sessionId, code);
      completed = executed.completed;
      messages = [...messages, { role: "user", content: observationMessage(executed.output) }];
    }
    const score = await input.env.close(opened.sessionId);
    return {
      ...blank,
      scenarioId: score.scenarioId || opened.scenarioId,
      success: score.success,
      incomplete: false,
      steps,
      ...usageFields(usage),
      stopReason: completed ? "completed" : "step_cap",
    };
  } catch (error) {
    await input.env.close(opened.sessionId).catch(() => undefined);
    if (error instanceof CapStop) return { ...blank, stopReason: "cap" };
    if (error instanceof AuthStop) throw error;
    return { ...blank, incomplete: false, stopReason: "error" };
  }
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
