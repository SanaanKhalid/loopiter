import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decideAcceptance } from "../../src/acceptance-gate.js";
import { bulletTexts, emptyPlaybook, type PlaybookBullet } from "../../src/playbook.js";
import { scenarioClusterReport, scenarioKey, type ScenarioClusterReport } from "./cluster.js";
import type { EnvClient } from "./env.js";
import { placePlaybook, type ChatMessage, type PlaybookPlacement, type TaskView } from "./messages.js";
import { CapStop, type ChatModel } from "./model.js";
import {
  answerGatingBullets,
  playbookAcceptanceGate,
  reflectAndCurate,
  stepRatioGuard,
  type StepGuardResult,
} from "./playbook.js";
import { runEpisode, type EpisodeResult } from "./react.js";
import { splitScenarioFolds } from "./splits.js";

export interface CrossFitFold {
  fold: number;
  trainTasks: string[];
  evalTasks: string[];
  bullets: PlaybookBullet[];
  dropped: { index: number; section: string; text: string; reason: string }[];
  answerGating: string[];
  shadow: {
    accept: boolean;
    outcome: string;
    reason: string;
    effect: number;
    lower: number | null;
    upper: number | null;
  };
  stepGuard: StepGuardResult;
  scenarioCluster: ScenarioClusterReport | null;
}

export interface CrossFitReport {
  schemaVersion: 1;
  mode: "cross-fit";
  complete: boolean;
  runId: string;
  seed: number;
  baselineRepeats: number;
  systemRepeats: number;
  userRepeats: number;
  tasks: number;
  folds: CrossFitFold[];
  stopped: { reason: string } | null;
}

export async function runCrossFit(input: {
  env: EnvClient;
  model: ChatModel;
  playbookModel?: ChatModel;
  taskIds: readonly string[];
  seed: number;
  maxSteps: number;
  concurrency: number;
  baselineRepeats?: number;
  systemRepeats?: number;
  userRepeats?: number;
  baselineMessages: (task: TaskView & { sessionId: string }) => ChatMessage[] | Promise<ChatMessage[]>;
  reportDir: string;
  runId?: string;
  onEpisode?: (episode: EpisodeResult) => Promise<void> | void;
  signal?: AbortSignal;
  secrets?: readonly string[];
  reflectorPromptChars?: number;
  minTaskChars?: number;
  maxAdds?: number;
  pruneMargin?: number;
  stepRatio?: number;
}): Promise<CrossFitReport> {
  const baselineRepeats = repeatCount(input.baselineRepeats, 2, "baseline repeats");
  const systemRepeats = repeatCount(input.systemRepeats, 2, "system repeats");
  const userRepeats = repeatCount(input.userRepeats, 0, "user repeats");
  const folds = splitScenarioFolds(input.taskIds, input.seed);
  const report: CrossFitReport = {
    schemaVersion: 1,
    mode: "cross-fit",
    complete: false,
    runId: input.runId ?? "",
    seed: input.seed,
    baselineRepeats,
    systemRepeats,
    userRepeats,
    tasks: input.taskIds.length,
    folds: [],
    stopped: null,
  };
  const episodes: EpisodeResult[] = [];
  try {
    for (const taskId of input.taskIds) {
      for (let repeat = 1; repeat <= baselineRepeats; repeat += 1) {
        const episode = await runOne(input, {
          taskId,
          arm: "baseline",
          split: "train",
          repeat,
          messagesFor: input.baselineMessages,
          candidateHash: `baseline:${repeat}`,
        });
        episodes.push(episode);
      }
    }
    for (let fold = 0; fold < folds.length; fold += 1) {
      const evalTasks = folds[fold] ?? [];
      const trainTasks = folds[fold === 0 ? 1 : 0] ?? [];
      const trainEpisodes = episodes.filter(
        (episode) => episode.arm === "baseline" && trainTasks.includes(episode.taskId),
      );
      const curated = await reflectAndCurate({
        tasks: trainEpisodes.map((episode) => reflectorFromEpisode(episode)),
        playbook: emptyPlaybook(),
        model: input.playbookModel ?? input.model,
        secrets: input.secrets ?? [],
        rejections: { entries: [] },
        ...(input.signal ? { call: { signal: input.signal } } : {}),
        ...(input.reflectorPromptChars === undefined ? {} : { reflectorPromptChars: input.reflectorPromptChars }),
        ...(input.minTaskChars === undefined ? {} : { minTaskChars: input.minTaskChars }),
        ...(input.maxAdds === undefined ? {} : { maxAdds: input.maxAdds }),
        ...(input.pruneMargin === undefined ? {} : { pruneMargin: input.pruneMargin }),
      });
      const bullets = bulletTexts(curated.playbook.bullets);
      const systemEpisodes: EpisodeResult[] = [];
      for (const taskId of evalTasks) {
        for (let repeat = 1; repeat <= systemRepeats; repeat += 1)
          systemEpisodes.push(
            await runOne(input, {
              taskId,
              arm: "playbook",
              split: "held-out",
              repeat,
              messagesFor: async (task) => placePlaybook(await input.baselineMessages(task), bullets, "system"),
              candidateHash: `system:${fold}:${repeat}`,
            }),
          );
        for (let repeat = 1; repeat <= userRepeats; repeat += 1)
          await runOne(input, {
            taskId,
            arm: "playbook",
            split: "held-out",
            repeat,
            messagesFor: async (task) => placePlaybook(await input.baselineMessages(task), bullets, "user"),
            candidateHash: `user:${fold}:${repeat}`,
          });
      }
      const baselineRows = episodes.filter(
        (episode) => episode.arm === "baseline" && evalTasks.includes(episode.taskId),
      );
      report.folds.push(foldRecord(fold, trainTasks, evalTasks, curated, baselineRows, systemEpisodes, input.stepRatio));
    }
    report.complete = true;
  } catch (error) {
    if (error instanceof CapStop) report.stopped = { reason: error.reason };
    else if (error instanceof Error && error.message === "Interrupted.")
      report.stopped = { reason: "interrupted" };
    else throw error;
  }
  await writeCrossFit(input.reportDir, report);
  return report;
}

