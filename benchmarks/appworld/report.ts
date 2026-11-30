import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  exactMcNemar,
  pairedBootstrapInterval,
  type PairedBootstrapInterval,
} from "../public/analysis.js";
import type { ArmName } from "./constants.js";
import type { EpisodeResult } from "./react.js";

export interface PairedComparison {
  mean: number;
  pairedBootstrap: PairedBootstrapInterval;
  mcnemar: {
    treatmentOnly: number;
    referenceOnly: number;
    concordant: number;
    discordant: number;
    pValue: number;
    method: "exact-binomial";
  };
}

export interface ArmReport {
  arm: ArmName;
  tasks: number;
  successes: number;
  rate: number;
  incomplete: boolean;
  scenarioGoalCompletion: number | null;
  scenarios: number;
  pairedVsBaseline: PairedComparison | null;
}

export interface AppWorldReport {
  schemaVersion: 1;
  complete: boolean;
  seed: number;
  stopped: { reason: string } | null;
  arms: ArmReport[];
  playbook: {
    state: string;
    reason: string;
    servedBaseline: boolean;
    bulletCount: number;
  } | null;
  spend: {
    totalMicroUsd: number;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    reasoningTokens: number;
  };
}

export async function appendEpisode(path: string, episode: EpisodeResult): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(episode)}\n`, { mode: 0o600 });
}

export async function writeReport(path: string, report: AppWorldReport): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export function armReport(
  arm: ArmName,
  episodes: readonly EpisodeResult[],
  baseline: readonly EpisodeResult[] | null,
  incomplete: boolean,
): ArmReport {
  const finished = episodes.filter((episode) => episode.split === "held-out");
  const successes = finished.filter((episode) => episode.success).length;
  const scenarios = scenarioGoal(finished);
  return {
    arm,
    tasks: finished.length,
    successes,
    rate: finished.length === 0 ? 0 : successes / finished.length,
    incomplete,
    scenarioGoalCompletion: scenarios.scenarios === 0 ? null : scenarios.rate,
    scenarios: scenarios.scenarios,
    pairedVsBaseline:
      arm === "baseline" || !baseline ? null : pairAgainst(baseline, finished),
  };
}

export function pairAgainst(
  baseline: readonly EpisodeResult[],
  treatment: readonly EpisodeResult[],
): PairedComparison | null {
  const base = new Map(baseline.filter((episode) => !episode.incomplete).map((episode) => [episode.taskId, episode.success]));
  const differences: number[] = [];
  let treatmentOnly = 0;
  let referenceOnly = 0;
  let concordant = 0;
  for (const episode of treatment) {
    if (episode.incomplete) continue;
    const reference = base.get(episode.taskId);
    if (reference === undefined) continue;
    const left = episode.success ? 1 : 0;
    const right = reference ? 1 : 0;
    differences.push(left - right);
    if (left === 1 && right === 0) treatmentOnly += 1;
    else if (left === 0 && right === 1) referenceOnly += 1;
    else concordant += 1;
  }
  if (differences.length === 0) return null;
  const exact = exactMcNemar(treatmentOnly, referenceOnly);
  return {
    mean: differences.reduce((sum, value) => sum + value, 0) / differences.length,
    pairedBootstrap: pairedBootstrapInterval(differences),
    mcnemar: {
      treatmentOnly,
      referenceOnly,
      concordant,
      discordant: exact.discordant,
      pValue: exact.pValue,
      method: "exact-binomial",
    },
  };
}

function scenarioGoal(episodes: readonly EpisodeResult[]): { scenarios: number; rate: number } {
  const groups = new Map<string, boolean[]>();
  for (const episode of episodes) {
    if (episode.incomplete) continue;
    const scores = groups.get(episode.scenarioId) ?? [];
    scores.push(episode.success);
    groups.set(episode.scenarioId, scores);
  }
  let passed = 0;
  for (const scores of groups.values()) if (scores.every(Boolean)) passed += 1;
  return { scenarios: groups.size, rate: groups.size === 0 ? 0 : passed / groups.size };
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
