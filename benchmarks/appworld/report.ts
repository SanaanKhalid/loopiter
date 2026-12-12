import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  pairedBootstrapInterval,
  type PairedBootstrapInterval,
} from "../public/analysis.js";
import type { ArmName } from "./constants.js";
import { loadRejectionLedger } from "../../src/acceptance-gate.js";
import type { PlaybookEvidence, PlaybookRoundReport } from "./playbook.js";
import type { ReflectorCheck, ReflectorStep } from "./reflector.js";
import { scenarioClusterReport, scenarioKey, type ScenarioClusterReport, type ScenarioPair } from "./cluster.js";
import type { EpisodeResult } from "./react.js";

export interface PairedComparison {
  mean: number;
  pairedBootstrap: PairedBootstrapInterval;
  mcnemar: ScenarioClusterReport["mcnemar"];
  /** Tasks that share a scenario are resampled together. */
  scenarioCluster: ScenarioClusterReport | null;
}

export interface ArmReport {
  arm: ArmName;
  tasks: number;
  successes: number;
  rate: number;
  infraErrors: number;
  incomplete: boolean;
  scenarioGoalCompletion: number | null;
  scenarios: number;
  scenariosExcluded: number;
  /** Sum of evaluator counts when the episode stored them. Missing counts stay unknown. */
  evaluation: {
    passCount: number | null;
    failCount: number | null;
    numTests: number | null;
    knownTasks: number;
  };
  /** Tasks whose evaluation finished and whose close still reported an error. */
  closeWarnings: {
    count: number;
    taskIds: string[];
  };
  pairedVsBaseline: PairedComparison | null;
}

export interface AppWorldReport {
  schemaVersion: 1;
  complete: boolean;
  runId: string;
  seed: number;
  stopped: { reason: string } | null;
  arms: ArmReport[];
  playbook: {
    state: string;
    reason: string;
    servedBaseline: boolean;
    bulletCount: number;
    /** Files beside this report. Null when the playbook arm did not run. */
    evidence: { candidate: string; decision: string } | null;
    /** One entry per finished round. Absent when the playbook ran a single cycle. */
    rounds?: PlaybookRoundReport[];
    /** Why the round session stopped. Absent for a single cycle. */
    stopReason?: string;
  } | null;
  /** Empty unless the playbook was seeded. Primary is seeded versus its starting arm. */
  heldOutComparisons: HeldOutComparison[];
  spend: {
    byCardMicroUsd?: { agent: number; playbook: number };
    totalMicroUsd: number;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    reasoningTokens: number;
  };
}

export interface HeldOutComparison {
  treatment: ArmName;
  reference: ArmName;
  role: "primary" | "secondary";
  paired: PairedComparison;
}

/** Parses a JSONL log. A torn final line, or any line that is not JSON, is skipped. */
export async function readEpisodes(path: string): Promise<EpisodeResult[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const rows: EpisodeResult[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      rows.push(normalizeEpisode(JSON.parse(line) as Partial<EpisodeResult>));
    } catch {
      // A crash can leave a partial last line. Ignore it.
    }
  }
  return rows;
}

export function episodeKey(
  episode: Pick<EpisodeResult, "arm" | "split" | "taskId" | "candidateHash">,
): string {
  return `${episode.arm}\t${episode.split}\t${episode.taskId}\t${episode.candidateHash}`;
}

