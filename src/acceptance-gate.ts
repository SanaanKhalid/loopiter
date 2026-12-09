import { redactKnownSecrets, secretSpellings, trimPartialRedactionMarker } from "./declared-secrets.js";
import failureDetailRuleFile from "./failure-detail-rules.js";
import { redactCapture } from "./integrations/privacy.js";
import { hash, stableJson } from "./utils.js";

/**
 * Acceptance rule for a candidate versus the incumbent on the same items.
 * The lower bound of a two-sided interval must clear `minimumEffect`.
 * That lower bound is the same cutoff as a one-sided bound at
 * `(1 + confidence) / 2` (0.95 when confidence is 0.90).
 * Paired scores use a fixed-seed percentile bootstrap. Items are sorted by id
 * before resampling, so the bound does not depend on input order.
 * `minimumItems` defaults to 0. A percentile interval on one or two items can
 * accept a one-sided difference; callers that need a floor set `minimumItems`
 * or the policy unit counts. `minimumDecisive` counts items whose scores
 * differ. Below that count the outcome is `insufficient` and the interval is
 * not used, except in headroom mode. 0 leaves that guard off.
 * `decisiveFloor: "headroom"` caps that count at the items the incumbent has
 * not already solved, which cannot exceed the set size. The sign-test count
 * stays the ceiling, and it stays in force when nothing is left to gain.
 * With that cap, an omitted or zero `minimumDecisive` means the sign-test
 * ceiling, not an off guard. If headroom is below that ceiling and the lower
 * bound does not clear, the result stays `insufficient` when the bootstrap
 * upper bound is still at or above `minimumEffect`. That is not a rejection.
 * If the upper bound is below `minimumEffect`, the result is a rejection.
 * A short decisive count is also a rejection when the point estimate is a
 * net loss, even when the upper bound only ties `minimumEffect`. The lower
 * bound is not relaxed.
 * `maxRegressions` rejects a candidate that makes more solved items worse
 * than that count. Omitted, the regression guard is off. Aggregate counts,
 * used only when no paired items are supplied, use a Newcombe interval built
 * from Wilson bounds. Those counts have no per-item pass or fail, so neither
 * the headroom cap nor the regression guard runs.
 * An optional second incumbent score on every item measures run-to-run jitter.
 * The same bootstrap, seed, and id order produce an upper bound on the absolute
 * mean of that pair. The candidate must clear the larger of `minimumEffect`
 * and that bound. Omitting the second score records the floor as not measured.
 */

/**
 * Smallest unanimous decisive count whose one-sided sign-test tail falls under
 * the two-sided interval tail. At confidence 0.90 that tail is 0.05:
 * 2^-5 = 0.03125 is under it and 2^-4 = 0.0625 is not, so the floor is 5.
 * This is a sign-test floor. The percentile bootstrap can still clear a tie
 * on a smaller unanimous sample, which is why a confidence policy cannot set
 * a lower decisive minimum.
 */
export function minimumDecisiveFloor(confidence: number): number {
  if (!(confidence > 0 && confidence < 1))
    throw new Error("Confidence must be between 0 and 1.");
  const alpha = (1 - confidence) / 2;
  let count = 1;
  let tail = 0.5;
  while (tail >= alpha) {
    count += 1;
    tail /= 2;
    if (count > 64) throw new Error("Decisive floor is not usable at this confidence.");
  }
  return count;
}

/** Hard ceiling so a policy or a replayed log cannot allocate an unbounded sample list. */
export const MAX_BOOTSTRAP_SAMPLES = 100_000;

export interface GateItem {
  id: string;
  incumbent: number;
  candidate: number;
  /**
   * Second score of the same incumbent on this item. Present on every item
   * when the noise floor was measured, and absent on every item when it was not.
   */
  incumbentRepeat?: number;
}

export interface NoiseFloorRecord {
  /** Upper bound on |effect| of two incumbent runs. Null when the check did not run. */
  value: number | null;
  method: "paired-bootstrap" | "not_measured";
  /** Items in the re-score. Null when the check did not run. */
  items: number | null;
  /** Extra incumbent scores. One per item when the re-score ran. Null when unknown. */
  calls: number | null;
}

export interface UnpairedCounts {
  candidateSuccesses: number;
  candidateTrials: number;
  incumbentSuccesses: number;
  incumbentTrials: number;
}

export interface GateParameters {
  minimumEffect: number;
  confidence: number;
  samples: number;
  seed: number;
  /** Reject before the interval when the item count is below this. 0 leaves the guard off. */
  minimumItems: number;
  /**
   * Paired items whose scores differ. Below this the outcome is insufficient
   * and the interval is not used. 0 or omitted leaves the guard off.
   * With `decisiveFloor: "headroom"` this is the ceiling, not a flat requirement.
   * Omitted or 0 in that mode uses the sign-test ceiling. In `sign_test` mode,
   * omitted or 0 leaves the guard off.
   */
  minimumDecisive?: number;
  /**
   * `sign_test` uses `minimumDecisive` as a flat count.
   * `headroom` caps that count at the incumbent's unsolved items.
   * Omitted means `sign_test`.
   */
  decisiveFloor?: "sign_test" | "headroom";
  /**
   * Score that already counts as solved. Required for `headroom` and for
   * `maxRegressions`. Maximize treats a lower score as unsolved. Minimize
   * treats a higher score as unsolved.
   * This should be the far end of the metric range. A value inside the range
   * counts better-than-that scores as unsolved, so the cap is no longer the
   * incumbent's failures. `compare` passes the range end. A direct caller
   * can pass any finite score.
   */
  solvedScore?: number;
  /**
   * Reject when more than this many solved incumbent items get worse.
   * Omitted leaves the guard off. 0 rejects every such item.
   */
  maxRegressions?: number;
}

export const DEFAULT_GATE: GateParameters = {
  minimumEffect: 0,
  confidence: 0.9,
  samples: 2_000,
  seed: 17,
  minimumItems: 0,
};

export type GateReason =
  | "accepted"
  | "below_minimum_effect"
  | "minimum_items"
  | "insufficient_decisive"
  | "empty_sample"
  | "regression_guard";

/** Reasons a ledger keeps. Insufficient evidence is not one of them. */
export type RejectionReason =
  | "below_minimum_effect"
  | "minimum_items"
  | "empty_sample"
  | "regression_guard"
  | "below_minimum_improvement";

