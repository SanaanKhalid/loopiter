import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decideAcceptance } from "../../src/acceptance-gate.js";
import { admitCandidates, type AdmissionEvidence } from "../../src/candidate-admission.js";
import { bulletTexts, emptyPlaybook, scopeFromCitations, type PlaybookBullet } from "../../src/playbook.js";
import { scenarioClusterReport, type ScenarioClusterReport } from "./cluster.js";
import { ANCHORED_MAX_ADDS } from "./constants.js";
import type { EnvClient } from "./env.js";
import { blockRecord, placeboBullets, retrieveBullets, placePlaybook, type ChatMessage, type JitNotes, type PlaybookPlacement, type TaskView } from "./messages.js";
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
import { scenarioPairs, scored, scoredByTask, taskScores, type Outcome } from "./report.js";
import { assertDisjoint, splitScenarioFolds } from "./splits.js";

type CrossFitArm = NonNullable<EpisodeResult["crossFitArm"]>;
type ArmRows = Record<CrossFitArm, (Outcome & { notesShown?: number })[]>;

function emptyArms(): ArmRows {
  return { baseline: [], full: [], retrieved: [], placebo: [], user: [], jit: [], "jit-placebo": [] };
}

export interface JitOptions {
  jitRepeats?: number;
  jitPlaceboRepeats?: number;
  admissionGate?: boolean;
  admissionRepeats?: number;
}

interface CrossFitRepeats extends JitOptions {
  baselineRepeats?: number;
  systemRepeats?: number;
  userRepeats?: number;
  retrievalRepeats?: number;
  placeboRepeats?: number;
}

export function validateCrossFitRepeats(input: CrossFitRepeats, anchoredProfile: boolean) {
  const baselineRepeats = repeatCount(input.baselineRepeats, 2, "baseline repeats");
  if (!baselineRepeats) throw new Error("--baseline-repeats must be a positive integer.");
  const systemRepeats = repeatCount(input.systemRepeats, 2, "system repeats");
  const userRepeats = repeatCount(input.userRepeats, 0, "user repeats");
  const retrievalRepeats = repeatCount(input.retrievalRepeats, 0, "retrieval repeats");
  const placeboRepeats = repeatCount(input.placeboRepeats, 0, "placebo repeats");
  const jit = validateJit(input, baselineRepeats, anchoredProfile);
  if ((retrievalRepeats || placeboRepeats) && !anchoredProfile)
    throw new Error("Retrieval and placebo repeats require --anchored-profile.");
  const otherArms = [userRepeats, retrievalRepeats, placeboRepeats, jit.jitRepeats, jit.jitPlaceboRepeats];
  if (systemRepeats === 0 && !otherArms.some((count) => count > 0))
    throw new Error("--system-repeats 0 requires at least one other treatment arm with positive repeats.");
  return { baselineRepeats, systemRepeats, userRepeats, retrievalRepeats, placeboRepeats, ...jit };
}

export function validateJit(options: JitOptions, baselineRepeats: number, anchoredProfile: boolean) {
  const jitRepeats = repeatCount(options.jitRepeats, 0, "--jit-repeats");
  const jitPlaceboRepeats = repeatCount(options.jitPlaceboRepeats, 0, "--jit-placebo-repeats");
  const admissionRepeats = repeatCount(options.admissionRepeats, 2, "--admission-repeats");
  if (admissionRepeats < 2) throw new Error("--admission-repeats must be at least 2.");
  if ((jitRepeats || jitPlaceboRepeats || options.admissionGate) && !anchoredProfile)
    throw new Error("JIT repeats and admission require --anchored-profile.");
  if (options.admissionGate && admissionRepeats > baselineRepeats)
    throw new Error("--admission-repeats cannot exceed --baseline-repeats.");
  return { jitRepeats, jitPlaceboRepeats, admissionRepeats };
}

