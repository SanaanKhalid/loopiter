import { exactMcNemar } from "../public/analysis.js";
import { mulberry32 } from "../kb-qa/stats.js";

export const SCENARIO_BOOTSTRAP_SAMPLES = 10_000;
export const SCENARIO_BOOTSTRAP_SEED = 17;
export const SCENARIO_BOOTSTRAP_CONFIDENCE = 0.95;

export interface RepeatBit {
  repeat: number;
  passed: boolean;
}

export interface ScenarioPair {
  scenarioId: string;
  baseline: number;
  candidate: number;
  baselineRepeats?: readonly RepeatBit[];
  candidateRepeats?: readonly RepeatBit[];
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
    /** Plain exact-binomial denotes the legacy mean threshold. */
    method: "exact-binomial" | "exact-binomial-matched-majority" | "exact-binomial-mixed";
    repeatsCompared?: number | "varies";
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
    mcnemar: taskMcNemar(pairs),
    stepRatio: baselineSteps === 0 ? null : candidateSteps / baselineSteps,
  };
}

/** One vote per task. A tie on either side contributes no directional evidence. */
function taskMcNemar(pairs: readonly ScenarioPair[]): ScenarioClusterReport["mcnemar"] {
  let treatmentOnly = 0;
  let referenceOnly = 0;
  let legacy = false;
  const counts = new Set<number>();
  for (const pair of pairs) {
    const { baselineRepeats, candidateRepeats } = pair;
    let vote: number;
    if (baselineRepeats?.length && candidateRepeats?.length) {
      const k = Math.min(baselineRepeats.length, candidateRepeats.length);
      counts.add(k);
      const majority = (bits: readonly RepeatBit[]) => Math.sign(
        [...bits].sort((a, b) => a.repeat - b.repeat).slice(0, k)
          .reduce((sum, bit) => sum + (bit.passed ? 1 : -1), 0),
      );
      const treatment = majority(candidateRepeats);
      const reference = majority(baselineRepeats);
      vote = treatment && reference ? treatment - reference : 0;
    } else {
      legacy = true;
      vote = Number(pair.candidate >= 0.5) - Number(pair.baseline >= 0.5);
    }
    if (vote > 0) treatmentOnly++;
    if (vote < 0) referenceOnly++;
  }
  const exact = exactMcNemar(treatmentOnly, referenceOnly);
  return {
    treatmentOnly, referenceOnly,
    concordant: pairs.length - exact.discordant,
    discordant: exact.discordant,
    pValue: exact.pValue,
    method: !counts.size ? "exact-binomial" : legacy ? "exact-binomial-mixed" : "exact-binomial-matched-majority",
    ...(counts.size ? { repeatsCompared: counts.size === 1 && !legacy ? [...counts][0]! : "varies" } : {}),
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