export type GateOutcome = "accepted" | "rejected" | "insufficient";

export interface GateDecision {
  accept: boolean;
  outcome: GateOutcome;
  reason: GateReason;
  lower: number | null;
  upper: number | null;
  effect: number;
  method: "paired-bootstrap" | "newcombe-wilson";
  itemCount: number;
  /** Items whose scores differ. Null when this check did not count them. */
  decisive: number | null;
  /** Decisive items required. Null when that guard did not run. Never 0 for "off". */
  required: number | null;
  /**
   * Solved incumbent items the candidate made worse.
   * Null when the regression guard did not run.
   */
  regressions: number | null;
  /** Configured regression cap. Null when the guard did not run. */
  regressionLimit: number | null;
  /**
   * Items the incumbent has not solved. Null when the floor is not the headroom cap.
   */
  headroom: number | null;
  /** Run-to-run bound. `not_measured` and nulls when the incumbent was not re-scored. */
  noiseFloor: NoiseFloorRecord;
  /** max(minimumEffect, noiseFloor). Null when the noise check did not run. */
  effectiveThreshold: number | null;
  /** Which bar set the effective threshold. Null when the noise check did not run. */
  bindingThreshold: "minimum_effect" | "noise_floor" | "tie" | null;
  /**
   * Present when a caller recorded a retention check on this decision.
   * Absent on logs written before retention, which explain as not_measured.
   */
  retention?: RetentionDecision;
}

interface AppliedNoise {
  record: NoiseFloorRecord;
  effective: number | null;
  binding: GateDecision["bindingThreshold"];
  bar: number;
}

/** Two-sided normal quantiles. Other levels use Acklam's inverse normal. */
const Z_95 = 1.959963984540054;
const Z_90 = 1.6448536269514722;

export function gateParameters(
  partial?: Partial<GateParameters> | null,
): GateParameters {
  return {
    minimumEffect: partial?.minimumEffect ?? DEFAULT_GATE.minimumEffect,
    confidence: partial?.confidence ?? DEFAULT_GATE.confidence,
    samples: partial?.samples ?? DEFAULT_GATE.samples,
    seed: partial?.seed ?? DEFAULT_GATE.seed,
    minimumItems: partial?.minimumItems ?? DEFAULT_GATE.minimumItems,
    ...(partial?.minimumDecisive !== undefined
      ? { minimumDecisive: partial.minimumDecisive }
      : {}),
    ...(partial?.decisiveFloor !== undefined ? { decisiveFloor: partial.decisiveFloor } : {}),
    ...(partial?.solvedScore !== undefined ? { solvedScore: partial.solvedScore } : {}),
    ...(partial?.maxRegressions !== undefined ? { maxRegressions: partial.maxRegressions } : {}),
  };
}

interface PairStats {
  regressions: number | null;
  regressionLimit: number | null;
  headroom: number | null;
}

const NO_PAIR: PairStats = { regressions: null, regressionLimit: null, headroom: null };

/**
 * Decisive items required when the floor is capped by incumbent headroom.
 * `signTestFloor` is the unanimous sign-test count. A non-regressing edit can
 * change at most `headroom` items, and headroom cannot exceed `itemCount`.
 * The requirement is the smaller of those when headroom is positive, so a
 * small unsolved set can still show a gain. Headroom 0 keeps the sign-test
 * count: the incumbent has nothing left to gain. This does not change the
 * bootstrap lower bound.
 */
export function headroomDecisiveRequirement(
  signTestFloor: number,
  headroom: number,
  itemCount: number,
): number {
  if (!Number.isInteger(signTestFloor) || signTestFloor < 1)
    throw new Error("Sign-test floor must be a positive integer.");
  if (!Number.isInteger(headroom) || headroom < 0)
    throw new Error("Headroom must be a non-negative integer.");
  if (!Number.isInteger(itemCount) || itemCount < 0)
    throw new Error("Item count must be a non-negative integer.");
  if (headroom === 0) return signTestFloor;
  return Math.min(signTestFloor, headroom, itemCount);
}

/** Items the incumbent has not already solved. */
export function incumbentHeadroom(
  items: readonly { incumbent: number }[],
  direction: "maximize" | "minimize",
  solvedScore: number,
): number {
  if (!Number.isFinite(solvedScore)) throw new Error("solvedScore must be finite.");
  let count = 0;
  for (const item of items) {
    if (!Number.isFinite(item.incumbent)) throw new Error("Paired scores must be finite.");
    const unsolved =
      direction === "minimize" ? item.incumbent > solvedScore : item.incumbent < solvedScore;
    if (unsolved) count += 1;
  }
  return count;
}

export function decideAcceptance(input: {
  items?: readonly GateItem[];
  unpaired?: UnpairedCounts;
  direction?: "maximize" | "minimize";
  parameters?: Partial<GateParameters> | null;
}): GateDecision {
  const parameters = gateParameters(input.parameters);
  validateParameters(parameters);
  const direction = input.direction ?? "maximize";
  const sign = direction === "maximize" ? 1 : -1;
  const items = input.items ?? [];
  // Paired items take precedence. Unpaired counts are used only when no items are passed.
  if (items.length > 0) return decidePaired(items, sign, direction, parameters);
  if (input.unpaired) return decideUnpaired(input.unpaired, sign, parameters);
  return {
    accept: false,
    outcome: "rejected",
    reason: "empty_sample",
    lower: null,
    upper: null,
    effect: 0,
    method: "paired-bootstrap",
    itemCount: 0,
    decisive: null,
    required: null,
    ...NO_PAIR,
    ...noiseFields(absentNoise(parameters.minimumEffect)),
  };
}

