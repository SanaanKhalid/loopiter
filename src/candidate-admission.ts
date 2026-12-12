/** Compare each candidate with a shared no-note reference on its applicable cases. */
export interface AdmissionPolicy {
  /** Replays per case and arm. Default and minimum 2. */
  repeats?: number;
  /** Minimum observed target fixes. Default 1. */
  minFixes?: number;
  /** Extra control breaks allowed beyond reference noise. Default 0. */
  maxBreaks?: number;
  /** Minimum number of applicable control cases. Default 1. */
  minControls?: number;
}

export type AdmissionReason =
  | "admitted"
  | "rejected_regression"
  | "rejected_no_fix"
  | "noise_dominated"
  | "insufficient_controls";

export interface AdmissionEvidence {
  candidateId: string;
  targetFixes: number;
  targetLosses: number;
  targetAttempts: number;
  controlBreaks: number;
  controlAttempts: number;
  netFixes: number;
  referenceTargetPassRate: number | null;
  referenceControlPassRate: number | null;
  referenceFlipRate: number | null;
  admitted: boolean;
  reason: AdmissionReason;
}

type Identified = { id: string };
type Outcome = boolean | { passed: boolean };

export interface AdmitCandidatesOptions<Candidate extends Identified, Case extends Identified> {
  candidates: readonly Candidate[];
  cases: { targets: readonly Case[]; controls: readonly Case[] };
  replay: (candidate: Candidate | null, item: Case, repeatIndex: number) => Outcome | Promise<Outcome>;
  appliesTo?: (candidate: Candidate, item: Case) => boolean;
  /** Each supplied entry replaces the no-note replays for that case. */
  baselineOutcomes?: Readonly<Record<string, readonly boolean[]>> | ReadonlyMap<string, readonly boolean[]>;
  policy?: AdmissionPolicy;
}

function validateIds(items: readonly Identified[], label: string): void {
  const seen = new Set<string>();
  for (const { id } of items) {
    if (typeof id !== "string" || !id || seen.has(id))
      throw new Error(`Each ${label} needs a unique non-empty string id.`);
    seen.add(id);
  }
}

/**
 * Visit candidates in input order, targets before controls, repeats from zero.
 * On first use of a case, run all missing reference repeats before the candidate.
 * A reference with p passes in R repeats has p*(R-p) disagreeing unordered pairs.
 * Pool these across applicable cases. Compare counts by cross multiplication so
 * equality with the noise floor never counts as a gain or a gross regression.
 */
export async function admitCandidates<Candidate extends Identified, Case extends Identified>(
  input: AdmitCandidatesOptions<Candidate, Case>,
): Promise<AdmissionEvidence[]> {
  const { candidates, cases, replay, appliesTo, baselineOutcomes } = input;
  const { repeats = 2, minFixes = 1, maxBreaks = 0, minControls = 1 } = input.policy ?? {};
  if (!Number.isSafeInteger(repeats) || repeats < 2)
    throw new Error("repeats must be an integer of at least 2.");
  for (const [name, count] of Object.entries({ minFixes, maxBreaks, minControls })) {
    if (!Number.isSafeInteger(count) || count < 0)
      throw new Error(`${name} must be a non-negative integer.`);
  }
  validateIds(candidates, "candidate");
  validateIds([...cases.targets, ...cases.controls], "case");
  const references = new Map<string, readonly boolean[]>();
  if (baselineOutcomes) {
    const entries = baselineOutcomes instanceof Map ? baselineOutcomes : Object.entries(baselineOutcomes);
    for (const [id, outcomes] of entries) {
      const values = Array.isArray(outcomes) ? [...outcomes] : [];
      if (values.length !== repeats || values.some((value) => typeof value !== "boolean"))
        throw new Error(`Baseline for ${id} must contain ${repeats} booleans.`);
      references.set(id, values);
    }
  }

  async function run(candidate: Candidate | null, item: Case, index: number): Promise<boolean> {
    const result = await replay(candidate, item, index);
    const passed = typeof result === "boolean" ? result : result?.passed;
    if (typeof passed !== "boolean") throw new Error("Replay must return a boolean or {passed: boolean}.");
    return passed;
  }

  async function measure(candidate: Candidate, items: readonly Case[]) {
    let attempts = 0;
    let passes = 0;
    let flips = 0;
    let fixes = 0;
    let losses = 0;
    for (const item of items) {
      if (appliesTo && !appliesTo(candidate, item)) continue;
      let reference = references.get(item.id);
      if (!reference) {
        const outcomes: boolean[] = [];
        for (let i = 0; i < repeats; i++) outcomes.push(await run(null, item, i));
        references.set(item.id, outcomes);
        reference = outcomes;
      }
      const count = reference.filter(Boolean).length;
      passes += count;
      attempts += repeats;
      flips += count * (repeats - count);
      for (let i = 0; i < repeats; i++) {
        const passed = await run(candidate, item, i);
        if (passed && !reference[i]) fixes++;
        if (!passed && reference[i]) losses++;
      }
    }
    return { attempts, passRate: attempts ? passes / attempts : null, flips, fixes, losses };
  }

  const evidence: AdmissionEvidence[] = [];
  for (const candidate of candidates) {
    const targets = await measure(candidate, cases.targets);
    const controls = await measure(candidate, cases.controls);
    const flips = targets.flips + controls.flips;
    const pairs = (targets.attempts + controls.attempts) * (repeats - 1) / 2;
    const netFixes = targets.fixes - targets.losses - controls.losses;

    // First matching reason wins, including when a regression coincides with no fix.
    let reason: AdmissionReason;
    if (controls.attempts / repeats < minControls) reason = "insufficient_controls";
    else if ((controls.losses - maxBreaks) * pairs > flips * controls.attempts) reason = "rejected_regression";
    else if (targets.fixes < minFixes) reason = "rejected_no_fix";
    else if (netFixes * pairs <= flips * targets.attempts) reason = "noise_dominated";
    else reason = "admitted";

    evidence.push({
      candidateId: candidate.id,
      targetFixes: targets.fixes,
      targetLosses: targets.losses,
      targetAttempts: targets.attempts,
      controlBreaks: controls.losses,
      controlAttempts: controls.attempts,
      netFixes,
      referenceTargetPassRate: targets.passRate,
      referenceControlPassRate: controls.passRate,
      referenceFlipRate: pairs ? flips / pairs : null,
      admitted: reason === "admitted",
      reason,
    });
  }
  return evidence;
}