export interface CrossFitFold {
  reflectorPacking: PackingStats;
  placeboMatch?: { full: ReturnType<typeof blockRecord>; placebo: ReturnType<typeof blockRecord> };
  analysis: ReturnType<typeof analyzeArms>;
  fold: number;
  trainTasks: string[];
  evalTasks: string[];
  bullets: PlaybookBullet[];
  jitBulletIds?: string[];
  admission?: AdmissionEvidence[];
  dropped: { index: number; section: string; text: string; reason: string }[];
  answerGating: string[];
  shadow: {
    accept: boolean;
    outcome: string;
    reason: string;
    effect: number;
    lower: number | null;
    upper: number | null;
  } | null;
  stepGuard: StepGuardResult | null;
  scenarioCluster: ScenarioClusterReport | null;
}

export interface CrossFitReport extends JitOptions {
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

export async function runCrossFit(input: CrossFitRepeats & {
  env: EnvClient;
  model: ChatModel;
  playbookModel?: ChatModel;
  taskIds: readonly string[];
  seed: number;
  maxSteps: number;
  concurrency: number;
  anchoredProfile?: boolean;
  recordHeldoutTraces?: boolean;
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
  const {
    baselineRepeats, systemRepeats, userRepeats, retrievalRepeats, placeboRepeats,
    jitRepeats, jitPlaceboRepeats, admissionRepeats,
  } = validateCrossFitRepeats(input, !!input.anchoredProfile);
  const useJit = jitRepeats > 0 || jitPlaceboRepeats > 0 || input.admissionGate === true;
  const folds = splitScenarioFolds(input.taskIds, input.seed);
  assertDisjoint(folds.map((ids, i) => ({ name: `fold ${i}`, ids })));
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
    ...(useJit ? { jitRepeats, jitPlaceboRepeats } : {}),
    ...(input.admissionGate ? { admissionGate: true, admissionRepeats } : {}),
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
      const training = trainingBaselines(episodes, trainTasks);
      const trainingNames = input.anchoredProfile
        ? [...new Set(trainTasks.flatMap((id) => apiNames.get(id) ?? []))].sort() : undefined;
      const curated = await reflectAndCurate({
        tasks: training.map(reflectorFromEpisode),
        ...(trainingNames ? { anchoredApiNames: trainingNames } : {}),
        playbook: emptyPlaybook(),
        model: input.playbookModel ?? input.model,
        secrets: input.secrets ?? [],
        rejections: { entries: [] },
        ...(input.signal ? { call: { signal: input.signal } } : {}),
        ...(input.reflectorPromptChars === undefined ? {} : { reflectorPromptChars: input.reflectorPromptChars }),
        ...(input.minTaskChars === undefined ? {} : { minTaskChars: input.minTaskChars }),
        maxAdds: input.anchoredProfile ? Math.min(input.maxAdds ?? ANCHORED_MAX_ADDS, ANCHORED_MAX_ADDS) : input.maxAdds,
        ...(input.pruneMargin === undefined ? {} : { pruneMargin: input.pruneMargin }),
      });
      console.error(`Reflector packing fold ${fold} ${JSON.stringify(curated.reflectorPacking)}`);
      if (useJit) {
        // Only citations verified against this fold's training catalog grant scope.
        curated.playbook.bullets = curated.playbook.bullets.map(({ scope: _ignored, ...bullet }) => {
          const scope = scopeFromCitations(bullet.text, { apiNames: trainingNames ?? [] });
          return scope.length ? { ...bullet, scope } : bullet;
        });
      }
      const scoped = curated.playbook.bullets.filter((bullet) => bullet.scope?.length);
      const admission = input.admissionGate ? await gateNotes(
        scoped, training, admissionRepeats, async (candidate, taskId, repeat) => {
          const replay = await runOne(input, {
            taskId, repeat, arm: "playbook", split: "train", crossFitArm: "jit",
            jit: { bullets: [candidate], placebo: false },
            messagesFor: input.baselineMessages,
            candidateHash: `admission:${fold}:${candidate.id}:${repeat}`,
          });
          if (!scored(replay)) throw new Error("Admission replay did not produce a score.");
          return replay.success;
        },
      ) : undefined;
      const jitBullets = admission
        ? scoped.filter((bullet) => admission.some((item) => item.candidateId === bullet.id && item.admitted))
        : scoped;
      const bullets = bulletTexts(curated.playbook.bullets);
      const filler = input.anchoredProfile ? placeboBullets(bullets) : [];
      const rows = emptyArms();
      rows.baseline = episodes.filter((episode) => evalTasks.includes(episode.taskId));
      const arms = [
        ["full", systemRepeats], ["retrieved", retrievalRepeats],
        ["placebo", placeboRepeats], ["user", userRepeats],
        ["jit", jitRepeats], ["jit-placebo", jitPlaceboRepeats],
      ] as const;
      for (const taskId of evalTasks) {
        for (const [arm, repeats] of arms) {
          for (let repeat = 1; repeat <= repeats; repeat++) {
            const servedBulletIds: string[] = [];
            const jit = arm === "jit" || arm === "jit-placebo";
            const row = await runOne(input, {
              taskId,
              arm: "playbook",
              split: "held-out",
              crossFitArm: arm,
              repeat,
              servedBulletIds,
              ...(jit ? { jit: { bullets: jitBullets, placebo: arm === "jit-placebo" } } : {}),
              messagesFor: jit ? input.baselineMessages : async (task) => {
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
            const notesShown = row.notesShown ?? (arm === "placebo" ? filler.length : servedBulletIds.length);
            rows[arm].push({ taskId, repeat, success, steps, incomplete, stopReason, notesShown });
          }
        }
      }
      for (const arm of Object.keys(rows) as CrossFitArm[]) pooled[arm].push(...rows[arm]);
      report.folds.push({
        ...foldRecord(fold, trainTasks, evalTasks, curated, rows, input.stepRatio),
        ...(useJit ? { jitBulletIds: jitBullets.map((bullet) => bullet.id) } : {}),
        ...(admission ? { admission } : {}),
        ...(input.anchoredProfile && (systemRepeats || placeboRepeats)
          ? { placeboMatch: { full: blockRecord(bullets), placebo: blockRecord(filler) } } : {}),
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
    ...systemChecks(evalTasks, rows, stepRatio),
    scenarioCluster: analysis.contrasts.fullMinusBaseline ?? null,
  };
}

function systemChecks(evalTasks: readonly string[], rows: ArmRows, stepRatio: number | undefined) {
  if (!rows.full.length) return { shadow: null, stepGuard: null };
  const baselineScores = taskScores(rows.baseline);
  const systemScores = taskScores(rows.full);
  const { accept, outcome, reason, effect, lower, upper } = decideAcceptance({
    items: evalTasks.map((taskId) => ({
      id: taskId,
      incumbent: baselineScores.get(taskId)?.rate ?? 0,
      candidate: systemScores.get(taskId)?.rate ?? 0,
    })),
    direction: "maximize",
    parameters: playbookAcceptanceGate(),
  });
  return {
    shadow: { accept, outcome, reason, effect, lower, upper },
    stepGuard: stepRatioGuard(
      rows.baseline.map((row) => row.steps),
      rows.full.map((row) => row.steps),
      stepRatio,
    ),
  };
}

/** All contrasts use paired task means, clustered by scenario. Missing scores
 * have no pair. Keep disabled arms distinguishable from observed zero success. */
function analyzeArms(rows: ArmRows) {
  const arms = (Object.keys(rows) as CrossFitArm[]).filter(
    (arm) => (arm !== "full" && arm !== "jit" && arm !== "jit-placebo") || rows[arm].length > 0,
  );
  const scores = new Map(arms.map((arm) => [arm, taskScores(rows[arm])]));
  const baselineScores = scores.get("baseline")!;
  const byArm = Object.fromEntries(arms.map((arm) => {
    const scoresForArm = scores.get(arm)!;
    const matched = scenarioPairs(baselineScores, scoresForArm);
    const baseline = meanNumber(matched.map((pair) => pair.baselineSteps));
    const values = [...scoresForArm.values()];
    return [arm, {
      successRate: values.length ? meanNumber(values.map((value) => value.rate)) : null,
      stepRatio: baseline ? meanNumber(matched.map((pair) => pair.candidateSteps)) / baseline : null,
    }];
  }));
  // Select episodes before grouping. Other repeats of the same task may have shown a note.
  const noNoteShown = Object.fromEntries(arms.filter((arm) => arm !== "baseline").map((arm) => {
    const unseen = rows[arm].filter((row) => scored(row) && row.notesShown === 0);
    return [arm, {
      episodes: unseen.length,
      vsBaseline: scenarioClusterReport(scenarioPairs(baselineScores, taskScores(unseen))),
    }];
  }));
  function contrast(candidate: CrossFitArm, reference: CrossFitArm = "baseline") {
    return scenarioClusterReport(scenarioPairs(scores.get(reference)!, scores.get(candidate)!));
  }
  return { arms: byArm, noNoteShown, contrasts: {
    ...(scores.has("full") ? { fullMinusBaseline: contrast("full") } : {}),
    retrievedMinusBaseline: contrast("retrieved"),
    placeboMinusBaseline: contrast("placebo"),
    ...(scores.has("full") ? { fullMinusPlacebo: contrast("full", "placebo") } : {}),
    ...(scores.has("jit") ? { jitMinusBaseline: contrast("jit") } : {}),
    ...(scores.has("jit-placebo") ? { jitPlaceboMinusBaseline: contrast("jit-placebo") } : {}),
    ...(scores.has("jit") && scores.has("jit-placebo") ? { jitMinusJitPlacebo: contrast("jit", "jit-placebo") } : {}),
  } };
}

async function gateNotes(
  candidates: PlaybookBullet[],
  training: readonly EpisodeResult[],
  repeats: number,
  replay: (candidate: PlaybookBullet, taskId: string, repeat: number) => Promise<boolean>,
): Promise<AdmissionEvidence[]> {
  const baselineOutcomes = new Map<string, boolean[]>();
  const targets: { id: string; lookups: Set<string> }[] = [];
  const controls: typeof targets = [];
  for (const [id, rows] of scoredByTask(training)) {
    const reference = rows.sort((a, b) => a.repeat! - b.repeat!).slice(0, repeats);
    if (reference.length < repeats) continue;
    const outcomes = reference.map((row) => row.success);
    baselineOutcomes.set(id, outcomes);
    const lookups = new Set(reference.flatMap((row) =>
      (row.docLookups ?? []).map(({ app, api }) => `${app}.${api}`)));
    const solved = outcomes.filter(Boolean).length > repeats / 2;
    (solved ? controls : targets).push({ id, lookups });
  }
  return admitCandidates({
    candidates, cases: { targets, controls }, baselineOutcomes, policy: { repeats },
    appliesTo: (candidate, item) => candidate.scope?.some((key) => item.lookups.has(key)) ?? false,
    replay: (candidate, item, index) => {
      if (!candidate) throw new Error("Admission needs a recorded training baseline.");
      return replay(candidate, item.id, index + 1);
    },
  });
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
    admissionGate?: boolean;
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
    jit?: JitNotes;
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
    recordDocLookups: !!input.admissionGate && episode.arm === "baseline",
    ...(episode.jit ? { jit: episode.jit } : {}),
    recordHeldoutTraces: !!input.recordHeldoutTraces,
    includeApiNames: !!input.anchoredProfile && episode.arm === "baseline",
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
  row.servedBulletIds ??= episode.servedBulletIds ?? [];
  await input.onEpisode?.(row);
  if (row.stopReason === "cap") throw new CapStop(row.capReason ?? "total_cap");
  if (row.stopReason === "interrupted") throw new Error("Interrupted.");
  return row;
}

export function trainingReflectionRows(rows: readonly EpisodeResult[], trainTasks: readonly string[]) {
  return trainingBaselines(rows, trainTasks).map(reflectorFromEpisode);
}

function trainingBaselines(rows: readonly EpisodeResult[], trainTasks: readonly string[]) {
  const train = new Set(trainTasks);
  return rows.filter((row) =>
    row.arm === "baseline" && row.split === "train" && row.heldOut === false && train.has(row.taskId),
  );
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
  if (!Number.isSafeInteger(count) || count < 0) throw new Error(`${name} must be a non-negative integer.`);
  return count;
}

async function writeCrossFit(directory: string, report: CrossFitReport): Promise<void> {
  await mkdir(directory, { recursive: true });
  const body = `${JSON.stringify(report, null, 2)}\n`;
  await writeFile(join(directory, "cross-fit.json"), body, { mode: 0o600 });
  await writeFile(join(directory, "report.json"), body, { mode: 0o600 });
}

export type { PlaybookPlacement };