function decidePaired(
  items: readonly GateItem[],
  sign: number,
  direction: "maximize" | "minimize",
  parameters: GateParameters,
): GateDecision {
  const ordered = orderPairedItems(items);
  const noise = noiseFromRepeats(ordered, parameters);
  const headroomMode = parameters.decisiveFloor === "headroom";
  const guardOn = parameters.maxRegressions !== undefined;
  const solved = parameters.solvedScore;
  if ((headroomMode || guardOn) && (solved === undefined || !Number.isFinite(solved)))
    throw new Error("solvedScore is required for the headroom floor and the regression guard.");
  const diffs: number[] = [];
  let decisive = 0;
  let regressions = 0;
  let headroom = 0;
  for (const item of ordered) {
    if (item.candidate !== item.incumbent) decisive += 1;
    const directed = sign * (item.candidate - item.incumbent);
    diffs.push(directed);
    if (solved === undefined) continue;
    const unsolved = direction === "minimize" ? item.incumbent > solved : item.incumbent < solved;
    if (unsolved) headroom += 1;
    const passed = direction === "minimize" ? item.incumbent <= solved : item.incumbent >= solved;
    if (passed && directed < 0) regressions += 1;
  }
  const required = requiredDecisive(parameters, headroom, ordered.length);
  const stats: PairStats = {
    regressions: guardOn ? regressions : null,
    regressionLimit: guardOn ? parameters.maxRegressions! : null,
    headroom: headroomMode ? headroom : null,
  };
  // A candidate that breaks too many solved items is a rejection even when
  // the decisive count would otherwise wait for more evidence.
  if (guardOn && regressions > parameters.maxRegressions!) {
    const interval = bootstrapMeanInterval(diffs, parameters);
    return {
      accept: false,
      outcome: "rejected",
      reason: "regression_guard",
      lower: interval.lower,
      upper: interval.upper,
      effect: interval.effect,
      method: "paired-bootstrap",
      itemCount: diffs.length,
      decisive,
      required,
      ...stats,
      ...noiseFields(noise),
    };
  }
  if (required !== null && decisive < required) {
    // Headroom still rejects a net loss, and a candidate whose best case
    // cannot reach minimumEffect, before returning insufficient. An upper
    // bound that only ties minimumEffect stays insufficient when the point
    // estimate is not a loss.
    if (headroomMode) {
      const interval = bootstrapMeanInterval(diffs, parameters);
      const netLoss = interval.effect < 0 && interval.effect < parameters.minimumEffect;
      const unreachable = interval.upper < parameters.minimumEffect;
      if (netLoss || unreachable) {
        return {
          accept: false,
          outcome: "rejected",
          reason: "below_minimum_effect",
          lower: interval.lower,
          upper: interval.upper,
          effect: interval.effect,
          method: "paired-bootstrap",
          itemCount: diffs.length,
          decisive,
          required,
          ...stats,
          ...noiseFields(noise),
        };
      }
    }
    return insufficient(meanOf(diffs), diffs.length, decisive, required, "paired-bootstrap", noise, stats);
  }
  if (parameters.minimumItems > 0 && diffs.length < parameters.minimumItems)
    return blocked(
      "minimum_items",
      meanOf(diffs),
      diffs.length,
      decisive,
      required,
      "paired-bootstrap",
      noise,
      stats,
    );
  const interval = bootstrapMeanInterval(diffs, parameters);
  return uncertifiedHeadroom(
    finish(interval, diffs.length, decisive, required, "paired-bootstrap", noise, stats),
    parameters,
    headroom,
  );
}

/**
 * A headroom below the sign-test ceiling is too small to certify a gain.
 * When the lower bound does not clear but the upper bound is still at or
 * above `minimumEffect`, that is insufficient evidence, not a rejection:
 * nothing is deployed, the failure stop is unchanged, and the proposal is not
 * written to the rejection ledger. An upper bound below `minimumEffect` is a
 * rejection.
 */
function uncertifiedHeadroom(
  decision: GateDecision,
  parameters: GateParameters,
  headroom: number,
): GateDecision {
  if (parameters.decisiveFloor !== "headroom" || decision.reason !== "below_minimum_effect")
    return decision;
  const ceiling =
    parameters.minimumDecisive && parameters.minimumDecisive > 0
      ? parameters.minimumDecisive
      : minimumDecisiveFloor(parameters.confidence);
  if (headroom <= 0 || headroom >= ceiling) return decision;
  if (decision.upper !== null && decision.upper < parameters.minimumEffect) return decision;
  return {
    ...decision,
    accept: false,
    outcome: "insufficient",
    reason: "insufficient_decisive",
    lower: null,
    upper: null,
  };
}

function requiredDecisive(
  parameters: GateParameters,
  headroom: number,
  itemCount: number,
): number | null {
  if (parameters.decisiveFloor === "headroom") {
    const ceiling =
      parameters.minimumDecisive && parameters.minimumDecisive > 0
        ? parameters.minimumDecisive
        : minimumDecisiveFloor(parameters.confidence);
    return headroomDecisiveRequirement(ceiling, headroom, itemCount);
  }
  return decisiveRequirement(parameters);
}

function decideUnpaired(
  counts: UnpairedCounts,
  sign: number,
  parameters: GateParameters,
): GateDecision {
  validateCounts(counts);
  const itemCount = Math.min(counts.candidateTrials, counts.incumbentTrials);
  // Unpaired counts have no per-item scores, so the decisive-item guard does not run.
  if (parameters.minimumItems > 0 && itemCount < parameters.minimumItems) {
    const effect =
      sign *
      (counts.candidateSuccesses / counts.candidateTrials -
        counts.incumbentSuccesses / counts.incumbentTrials);
    return blocked(
      "minimum_items",
      effect,
      itemCount,
      null,
      null,
      "newcombe-wilson",
      absentNoise(parameters.minimumEffect),
      NO_PAIR,
    );
  }
  const interval = newcombeInterval(counts, parameters.confidence);
  const directed =
    sign === 1
      ? interval
      : { effect: -interval.effect, lower: -interval.upper, upper: -interval.lower };
  return finish(
    directed,
    itemCount,
    null,
    null,
    "newcombe-wilson",
    absentNoise(parameters.minimumEffect),
    NO_PAIR,
  );
}

function decisiveRequirement(parameters: GateParameters): number | null {
  const required = parameters.minimumDecisive ?? 0;
  return required > 0 ? required : null;
}

function finish(
  interval: { effect: number; lower: number; upper: number },
  itemCount: number,
  decisive: number | null,
  required: number | null,
  method: GateDecision["method"],
  noise: AppliedNoise,
  stats: PairStats,
): GateDecision {
  const accept = interval.lower > noise.bar;
  return {
    accept,
    outcome: accept ? "accepted" : "rejected",
    reason: accept ? "accepted" : "below_minimum_effect",
    lower: interval.lower,
    upper: interval.upper,
    effect: interval.effect,
    method,
    itemCount,
    decisive,
    required,
    ...stats,
    ...noiseFields(noise),
  };
}