export async function appendEpisode(path: string, episode: EpisodeResult): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(episode)}\n`, { mode: 0o600 });
}

export const PLAYBOOK_CANDIDATE_FILE = "playbook-candidate.json";
export const PLAYBOOK_DECISION_FILE = "playbook-decision.json";

export async function readPlaybookEvidence(directory: string): Promise<PlaybookEvidence | null> {
  try {
    const candidate = JSON.parse(await readFile(join(directory, PLAYBOOK_CANDIDATE_FILE), "utf8")) as PlaybookEvidence["candidate"];
    const decision = JSON.parse(await readFile(join(directory, PLAYBOOK_DECISION_FILE), "utf8")) as PlaybookEvidence["decision"];
    if (!candidate || !Array.isArray(candidate.bullets) || !decision) return null;
    decision.rejections = loadRejectionLedger(decision.rejections);
    return { candidate, decision };
  } catch {
    return null;
  }
}

export async function writePlaybookEvidence(
  directory: string,
  evidence: PlaybookEvidence,
): Promise<{ candidate: string; decision: string }> {
  await writeJson(join(directory, PLAYBOOK_CANDIDATE_FILE), evidence.candidate);
  await writeJson(join(directory, PLAYBOOK_DECISION_FILE), evidence.decision);
  return { candidate: PLAYBOOK_CANDIDATE_FILE, decision: PLAYBOOK_DECISION_FILE };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export async function writeReport(path: string, report: AppWorldReport): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export function armReport(
  arm: ArmName,
  episodes: readonly EpisodeResult[],
  baseline: readonly EpisodeResult[] | null,
  incomplete: boolean,
): ArmReport {
  const heldOut = episodes.filter((episode) => episode.split === "held-out");
  const scored = heldOut.filter((episode) => !episode.incomplete);
  const successes = scored.filter((episode) => episode.success).length;
  const scenarios = scenarioGoal(heldOut);
  return {
    arm,
    tasks: scored.length,
    successes,
    rate: scored.length === 0 ? 0 : successes / scored.length,
    infraErrors: heldOut.filter((episode) => episode.stopReason === "error").length,
    incomplete,
    scenarioGoalCompletion: scenarios.scenarios === 0 ? null : scenarios.rate,
    scenarios: scenarios.scenarios,
    scenariosExcluded: scenarios.excluded,
    evaluation: evaluationDetail(scored),
    closeWarnings: closeWarningDetail(heldOut),
    pairedVsBaseline:
      arm === "baseline" || !baseline ? null : pairAgainst(baseline, scored),
  };
}

export function closeWarningSummary(arms: readonly Pick<ArmReport, "arm" | "closeWarnings">[]): string {
  return arms
    .map((arm) => {
      const { count, taskIds } = arm.closeWarnings;
      const listed = taskIds.length === 0 ? "" : ` (${taskIds.join(", ")})`;
      return `${arm.arm} close warnings: ${count}${listed}`;
    })
    .join("\n");
}

function closeWarningDetail(episodes: readonly EpisodeResult[]): ArmReport["closeWarnings"] {
  const taskIds = episodes
    .filter((episode) => typeof episode.closeWarning === "string" && episode.closeWarning.length > 0)
    .map((episode) => episode.taskId);
  return { count: taskIds.length, taskIds };
}

export function heldOutComparisons(
  episodes: ReadonlyMap<ArmName, readonly EpisodeResult[]>,
  seeded: boolean,
): HeldOutComparison[] {
  if (!seeded) return [];
  const scored = (arm: ArmName) =>
    (episodes.get(arm) ?? []).filter((episode) => episode.split === "held-out" && !episode.incomplete);
  const rows = [
    { treatment: "playbook" as const, reference: "strong" as const, role: "primary" as const },
    { treatment: "playbook" as const, reference: "baseline" as const, role: "secondary" as const },
    { treatment: "strong" as const, reference: "baseline" as const, role: "secondary" as const },
  ];
  const comparisons: HeldOutComparison[] = [];
  for (const row of rows) {
    const paired = pairAgainst(scored(row.reference), scored(row.treatment));
    if (paired) comparisons.push({ ...row, paired });
  }
  return comparisons;
}

export type Outcome = Pick<EpisodeResult, "taskId" | "success" | "steps" | "incomplete" | "stopReason" | "repeat">;

export function scored(row: Outcome): boolean {
  return !row.incomplete && row.stopReason !== "error";
}

export function scoredByTask<T extends Outcome>(rows: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    if (!scored(row)) continue;
    const group = groups.get(row.taskId) ?? [];
    group.push(row);
    groups.set(row.taskId, group);
  }
  return groups;
}

export function taskScores(rows: readonly Outcome[]) {
  const groups = scoredByTask(rows);
  return new Map([...groups].map(([id, group]) => [id, {
    rate: group.filter((row) => row.success).length / group.length,
    steps: group.reduce((sum, row) => sum + row.steps, 0) / group.length,
    repeats: group.every((row) => row.repeat !== undefined)
      ? group.map((row) => ({ repeat: row.repeat!, passed: row.success })) : undefined,
  }]));
}

export function scenarioPairs(
  baseline: ReturnType<typeof taskScores>,
  treatment: ReturnType<typeof taskScores>,
  scenarioFor = scenarioKey,
): ScenarioPair[] {
  const pairs: ScenarioPair[] = [];
  for (const [id, value] of treatment) {
    const reference = baseline.get(id);
    if (!reference) continue;
    pairs.push({
      scenarioId: scenarioFor(id),
      baseline: reference.rate, candidate: value.rate,
      baselineSteps: reference.steps, candidateSteps: value.steps,
      ...(reference.repeats && value.repeats
        ? { baselineRepeats: reference.repeats, candidateRepeats: value.repeats } : {}),
    });
  }
  return pairs;
}

export function pairAgainst(
  baseline: readonly EpisodeResult[],
  treatment: readonly EpisodeResult[],
): PairedComparison | null {
  const scenarios = new Map(treatment.map((row) => [row.taskId, row.scenarioId]));
  const pairs = scenarioPairs(taskScores(baseline), taskScores(treatment), (id) => scenarios.get(id) || scenarioKey(id));
  const scenarioCluster = scenarioClusterReport(pairs);
  if (!scenarioCluster) return null;
  return {
    mean: scenarioCluster.delta.mean,
    pairedBootstrap: pairedBootstrapInterval(pairs.map((pair) => pair.candidate - pair.baseline)),
    mcnemar: scenarioCluster.mcnemar,
    scenarioCluster,
  };
}

function countOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeEpisode(row: Partial<EpisodeResult>): EpisodeResult {
  const trace = stepsOf(row.trace);
  const checks = checksOf(row.checks);
  return {
    taskId: row.taskId ?? "",
    scenarioId: row.scenarioId ?? "",
    arm: row.arm ?? "baseline",
    split: row.split ?? "held-out",
    success: row.success === true,
    incomplete: row.incomplete === true,
    steps: typeof row.steps === "number" ? row.steps : 0,
    inputTokens: typeof row.inputTokens === "number" ? row.inputTokens : 0,
    outputTokens: typeof row.outputTokens === "number" ? row.outputTokens : 0,
    cachedInputTokens: typeof row.cachedInputTokens === "number" ? row.cachedInputTokens : 0,
    reasoningTokens: typeof row.reasoningTokens === "number" ? row.reasoningTokens : 0,
    reused: row.reused === true,
    stopReason: row.stopReason ?? "error",
    capReason: row.capReason ?? null,
    error: row.error ?? null,
    runId: row.runId ?? "",
    candidateHash: row.candidateHash ?? "",
    passCount: countOrNull(row.passCount),
    failCount: countOrNull(row.failCount),
    numTests: countOrNull(row.numTests),
    difficulty: countOrNull(row.difficulty),
    ...(typeof row.closeWarning === "string" && row.closeWarning ? { closeWarning: row.closeWarning } : {}),
    ...(row.heldOut !== undefined ? { heldOut: row.heldOut } : {}),
    ...(row.crossFitArm !== undefined ? { crossFitArm: row.crossFitArm } : {}),
    ...(row.repeat !== undefined ? { repeat: row.repeat } : {}),
    ...(row.servedBulletIds !== undefined ? { servedBulletIds: row.servedBulletIds } : {}),
    ...(row.modelCalls !== undefined ? { modelCalls: row.modelCalls } : {}),
    ...(row.outputTokensPerStep !== undefined ? { outputTokensPerStep: row.outputTokensPerStep } : {}),
    ...(row.stopPoint !== undefined ? { stopPoint: row.stopPoint } : {}),
    ...(row.docLookupCalls !== undefined ? { docLookupCalls: row.docLookupCalls } : {}),
    ...(row.docLookups !== undefined ? { docLookups: row.docLookups } : {}),
    ...(row.notesShown !== undefined ? { notesShown: row.notesShown } : {}),
    ...(trace ? { trace } : {}),
    ...(checks ? { checks } : {}),
  };
}

function stepsOf(value: unknown): ReflectorStep[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const steps: ReflectorStep[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return undefined;
    const action = (item as { action?: unknown }).action;
    const output = (item as { output?: unknown }).output;
    if (typeof action !== "string" || typeof output !== "string") return undefined;
    const injectedNotes = (item as ReflectorStep).injectedNotes;
    steps.push({ action, output, ...(typeof injectedNotes === "string" ? { injectedNotes } : {}) });
  }
  return steps;
}

function checksOf(value: unknown): ReflectorCheck[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const checks: ReflectorCheck[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return undefined;
    const record = item as { requirement?: unknown; passed?: unknown; message?: unknown; label?: unknown };
    if (typeof record.requirement !== "string" || typeof record.passed !== "boolean") return undefined;
    if (record.message !== undefined && typeof record.message !== "string") return undefined;
    const label = typeof record.label === "string" && record.label ? record.label : undefined;
    checks.push({
      requirement: record.requirement,
      passed: record.passed,
      message: typeof record.message === "string" ? record.message : "",
      ...(label ? { label } : {}),
    });
  }
  return checks;
}

function evaluationDetail(episodes: readonly EpisodeResult[]): ArmReport["evaluation"] {
  const known = episodes.filter(
    (episode) => episode.passCount !== null && episode.failCount !== null && episode.numTests !== null,
  );
  if (known.length === 0) return { passCount: null, failCount: null, numTests: null, knownTasks: 0 };
  return {
    passCount: known.reduce((sum, episode) => sum + (episode.passCount ?? 0), 0),
    failCount: known.reduce((sum, episode) => sum + (episode.failCount ?? 0), 0),
    numTests: known.reduce((sum, episode) => sum + (episode.numTests ?? 0), 0),
    knownTasks: known.length,
  };
}

function scenarioGoal(
  episodes: readonly EpisodeResult[],
): { scenarios: number; rate: number; excluded: number } {
  const groups = new Map<string, EpisodeResult[]>();
  for (const episode of episodes) {
    const scores = groups.get(episode.scenarioId) ?? [];
    scores.push(episode);
    groups.set(episode.scenarioId, scores);
  }
  let passed = 0;
  let counted = 0;
  let excluded = 0;
  for (const scores of groups.values()) {
    if (scores.some((episode) => episode.incomplete || episode.stopReason === "error")) {
      excluded += 1;
      continue;
    }
    counted += 1;
    if (scores.every((episode) => episode.success)) passed += 1;
  }
  return { scenarios: counted, rate: counted === 0 ? 0 : passed / counted, excluded };
}

let writeChain: Promise<unknown> = Promise.resolve();

export function queueEpisode(path: string, episode: EpisodeResult): Promise<void> {
  const run = writeChain.then(() => appendEpisode(path, episode));
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
