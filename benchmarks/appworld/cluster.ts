import { exactMcNemar } from "../public/analysis.js";
import { mulberry32 } from "../kb-qa/stats.js";

export const SCENARIO_BOOTSTRAP_SAMPLES = 10_000;
export const SCENARIO_BOOTSTRAP_SEED = 17;
export const SCENARIO_BOOTSTRAP_CONFIDENCE = 0.95;

export interface ScenarioPair {
  scenarioId: string;
  baseline: number;
  candidate: number;
  baselineSteps: number;
  candidateSteps: number;
}

export interface ScenarioClusterReport {
  tasks: number;
  scenarios: number;
  /** Mean of candidate minus baseline, with a paired cluster bootstrap interval. */
  delta: {
    mean: number;
    lower: number;
    upper: number;
    confidence: number;
    samples: number;
    seed: number;
    method: "scenario-cluster-bootstrap";
  };
  /** Exact McNemar test on task successes. A sensitivity check beside the interval. */
  mcnemar: {
    treatmentOnly: number;
    referenceOnly: number;
    concordant: number;
    discordant: number;
    pValue: number;
    method: "exact-binomial";
  };
  /** Mean candidate steps divided by mean baseline steps. Null when the baseline mean is 0. */
  stepRatio: number | null;
}

/** Scenario id is the task id prefix before the last `_N`. */
export function scenarioKey(taskId: string): string {
  const index = taskId.lastIndexOf("_");
  if (index <= 0) return taskId;
  const suffix = taskId.slice(index + 1);
  if (!/^\d+$/.test(suffix)) return taskId;
  return taskId.slice(0, index);
}

/**
 * Tasks that share a scenario are drawn together.
 * The interval is a percentile bootstrap of the paired task delta.
 */
export function scenarioClusterReport(
  pairs: readonly ScenarioPair[],
  options?: { samples?: number; seed?: number; confidence?: number },
): ScenarioClusterReport | null {
  if (pairs.length === 0) return null;
  const samples = options?.samples ?? SCENARIO_BOOTSTRAP_SAMPLES;
  const seed = options?.seed ?? SCENARIO_BOOTSTRAP_SEED;
  const confidence = options?.confidence ?? SCENARIO_BOOTSTRAP_CONFIDENCE;
  if (!Number.isInteger(samples) || samples < 100)
    throw new Error("Scenario bootstrap sample count must be an integer of at least 100.");
  if (!Number.isInteger(seed)) throw new Error("Scenario bootstrap seed must be an integer.");
  if (!(confidence > 0 && confidence < 1)) throw new Error("Scenario bootstrap confidence must be between 0 and 1.");
  const groups = new Map<string, ScenarioPair[]>();
  for (const pair of pairs) {
    const list = groups.get(pair.scenarioId);
    if (list) list.push(pair);
    else groups.set(pair.scenarioId, [pair]);
  }
  const clusters = [...groups.values()];
  const mean = pairs.reduce((sum, pair) => sum + (pair.candidate - pair.baseline), 0) / pairs.length;
  const rng = mulberry32(seed);
  const means: number[] = [];
  for (let sample = 0; sample < samples; sample += 1) {
    let total = 0;
    let count = 0;
    for (let draw = 0; draw < clusters.length; draw += 1) {
      const cluster = clusters[Math.floor(rng() * clusters.length)]!;
      for (const pair of cluster) {
        total += pair.candidate - pair.baseline;
        count += 1;
      }
    }
    means.push(count === 0 ? 0 : total / count);
  }
  means.sort((left, right) => left - right);
  const tail = (1 - confidence) / 2;
  let treatmentOnly = 0;
  let referenceOnly = 0;
  let concordant = 0;
  for (const pair of pairs) {
    const left = pair.candidate >= 0.5 ? 1 : 0;
    const right = pair.baseline >= 0.5 ? 1 : 0;
    if (left === 1 && right === 0) treatmentOnly += 1;
    else if (left === 0 && right === 1) referenceOnly += 1;
    else concordant += 1;
  }
  const exact = exactMcNemar(treatmentOnly, referenceOnly);
  const baselineSteps = pairs.reduce((sum, pair) => sum + pair.baselineSteps, 0) / pairs.length;
  const candidateSteps = pairs.reduce((sum, pair) => sum + pair.candidateSteps, 0) / pairs.length;
  return {
    tasks: pairs.length,
    scenarios: clusters.length,
    delta: {
      mean,
      lower: percentile(means, tail),
      upper: percentile(means, 1 - tail),
      confidence,
      samples,
      seed,
      method: "scenario-cluster-bootstrap",
    },
    mcnemar: {
      treatmentOnly,
      referenceOnly,
      concordant,
      discordant: exact.discordant,
      pValue: exact.pValue,
      method: "exact-binomial",
    },
    stepRatio: baselineSteps === 0 ? null : candidateSteps / baselineSteps,
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const index = (sorted.length - 1) * p;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  if (low === high) return sorted[low]!;
  const weight = index - low;
  return sorted[low]! * (1 - weight) + sorted[high]! * weight;
}