function blocked(
  reason: "minimum_items",
  effect: number,
  itemCount: number,
  decisive: number | null,
  required: number | null,
  method: GateDecision["method"],
  noise: AppliedNoise,
  stats: PairStats,
): GateDecision {
  return {
    accept: false,
    outcome: "rejected",
    reason,
    lower: null,
    upper: null,
    effect,
    method,
    itemCount,
    decisive,
    required,
    ...stats,
    ...noiseFields(noise),
  };
}

function insufficient(
  effect: number,
  itemCount: number,
  decisive: number,
  required: number,
  method: GateDecision["method"],
  noise: AppliedNoise,
  stats: PairStats,
): GateDecision {
  return {
    accept: false,
    outcome: "insufficient",
    reason: "insufficient_decisive",
    lower: null,
    upper: null,
    effect,
    method,
    itemCount,
    decisive,
    required,
    ...stats,
    ...noiseFields(noise),
  };
}

/**
 * Upper bound on the absolute mean of two incumbent runs.
 * Diffs are second − first. The bound is the farther endpoint of the same
 * two-sided percentile interval the gate uses for a candidate. A constant
 * zero difference has bound 0. Items are sorted by UTF-8 id and the draw
 * restarts from `parameters.seed`.
 */
export function observedNoiseFloor(
  items: readonly { id: string; first: number; second: number }[],
  parameters: Pick<GateParameters, "samples" | "seed" | "confidence">,
): { value: number; effect: number; lower: number; upper: number; items: number } {
  if (items.length === 0) throw new Error("Noise floor needs at least one item.");
  const ordered = [...items].sort((a, b) =>
    Buffer.compare(Buffer.from(String(a.id)), Buffer.from(String(b.id))),
  );
  const seen = new Set<string>();
  const diffs: number[] = [];
  for (const item of ordered) {
    if (typeof item.id !== "string" || item.id.length === 0)
      throw new Error("Paired item id must be a non-empty string.");
    if (seen.has(item.id)) throw new Error(`Duplicate paired item id ${item.id}.`);
    seen.add(item.id);
    if (!Number.isFinite(item.first) || !Number.isFinite(item.second))
      throw new Error("Paired scores must be finite.");
    diffs.push(item.second - item.first);
  }
  const interval = bootstrapMeanInterval(diffs, parameters);
  return {
    value: Math.max(Math.abs(interval.lower), Math.abs(interval.upper)),
    effect: interval.effect,
    lower: interval.lower,
    upper: interval.upper,
    items: diffs.length,
  };
}

function noiseFromRepeats(items: readonly GateItem[], parameters: GateParameters): AppliedNoise {
  let present = 0;
  for (const item of items) if (item.incumbentRepeat !== undefined) present += 1;
  if (present === 0) return absentNoise(parameters.minimumEffect);
  if (present !== items.length)
    throw new Error("Incumbent repeat scores must cover every item.");
  const measured = observedNoiseFloor(
    items.map((item) => ({
      id: item.id,
      first: item.incumbent,
      second: item.incumbentRepeat as number,
    })),
    parameters,
  );
  return appliedNoise(parameters.minimumEffect, measured.value, measured.items);
}

function absentNoise(minimumEffect: number): AppliedNoise {
  return {
    record: { value: null, method: "not_measured", items: null, calls: null },
    effective: null,
    binding: null,
    bar: minimumEffect,
  };
}

function appliedNoise(minimumEffect: number, value: number, count: number): AppliedNoise {
  const binding =
    value > minimumEffect ? "noise_floor" : value < minimumEffect ? "minimum_effect" : "tie";
  const effective = Math.max(minimumEffect, value);
  return {
    record: { value, method: "paired-bootstrap", items: count, calls: count },
    effective,
    binding,
    bar: effective,
  };
}

function noiseFields(noise: AppliedNoise): Pick<
  GateDecision,
  "noiseFloor" | "effectiveThreshold" | "bindingThreshold"
> {
  return {
    noiseFloor: noise.record,
    effectiveThreshold: noise.effective,
    bindingThreshold: noise.binding,
  };
}

