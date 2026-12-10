import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decideAcceptance } from "../../src/acceptance-gate.js";
import { bulletTexts, emptyPlaybook, type PlaybookBullet } from "../../src/playbook.js";
import { scenarioClusterReport, scenarioKey, type ScenarioClusterReport } from "./cluster.js";
import type { EnvClient } from "./env.js";
import { blockRecord, placeboBullets, retrieveBullets, placePlaybook, type ChatMessage, type PlaybookPlacement, type TaskView } from "./messages.js";
import { BudgetedModel, CapStop, type ChatModel } from "./model.js";
import {
  answerGatingBullets,
  playbookAcceptanceGate,
  reflectAndCurate,
  stepRatioGuard,
  type StepGuardResult,
} from "./playbook.js";
import { runEpisode, type EpisodeResult } from "./react.js";
import type { PackingStats } from "./reflector.js";
import { splitScenarioFolds } from "./splits.js";

type CrossFitArm = NonNullable<EpisodeResult["crossFitArm"]>;
type Outcome = Pick<EpisodeResult, "taskId" | "success" | "steps" | "incomplete" | "stopReason">;
type ArmRows = Record<CrossFitArm, Outcome[]>;

function emptyArms(): ArmRows {
  return { baseline: [], full: [], retrieved: [], placebo: [], user: [] };
}