function foldRecord(
  fold: number,
  trainTasks: readonly string[],
  evalTasks: readonly string[],
  curated: Awaited<ReturnType<typeof reflectAndCurate>>,
  baselineRows: readonly EpisodeResult[],
  systemRows: readonly EpisodeResult[],
  stepRatio: number | undefined,
): CrossFitFold {
  const items = evalTasks.map((taskId) => ({
    id: taskId,
    incumbent: meanBit(baselineRows.filter((row) => row.taskId === taskId)),
    candidate: meanBit(systemRows.filter((row) => row.taskId === taskId)),
  }));
  const decision = decideAcceptance({
    items,
    direction: "maximize",
    parameters: playbookAcceptanceGate(),
  });
  const pairs = evalTasks.map((taskId) => {
    const baseline = baselineRows.filter((row) => row.taskId === taskId);
    const candidate = systemRows.filter((row) => row.taskId === taskId);
    return {
      scenarioId: scenarioKey(taskId),
      baseline: meanBit(baseline),
      candidate: meanBit(candidate),
      baselineSteps: meanNumber(baseline.map((row) => row.steps)),
      candidateSteps: meanNumber(candidate.map((row) => row.steps)),
    };
  });
  return {
    fold,
    trainTasks: [...trainTasks],
    evalTasks: [...evalTasks],
    bullets: curated.playbook.bullets,
    dropped: curated.merge.dropped,
    answerGating: answerGatingBullets(curated.playbook.bullets),
    shadow: {
      accept: decision.accept,
      outcome: decision.outcome,
      reason: decision.reason,
      effect: decision.effect,
      lower: decision.lower,
      upper: decision.upper,
    },
    stepGuard: stepRatioGuard(
      baselineRows.map((row) => row.steps),
      systemRows.map((row) => row.steps),
      stepRatio,
    ),
    scenarioCluster: scenarioClusterReport(pairs),
  };
}

function meanBit(rows: readonly EpisodeResult[]): number {
  const scored = rows.filter((row) => !row.incomplete && row.stopReason !== "error");
  if (scored.length === 0) return 0;
  return scored.reduce((sum, row) => sum + (row.success ? 1 : 0), 0) / scored.length;
}

function meanNumber(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

async function runOne(
  input: {
    env: EnvClient;
    model: ChatModel;
    maxSteps: number;
    runId?: string;
    onEpisode?: (episode: EpisodeResult) => Promise<void> | void;
    signal?: AbortSignal;
    secrets?: readonly string[];
  },
  episode: {
    taskId: string;
    arm: "baseline" | "playbook";
    split: "train" | "held-out";
    repeat: number;
    messagesFor: (task: TaskView & { sessionId: string }) => ChatMessage[] | Promise<ChatMessage[]>;
    candidateHash: string;
  },
): Promise<EpisodeResult> {
  const row = await runEpisode({
    env: input.env,
    model: input.model,
    taskId: episode.taskId,
    arm: episode.arm,
    split: episode.split,
    maxSteps: input.maxSteps,
    messagesFor: episode.messagesFor,
    runId: input.runId ?? "",
    candidateHash: episode.candidateHash,
    ...(input.signal ? { context: { signal: input.signal } } : {}),
    ...(input.secrets === undefined ? {} : { secrets: input.secrets }),
  });
  await input.onEpisode?.(row);
  if (row.stopReason === "cap") throw new CapStop(row.capReason ?? "total_cap");
  if (row.stopReason === "interrupted") throw new Error("Interrupted.");
  return row;
}

function reflectorFromEpisode(episode: EpisodeResult) {
  return {
    taskId: episode.taskId,
    success: episode.success,
    steps: episode.steps,
    ...(episode.trace ? { trace: episode.trace } : {}),
    ...(episode.checks ? { checks: episode.checks } : {}),
  };
}

function repeatCount(value: number | undefined, fallback: number, name: string): number {
  const count = value ?? fallback;
  if (!Number.isInteger(count) || count < 0) throw new Error(`${name} must be a non-negative integer.`);
  if (name !== "user repeats" && count < 1) throw new Error(`${name} must be a positive integer.`);
  return count;
}

async function writeCrossFit(directory: string, report: CrossFitReport): Promise<void> {
  await mkdir(directory, { recursive: true });
  const body = `${JSON.stringify(report, null, 2)}\n`;
  await writeFile(join(directory, "cross-fit.json"), body, { mode: 0o600 });
  await writeFile(join(directory, "report.json"), body, { mode: 0o600 });
}

export type { PlaybookPlacement };