export function wilsonProportion(
  successes: number,
  trials: number,
  confidence = DEFAULT_GATE.confidence,
): { rate: number; lower: number; upper: number } {
  if (!Number.isInteger(successes) || successes < 0)
    throw new Error("Wilson successes must be a non-negative integer.");
  if (!Number.isInteger(trials) || trials <= 0)
    throw new Error("Wilson trials must be a positive integer.");
  if (successes > trials) throw new Error("Wilson successes cannot exceed trials.");
  const z = normalZ(confidence);
  const p = successes / trials;
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denom;
  const margin =
    (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denom;
  const lower = successes === 0 ? 0 : clamp01(center - margin);
  const upper = successes === trials ? 1 : clamp01(center + margin);
  return { rate: p, lower, upper };
}

/** Newcombe hybrid score interval for the difference of two independent proportions. */
export function newcombeInterval(
  counts: UnpairedCounts,
  confidence = DEFAULT_GATE.confidence,
): { effect: number; lower: number; upper: number } {
  validateCounts(counts);
  const left = wilsonProportion(counts.candidateSuccesses, counts.candidateTrials, confidence);
  const right = wilsonProportion(counts.incumbentSuccesses, counts.incumbentTrials, confidence);
  const effect = left.rate - right.rate;
  const lower = effect - Math.hypot(left.rate - left.lower, right.upper - right.rate);
  const upper = effect + Math.hypot(left.upper - left.rate, right.rate - right.lower);
  return { effect, lower, upper };
}

export function bootstrapMeanInterval(
  values: readonly number[],
  parameters: Pick<GateParameters, "samples" | "seed" | "confidence">,
): { effect: number; lower: number; upper: number } {
  if (values.length === 0) throw new Error("Bootstrap needs at least one value.");
  const effect = meanOf(values);
  const rng = mulberry32(parameters.seed);
  const means: number[] = [];
  for (let sample = 0; sample < parameters.samples; sample++) {
    let sum = 0;
    for (let index = 0; index < values.length; index++)
      sum += values[Math.floor(rng() * values.length)]!;
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  const tail = (1 - parameters.confidence) / 2;
  return {
    effect,
    lower: percentile(means, tail),
    upper: percentile(means, 1 - tail),
  };
}

/** Deterministic PRNG in [0, 1). The same seed replays the same stream. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normalZ(confidence: number): number {
  if (!(confidence > 0 && confidence < 1))
    throw new Error("Confidence must be between 0 and 1.");
  if (confidence === 0.95) return Z_95;
  if (confidence === 0.9) return Z_90;
  return inverseNorm(1 - (1 - confidence) / 2);
}

function validateParameters(parameters: GateParameters): void {
  if (!Number.isFinite(parameters.minimumEffect))
    throw new Error("minimumEffect must be finite.");
  if (!(parameters.confidence > 0 && parameters.confidence < 1))
    throw new Error("Confidence must be between 0 and 1.");
  if (
    !Number.isInteger(parameters.samples) ||
    parameters.samples < 100 ||
    parameters.samples > MAX_BOOTSTRAP_SAMPLES
  )
    throw new Error(
      `Bootstrap sample count must be an integer from 100 to ${MAX_BOOTSTRAP_SAMPLES}.`,
    );
  if (!Number.isSafeInteger(parameters.seed))
    throw new Error("Bootstrap seed must be an integer.");
  if (!Number.isInteger(parameters.minimumItems) || parameters.minimumItems < 0)
    throw new Error("minimumItems must be a non-negative integer.");
  if (
    parameters.minimumDecisive !== undefined &&
    (!Number.isInteger(parameters.minimumDecisive) || parameters.minimumDecisive < 0)
  )
    throw new Error("minimumDecisive must be a non-negative integer.");
  if (
    parameters.decisiveFloor !== undefined &&
    parameters.decisiveFloor !== "sign_test" &&
    parameters.decisiveFloor !== "headroom"
  )
    throw new Error("decisiveFloor must be sign_test or headroom.");
  if (parameters.solvedScore !== undefined && !Number.isFinite(parameters.solvedScore))
    throw new Error("solvedScore must be finite.");
  if (
    parameters.maxRegressions !== undefined &&
    (!Number.isInteger(parameters.maxRegressions) || parameters.maxRegressions < 0)
  )
    throw new Error("maxRegressions must be a non-negative integer.");
  if (
    (parameters.decisiveFloor === "headroom" || parameters.maxRegressions !== undefined) &&
    parameters.solvedScore === undefined
  )
    throw new Error("solvedScore is required for the headroom floor and the regression guard.");
}

function validateCounts(counts: UnpairedCounts): void {
  for (const [name, successes, trials] of [
    ["candidate", counts.candidateSuccesses, counts.candidateTrials],
    ["incumbent", counts.incumbentSuccesses, counts.incumbentTrials],
  ] as const) {
    if (!Number.isInteger(successes) || successes < 0)
      throw new Error(`${name} successes must be a non-negative integer.`);
    if (!Number.isInteger(trials) || trials <= 0)
      throw new Error(`${name} trials must be a positive integer.`);
    if (successes > trials) throw new Error(`${name} successes cannot exceed trials.`);
  }
}

const PAIRED_ITEM_FIELDS = new Set(["id", "incumbent", "candidate", "incumbentRepeat"]);

function orderPairedItems(items: readonly GateItem[]): GateItem[] {
  const ordered = [...items].sort((a, b) =>
    Buffer.compare(Buffer.from(String(a.id)), Buffer.from(String(b.id))),
  );
  const seen = new Set<string>();
  for (const item of ordered) {
    for (const key of Object.keys(item)) {
      if (!PAIRED_ITEM_FIELDS.has(key))
        throw new Error(`Unknown paired item field ${key}.`);
    }
    if (typeof item.id !== "string" || item.id.length === 0)
      throw new Error("Paired item id must be a non-empty string.");
    if (seen.has(item.id)) throw new Error(`Duplicate paired item id ${item.id}.`);
    seen.add(item.id);
    if (
      !Number.isFinite(item.incumbent) ||
      !Number.isFinite(item.candidate) ||
      (item.incumbentRepeat !== undefined && !Number.isFinite(item.incumbentRepeat))
    )
      throw new Error("Paired scores must be finite.");
  }
  return ordered;
}

function meanOf(values: readonly number[]): number {
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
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

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/** Acklam's inverse standard normal. Used for confidence levels other than 0.90 and 0.95. */
function inverseNorm(p: number): number {
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2,
    -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (p > 1 - plow) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return (
      -(
        (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
        ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
      )
    );
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
  );
}

/** How many retention decisions a ledger keeps. Older ones drop off the front. */
export const RETENTION_DECISION_LIMIT = 20;

/**
 * One control-split item score. The ledger stores these sorted by UTF-8 id.
 * The hosted ledger view reads this shape; it does not score items itself.
 */
export interface RetentionItemScore {
  id: string;
  score: number;
}

/**
 * Best control score remembered for one agent. `score` is the mean of `items`.
 * A later promotion replaces it only when the new control mean is strictly better.
 * Rollback does not write this record.
 */
export interface BestEverRecord {
  /** Version or candidate id that achieved `score`. */
  id: string;
  score: number;
  items: RetentionItemScore[];
}

/**
 * One retention check. `not_measured` uses nulls, never 0.
 * `retention_regression` blocks promotion. `insufficient` is not a pass.
 */
export interface RetentionDecision {
  outcome: "pass" | "retention_regression" | "insufficient" | "not_measured";
  reason: "pass" | "retention_regression" | "insufficient_decisive" | "not_measured";
  bestEverId: string | null;
  /** Lower bound of the objective-direction difference (candidate − bestEver). */
  lower: number | null;
  margin: number | null;
  /** Overlapping items. Null when the check did not measure them. */
  items: number | null;
}

export interface RetentionLedgerDecision extends RetentionDecision {
  candidateId: string;
}

/** Durable per-agent record stored beside controller state. */
export interface RetentionLedger {
  bestEver: BestEverRecord | null;
  decisions: RetentionLedgerDecision[];
}

export function notMeasuredRetention(): RetentionDecision {
  return {
    outcome: "not_measured",
    reason: "not_measured",
    bestEverId: null,
    lower: null,
    margin: null,
    items: null,
  };
}

export function emptyRetentionLedger(): RetentionLedger {
  return { bestEver: null, decisions: [] };
}

/**
 * Paired bootstrap of (candidate − bestEver), items sorted by UTF-8 id.
 * The lower bound uses the same seed, sample count, and confidence as the gate.
 * A lower bound below `-margin` is `retention_regression`.
 * Too few decisive overlaps is `insufficient`, not a pass.
 * No best-ever record, or no shared ids, is `not_measured` with nulls.
 */
export function decideRetention(input: {
  enabled: boolean;
  candidateItems: readonly RetentionItemScore[];
  bestEver: BestEverRecord | null;
  margin: number;
  direction?: "maximize" | "minimize";
  parameters: GateParameters;
}): RetentionDecision {
  if (!input.enabled) return notMeasuredRetention();
  validateParameters(input.parameters);
  if (!Number.isFinite(input.margin) || input.margin < 0)
    throw new Error("Retention margin must be a finite number >= 0.");
  const candidate = orderedScores(input.candidateItems, "candidate");
  if (!input.bestEver) return notMeasuredRetention();
  const best = orderedScores(input.bestEver.items, "best-ever");
  const bestById = new Map(best.map((item) => [item.id, item.score]));
  const paired = candidate.filter((item) => bestById.has(item.id));
  if (paired.length === 0) return notMeasuredRetention();
  const sign = (input.direction ?? "maximize") === "maximize" ? 1 : -1;
  const diffs: number[] = [];
  let decisive = 0;
  for (const item of paired) {
    const control = bestById.get(item.id)!;
    if (item.score !== control) decisive += 1;
    diffs.push(sign * (item.score - control));
  }
  const required = decisiveRequirement(input.parameters);
  if (required !== null && decisive < required) {
    return {
      outcome: "insufficient",
      reason: "insufficient_decisive",
      bestEverId: input.bestEver.id,
      lower: null,
      margin: input.margin,
      items: paired.length,
    };
  }
  const interval = bootstrapMeanInterval(diffs, input.parameters);
  if (interval.lower < -input.margin) {
    return {
      outcome: "retention_regression",
      reason: "retention_regression",
      bestEverId: input.bestEver.id,
      lower: interval.lower,
      margin: input.margin,
      items: paired.length,
    };
  }
  return {
    outcome: "pass",
    reason: "pass",
    bestEverId: input.bestEver.id,
    lower: interval.lower,
    margin: input.margin,
    items: paired.length,
  };
}

/**
 * Replace the record only when the shared item ids have a strictly better mean.
 * Maximize treats a larger shared mean as better. Minimize treats a smaller one as better.
 * No shared ids leaves the current record unchanged. A missing record accepts the first score.
 * The stored score is the mean of the winning candidate's own items.
 */
export function nextBestEver(input: {
  current: BestEverRecord | null;
  candidateId: string;
  items: readonly RetentionItemScore[];
  direction?: "maximize" | "minimize";
}): BestEverRecord {
  if (typeof input.candidateId !== "string" || input.candidateId.length === 0)
    throw new Error("Best-ever id must be a non-empty string.");
  const items = orderedScores(input.items, "candidate");
  if (items.length === 0) throw new Error("Best-ever record needs at least one item.");
  if (!input.current) {
    return { id: input.candidateId, score: meanOf(items.map((item) => item.score)), items };
  }
  const currentItems = orderedScores(input.current.items, "best-ever");
  const currentById = new Map(currentItems.map((item) => [item.id, item.score]));
  const overlap = items.filter((item) => currentById.has(item.id));
  if (overlap.length === 0) return input.current;
  const candidateMean = meanOf(overlap.map((item) => item.score));
  const currentMean = meanOf(overlap.map((item) => currentById.get(item.id)!));
  const better =
    (input.direction ?? "maximize") === "minimize"
      ? candidateMean < currentMean
      : candidateMean > currentMean;
  if (!better) return input.current;
  return { id: input.candidateId, score: meanOf(items.map((item) => item.score)), items };
}

/** Read a stored ledger. Invalid best-ever data throws instead of being kept. */
export function loadRetentionLedger(value: unknown): RetentionLedger {
  if (value === undefined || value === null) return emptyRetentionLedger();
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Retention ledger must be an object.");
  const record = value as { bestEver?: unknown; decisions?: unknown };
  if (!Array.isArray(record.decisions))
    throw new Error("Retention ledger decisions must be a list.");
  return {
    bestEver: record.bestEver == null ? null : loadBestEver(record.bestEver),
    decisions: record.decisions.map((decision, index) => loadLedgerDecision(decision, index)),
  };
}

function loadBestEver(value: unknown): BestEverRecord {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Retention ledger best-ever record must be an object.");
  const record = value as { id?: unknown; score?: unknown; items?: unknown };
  if (typeof record.id !== "string" || record.id.length === 0)
    throw new Error("Retention ledger best-ever id must be a non-empty string.");
  if (typeof record.score !== "number" || !Number.isFinite(record.score))
    throw new Error("Retention ledger best-ever score must be finite.");
  if (!Array.isArray(record.items))
    throw new Error("Retention ledger best-ever items must be a list.");
  const items = orderedScores(
    record.items.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item))
        throw new Error("Retention ledger best-ever item must be an object.");
      const row = item as { id?: unknown; score?: unknown };
      return { id: row.id as string, score: row.score as number };
    }),
    "best-ever",
  );
  return { id: record.id, score: record.score, items };
}