export interface CrossFitFold {
  reflectorPacking: PackingStats;
  placeboMatch?: { full: ReturnType<typeof blockRecord>; placebo: ReturnType<typeof blockRecord> };
  analysis: ReturnType<typeof analyzeArms>;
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
  retrievalRepeats: number;
  placeboRepeats: number;
  anchoredProfile: boolean;
  recordHeldoutTraces: boolean;
  pooled?: ReturnType<typeof analyzeArms>;
  spendByCardMicroUsd?: { agent: number; playbook: number };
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
  anchoredProfile?: boolean;
  recordHeldoutTraces?: boolean;
  retrievalRepeats?: number;
  placeboRepeats?: number;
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
  const retrievalRepeats = repeatCount(input.retrievalRepeats, 0, "retrieval repeats");
  const placeboRepeats = repeatCount(input.placeboRepeats, 0, "placebo repeats");
  if ((retrievalRepeats || placeboRepeats) && !input.anchoredProfile)
    throw new Error("Retrieval and placebo repeats require --anchored-profile.");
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
    retrievalRepeats,
    placeboRepeats,
    anchoredProfile: !!input.anchoredProfile,
    recordHeldoutTraces: !!input.recordHeldoutTraces,
    tasks: input.taskIds.length,
    folds: [],
    stopped: null,
  };
  const episodes: EpisodeResult[] = [];
  const apiNames = new Map<string, readonly string[]>();
  const pooled = emptyArms();
  try {
    for (const taskId of input.taskIds) {
      for (let repeat = 1; repeat <= baselineRepeats; repeat += 1) {
        const episode = await runOne(input, {
          taskId,
          arm: "baseline",
          split: "train",
          repeat,
          crossFitArm: "baseline",
          messagesFor: (task) => {
            if (input.anchoredProfile) apiNames.set(task.taskId, task.apiNames ?? []);
            return input.baselineMessages(task);
          },
          candidateHash: `baseline:${repeat}`,
        });
        episodes.push(episode);
      }
    }
    for (let fold = 0; fold < folds.length; fold += 1) {
      const evalTasks = folds[fold] ?? [];
      const trainTasks = folds[fold === 0 ? 1 : 0] ?? [];
      const trainingNames = input.anchoredProfile
        ? [...new Set(trainTasks.flatMap((id) => apiNames.get(id) ?? []))].sort() : undefined;
      const curated = await reflectAndCurate({
        tasks: trainingReflectionRows(episodes, trainTasks),
        ...(trainingNames ? { anchoredApiNames: trainingNames } : {}),
        playbook: emptyPlaybook(),
        model: input.playbookModel ?? input.model,
        secrets: input.secrets ?? [],
        rejections: { entries: [] },
        ...(input.signal ? { call: { signal: input.signal } } : {}),
        ...(input.reflectorPromptChars === undefined ? {} : { reflectorPromptChars: input.reflectorPromptChars }),
        ...(input.minTaskChars === undefined ? {} : { minTaskChars: input.minTaskChars }),
        ...(input.anchoredProfile ? { maxAdds: Math.min(input.maxAdds ?? 4, 4) } : { maxAdds: input.maxAdds }),
        ...(input.pruneMargin === undefined ? {} : { pruneMargin: input.pruneMargin }),
      });
      console.error(`Reflector packing fold ${fold} ${JSON.stringify(curated.reflectorPacking)}`);
      const bullets = bulletTexts(curated.playbook.bullets);
      const filler = input.anchoredProfile ? placeboBullets(bullets) : [];
      const rows = emptyArms();
      rows.baseline = episodes.filter((episode) => evalTasks.includes(episode.taskId));
      const arms = [
        ["full", systemRepeats], ["retrieved", retrievalRepeats],
        ["placebo", placeboRepeats], ["user", userRepeats],
      ] as const;
      for (const taskId of evalTasks) {
        for (const [arm, repeats] of arms) {
          for (let repeat = 1; repeat <= repeats; repeat++) {
            const servedBulletIds: string[] = [];
            const row = await runOne(input, {
              taskId,
              arm: "playbook",
              split: "held-out",
              crossFitArm: arm,
              repeat,
              servedBulletIds,
              messagesFor: async (task) => {
                const selected = arm === "retrieved" ? retrieveBullets(curated.playbook, task)
                  : arm === "placebo" ? [] : curated.playbook.bullets;
                const messages = await input.baselineMessages(task);
                servedBulletIds.push(...selected.map((bullet) => bullet.id));
                return placePlaybook(
                  messages,
                  arm === "placebo" ? filler : bulletTexts(selected),
                  arm === "user" ? "user" : "system",
                );
              },
              candidateHash: `${arm === "full" ? "system" : arm}:${fold}:${repeat}`,
            });
            const { success, steps, incomplete, stopReason } = row;
            rows[arm].push({ taskId, success, steps, incomplete, stopReason });
          }
        }
      }
      for (const arm of Object.keys(rows) as CrossFitArm[]) pooled[arm].push(...rows[arm]);
      report.folds.push({
        ...foldRecord(fold, trainTasks, evalTasks, curated, rows, input.stepRatio),
        ...(input.anchoredProfile ? { placeboMatch: { full: blockRecord(bullets), placebo: blockRecord(filler) } } : {}),
      });
    }
    report.pooled = analyzeArms(pooled);
    report.complete = true;
  } catch (error) {
    if (error instanceof CapStop) report.stopped = { reason: error.reason };
    else if (error instanceof Error && error.message === "Interrupted.")
      report.stopped = { reason: "interrupted" };
    else throw error;
  }
  if (input.model instanceof BudgetedModel) report.spendByCardMicroUsd = { ...input.model.ledger.invocationByCard };
  await writeCrossFit(input.reportDir, report);
  return report;
}

function foldRecord(
  fold: number,
  trainTasks: readonly string[],
  evalTasks: readonly string[],
  curated: Awaited<ReturnType<typeof reflectAndCurate>>,
  rows: ArmRows,
  stepRatio: number | undefined,
): CrossFitFold {
  const baselineRows = rows.baseline;
  const systemRows = rows.full;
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
  const analysis = analyzeArms(rows);
  return {
    fold,
    analysis,
    reflectorPacking: curated.reflectorPacking,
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
    scenarioCluster: analysis.contrasts.fullMinusBaseline,
  };
}

/** All contrasts use paired task means, clustered by scenario. Missing scores
 * have no pair. Keep disabled arms distinguishable from observed zero success. */