function loadLedgerDecision(value: unknown, index: number): RetentionLedgerDecision {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Retention ledger decision ${index} must be an object.`);
  const row = value as {
    candidateId?: unknown;
    outcome?: unknown;
    reason?: unknown;
    bestEverId?: unknown;
    lower?: unknown;
    margin?: unknown;
    items?: unknown;
  };
  if (typeof row.candidateId !== "string" || row.candidateId.length === 0)
    throw new Error(`Retention ledger decision ${index} is missing its candidate.`);
  if (
    row.outcome !== "pass" &&
    row.outcome !== "retention_regression" &&
    row.outcome !== "insufficient" &&
    row.outcome !== "not_measured"
  )
    throw new Error(`Retention ledger decision ${index} has an unknown outcome.`);
  if (typeof row.reason !== "string")
    throw new Error(`Retention ledger decision ${index} has no reason.`);
  if (row.outcome === "not_measured") {
    if (row.bestEverId != null || row.lower != null || row.margin != null || row.items != null)
      throw new Error(`Retention ledger decision ${index} records an unmeasured check as a number.`);
  } else if (typeof row.items !== "number" || !Number.isInteger(row.items) || row.items < 1) {
    throw new Error(`Retention ledger decision ${index} has an invalid item count.`);
  }
  if (row.lower != null && (typeof row.lower !== "number" || !Number.isFinite(row.lower)))
    throw new Error(`Retention ledger decision ${index} has a non-finite lower bound.`);
  if (row.margin != null && (typeof row.margin !== "number" || !Number.isFinite(row.margin)))
    throw new Error(`Retention ledger decision ${index} has a non-finite margin.`);
  return {
    candidateId: row.candidateId,
    outcome: row.outcome,
    reason: row.reason as RetentionLedgerDecision["reason"],
    bestEverId: typeof row.bestEverId === "string" ? row.bestEverId : null,
    lower: typeof row.lower === "number" ? row.lower : null,
    margin: typeof row.margin === "number" ? row.margin : null,
    items: typeof row.items === "number" ? row.items : null,
  };
}

export function rememberRetentionDecision(
  ledger: RetentionLedger,
  decision: RetentionLedgerDecision,
): RetentionLedger {
  return {
    bestEver: ledger.bestEver,
    decisions: [...ledger.decisions, decision].slice(-RETENTION_DECISION_LIMIT),
  };
}

function orderedScores(
  items: readonly RetentionItemScore[],
  label: string,
): RetentionItemScore[] {
  const ordered = [...items].sort((a, b) =>
    Buffer.compare(Buffer.from(String(a.id)), Buffer.from(String(b.id))),
  );
  const seen = new Set<string>();
  for (const item of ordered) {
    if (typeof item.id !== "string" || item.id.length === 0)
      throw new Error(`Retention ${label} item id must be a non-empty string.`);
    if (seen.has(item.id)) throw new Error(`Duplicate retention ${label} item id ${item.id}.`);
    seen.add(item.id);
    if (!Number.isFinite(item.score))
      throw new Error(`Retention ${label} scores must be finite.`);
  }
  return ordered;
}

/** How many rejected edits a ledger keeps. Older ones drop off the front. */
export const REJECTION_LEDGER_LIMIT = 20;

/**
 * Code points kept from a proposal so the ledger can show what was refused.
 * Callers may pass a smaller limit. The loader refuses a longer summary.
 */
export const REJECTION_SUMMARY_LIMIT = 4_000;

const REJECTION_REASONS = new Set<RejectionReason>([
  "below_minimum_effect",
  "minimum_items",
  "empty_sample",
  "regression_guard",
  "below_minimum_improvement",
]);

export function isRejectionReason(reason: string): reason is RejectionReason {
  return REJECTION_REASONS.has(reason as RejectionReason);
}

/**
 * One refused edit. `proposal` is the SHA-256 of the canonical proposal, so a
 * later round can skip that same edit. `summary` is empty unless the caller
 * opts in. An opted-in summary is the canonical proposal with ASCII control
 * characters removed and cut to `REJECTION_SUMMARY_LIMIT` code points. It is
 * not redaction: a proposal can contain user data, so the default is no text.
 */
export interface RejectedEdit {
  proposal: string;
  summary: string;
  reason: RejectionReason;
  effect: number;
  lower: number | null;
  upper: number | null;
  decisive: number | null;
  required: number | null;
  regressions: number | null;
  itemCount: number;
  /** Validation item ids the candidate made worse. Empty when none were recorded. */
  brokenTasks: string[];
}

export interface RejectionLedger {
  entries: RejectedEdit[];
}

export function emptyRejectionLedger(): RejectionLedger {
  return { entries: [] };
}

/** Identity of a proposal. The same canonical JSON hashes the same in both SDKs. */
export function rejectionProposalKey(proposal: unknown): string {
  return hash(proposal);
}

const summarySpace =
  /[\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/g;
const summaryRules = failureDetailRuleFile.rules.map(
  (rule) => [new RegExp(rule.pattern, rule.flags), rule.replace] as const,
);

function stripSummaryControls(text: string): string {
  let cleaned = "";
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code >= 0x20 && code !== 0x7f) cleaned += char;
  }
  return cleaned;
}

/** Pattern redaction on the full text. No length cut, so a secret is not split first. */
function redactSummaryPatterns(text: string): string {
  const normalized = text.replace(summarySpace, " ");
  const captured = redactCapture(normalized);
  const base = typeof captured === "string" ? captured : normalized;
  return summaryRules
    .reduce((value, [pattern, replace]) => value.replace(pattern, replace), base)
    .trim();
}

/** Declared spellings, case changes, one newline split, and shaped tokens. */
function redactSummarySecrets(text: string, secrets: readonly string[]): string {
  return redactKnownSecrets(text, secrets);
}

/**
 * Remove declared spellings from strings before canonical JSON escapes them again.
 * Keys and values are both visited. A spelling that is already escaped stays
 * matched, instead of gaining another escape in the excerpt.
 */
function claimExcerptKey(target: Record<string, unknown>, key: string): string {
  if (!Object.hasOwn(target, key)) return key;
  let suffix = 2;
  while (Object.hasOwn(target, `${key}#${suffix}`)) suffix += 1;
  return `${key}#${suffix}`;
}

function redactProposalText(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactKnownSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactProposalText(item, secrets));
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    // A plain object would drop a key named __proto__. A null prototype keeps it.
    const redacted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(source)) {
      const next = claimExcerptKey(redacted, redactKnownSecrets(key, secrets));
      redacted[next] = redactProposalText(source[key], secrets);
    }
    return redacted;
  }
  return value;
}

/**
 * Keep at most `limit` code points. A known secret that would be cut in half
 * is dropped instead of leaving its prefix.
 */
function capSummary(text: string, secrets: readonly string[], limit: number): string {
  const chars = [...text];
  if (chars.length <= limit) return text;
  const spellings = secrets.flatMap(secretSpellings);
  let end = limit;
  for (let guard = 0; guard < spellings.length + 1; guard += 1) {
    const head = chars.slice(0, end).join("");
    let trim = 0;
    for (const spelling of spellings) {
      const max = Math.min(spelling.length - 1, head.length);
      for (let len = max; len >= 1; len -= 1) {
        if (!head.endsWith(spelling.slice(0, len))) continue;
        const rest = chars.slice(end, end + spelling.length - len).join("");
        if (rest !== spelling.slice(len)) continue;
        trim = Math.max(trim, len);
        break;
      }
    }
    if (trim === 0) break;
    end -= trim;
  }
  return trimPartialRedactionMarker(chars.slice(0, Math.max(0, end)).join(""));
}