function analyzeArms(rows: ArmRows) {
  const arms = Object.keys(rows) as CrossFitArm[];
  const scores = new Map<CrossFitArm, Map<string, { rate: number; steps: number }>>();
  for (const arm of arms) {
    const byTask = new Map<string, Outcome[]>();
    for (const row of rows[arm]) {
      if (row.incomplete || row.stopReason === "error") continue;
      const group = byTask.get(row.taskId) ?? [];
      group.push(row);
      byTask.set(row.taskId, group);
    }
    scores.set(arm, new Map([...byTask].map(([id, group]) =>
      [id, { rate: meanBit(group), steps: meanNumber(group.map((row) => row.steps)) }])));
  }
  function pairs(candidate: CrossFitArm, baseline: CrossFitArm) {
    return [...scores.get(candidate)!].flatMap(([id, value]) => {
      const reference = scores.get(baseline)!.get(id);
      return reference ? [{ scenarioId: scenarioKey(id), candidate: value.rate, baseline: reference.rate,
        baselineSteps: reference.steps, candidateSteps: value.steps }] : [];
    });
  }
  const byArm = Object.fromEntries(arms.map((arm) => {
    const matched = pairs(arm, "baseline");
    const baseline = meanNumber(matched.map((pair) => pair.baselineSteps));
    const values = [...scores.get(arm)!.values()];
    return [arm, {
      successRate: values.length ? meanNumber(values.map((value) => value.rate)) : null,
      stepRatio: baseline ? meanNumber(matched.map((pair) => pair.candidateSteps)) / baseline : null,
    }];
  }));
  return { arms: byArm, contrasts: {
    fullMinusBaseline: scenarioClusterReport(pairs("full", "baseline")),
    retrievedMinusBaseline: scenarioClusterReport(pairs("retrieved", "baseline")),
    placeboMinusBaseline: scenarioClusterReport(pairs("placebo", "baseline")),
    fullMinusPlacebo: scenarioClusterReport(pairs("full", "placebo")),
  } };
}

function meanBit(rows: readonly Outcome[]): number {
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
    recordHeldoutTraces?: boolean;
    anchoredProfile?: boolean;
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
    crossFitArm: CrossFitArm;
    servedBulletIds?: string[];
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
    recordMetrics: true,
    recordHeldoutTraces: !!input.recordHeldoutTraces,
    includeApiNames: !!input.anchoredProfile && episode.split === "train",
    maxSteps: input.maxSteps,
    messagesFor: episode.messagesFor,
    runId: input.runId ?? "",
    candidateHash: episode.candidateHash,
    ...(input.signal ? { context: { signal: input.signal } } : {}),
    ...(input.secrets === undefined ? {} : { secrets: input.secrets }),
  });
  row.heldOut = episode.split === "held-out";
  row.crossFitArm = episode.crossFitArm;
  row.repeat = episode.repeat;
  row.servedBulletIds = episode.servedBulletIds ?? [];
  await input.onEpisode?.(row);
  if (row.stopReason === "cap") throw new CapStop(row.capReason ?? "total_cap");
  if (row.stopReason === "interrupted") throw new Error("Interrupted.");
  return row;
}

export function trainingReflectionRows(rows: readonly EpisodeResult[], trainTasks: readonly string[]) {
  const train = new Set(trainTasks);
  return rows.filter((row) =>
    row.arm === "baseline" && row.split === "train" && row.heldOut === false && train.has(row.taskId),
  ).map(reflectorFromEpisode);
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
  if ((name === "baseline repeats" || name === "system repeats") && count < 1) throw new Error(`${name} must be a positive integer.`);
  return count;
}

async function writeCrossFit(directory: string, report: CrossFitReport): Promise<void> {
  await mkdir(directory, { recursive: true });
  const body = `${JSON.stringify(report, null, 2)}\n`;
  await writeFile(join(directory, "cross-fit.json"), body, { mode: 0o600 });
  await writeFile(join(directory, "report.json"), body, { mode: 0o600 });
}

export type { PlaybookPlacement };