export function rejectionSummary(
  proposal: unknown,
  secrets: readonly string[] = [],
  limit = REJECTION_SUMMARY_LIMIT,
): string {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > REJECTION_SUMMARY_LIMIT)
    throw new Error("Rejection summary limit is out of range.");
  const cleaned = stripSummaryControls(stableJson(redactProposalText(proposal, secrets)));
  const hidden = redactSummarySecrets(cleaned, secrets);
  const patterned = redactSummaryPatterns(hidden);
  return capSummary(patterned, secrets, limit);
}

export function rejectionEdit(input: {
  proposal?: unknown;
  /** Use this key instead of hashing `proposal`. Skip and record must share it. */
  proposalKey?: string;
  /**
   * Store a length-capped excerpt of `proposal`. Default false.
   * Secrets are removed from the full text before the excerpt is cut.
   */
  includeSummary?: boolean;
  /** Harness secrets and declared credentials removed before the excerpt is cut. */
  secrets?: readonly string[];
  reason: RejectionReason;
  effect: number;
  lower: number | null;
  upper: number | null;
  decisive: number | null;
  required: number | null;
  regressions: number | null;
  itemCount: number;
  /** Item ids the candidate made worse. Omitted means none were recorded. */
  brokenTasks?: readonly string[];
  /** Excerpt length. Cannot exceed `REJECTION_SUMMARY_LIMIT`. */
  summaryLimit?: number;
}): RejectedEdit {
  if (!isRejectionReason(input.reason)) throw new Error("Rejection reason is not recordable.");
  if (!Number.isFinite(input.effect)) throw new Error("Rejection effect must be finite.");
  if (input.lower !== null && !Number.isFinite(input.lower))
    throw new Error("Rejection lower bound must be finite.");
  if (input.upper !== null && !Number.isFinite(input.upper))
    throw new Error("Rejection upper bound must be finite.");
  const proposal = input.proposalKey ?? (input.proposal !== undefined ? rejectionProposalKey(input.proposal) : "");
  if (!/^[0-9a-f]{64}$/.test(proposal)) throw new Error("Rejection proposal key must be a SHA-256 hex digest.");
  const brokenTasks = brokenTaskList(input.brokenTasks);
  return {
    proposal,
    summary:
      input.includeSummary && input.proposal !== undefined
        ? rejectionSummary(input.proposal, input.secrets ?? [], input.summaryLimit)
        : "",
    reason: input.reason,
    effect: input.effect,
    lower: input.lower,
    upper: input.upper,
    decisive: input.decisive,
    required: input.required,
    regressions: input.regressions,
    itemCount: input.itemCount,
    brokenTasks,
  };
}

function brokenTaskList(value: readonly string[] | undefined): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Rejection broken tasks must be a list.");
  const tasks: string[] = [];
  for (const task of value) {
    if (typeof task !== "string" || task.length === 0 || task.length > 200)
      throw new Error("Rejection broken task ids must be short strings.");
    tasks.push(task);
  }
  return tasks;
}

/** True when this proposal key was already refused. */
export function ledgerBlocks(ledger: RejectionLedger, proposalKey: string): boolean {
  return ledger.entries.some((entry) => entry.proposal === proposalKey);
}

/**
 * Append a rejection. The same proposal key replaces its earlier entry and
 * moves to the end. The list keeps the newest `REJECTION_LEDGER_LIMIT` entries.
 */
export function rememberRejection(ledger: RejectionLedger, edit: RejectedEdit): RejectionLedger {
  const kept = ledger.entries.filter((entry) => entry.proposal !== edit.proposal);
  return { entries: [...kept, edit].slice(-REJECTION_LEDGER_LIMIT) };
}

/** Read a stored ledger. Invalid entries throw instead of being kept. */
export function loadRejectionLedger(value: unknown): RejectionLedger {
  if (value === undefined || value === null) return emptyRejectionLedger();
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Rejection ledger must be an object.");
  const record = value as { entries?: unknown };
  if (!Array.isArray(record.entries)) throw new Error("Rejection ledger entries must be a list.");
  return { entries: record.entries.map((entry, index) => loadRejectedEdit(entry, index)) };
}

function loadRejectedEdit(value: unknown, index: number): RejectedEdit {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Rejection ledger entry ${index} must be an object.`);
  const row = value as Record<string, unknown>;
  if (typeof row.proposal !== "string" || !/^[0-9a-f]{64}$/.test(row.proposal))
    throw new Error(`Rejection ledger entry ${index} has an invalid proposal key.`);
  if (typeof row.summary !== "string" || [...row.summary].length > REJECTION_SUMMARY_LIMIT)
    throw new Error(`Rejection ledger entry ${index} has an invalid summary.`);
  if (typeof row.reason !== "string" || !isRejectionReason(row.reason))
    throw new Error(`Rejection ledger entry ${index} has an unknown reason.`);
  if (typeof row.effect !== "number" || !Number.isFinite(row.effect))
    throw new Error(`Rejection ledger entry ${index} has a non-finite effect.`);
  const lower = optionalFinite(row.lower, index, "lower");
  const upper = optionalFinite(row.upper, index, "upper");
  const decisive = optionalCount(row.decisive, index, "decisive");
  const required = optionalCount(row.required, index, "required");
  const regressions = optionalCount(row.regressions, index, "regressions");
  const itemCount = Object.hasOwn(row, "itemCount") ? row.itemCount : row.item_count;
  if (typeof itemCount !== "number" || !Number.isInteger(itemCount) || itemCount < 0)
    throw new Error(`Rejection ledger entry ${index} has an invalid item count.`);
  const broken = Object.hasOwn(row, "brokenTasks") ? row.brokenTasks : row.broken_tasks;
  return {
    proposal: row.proposal,
    summary: row.summary,
    reason: row.reason,
    effect: row.effect,
    lower,
    upper,
    decisive,
    required,
    regressions,
    itemCount,
    brokenTasks: broken === undefined ? [] : brokenTaskList(broken as string[]),
  };
}

function optionalFinite(value: unknown, index: number, name: string): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`Rejection ledger entry ${index} has a non-finite ${name}.`);
  return value;
}

function optionalCount(value: unknown, index: number, name: string): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    throw new Error(`Rejection ledger entry ${index} has an invalid ${name}.`);
  return value;
}
