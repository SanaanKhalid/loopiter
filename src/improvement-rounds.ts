/**
 * Several playbook rounds in one call.
 * The caller supplies each round. This module does not call a model.
 * Helpful and harmful counters change only when a round returns bullet marks.
 */

import {
  decideAcceptance,
  isRejectionReason,
  ledgerBlocks,
  emptyRejectionLedger,
  rejectionEdit,
  rejectionProposalKey,
  rememberRejection,
  type GateDecision,
  type GateItem,
  type GateParameters,
  type RejectionLedger,
} from "./acceptance-gate.js";
import {
  appendSecrets,
  redactKnownSecrets,
  rejectionSecretList,
  trimPartialRedactionMarker,
} from "./declared-secrets.js";
import {
  applyCuratorText,
  loadPlaybook,
  prunePlaybook,
  recordBulletFeedback,
  serializePlaybook,
  type CuratorMerge,
  type Playbook,
} from "./playbook.js";
import { clone, enumeration, fail, finite, integer, nonempty, object } from "./utils.js";

export type RoundVerdict = "accepted" | "rejected" | "insufficient" | "no_op";
export type RoundStopReason =
  | "rounds_complete"
  | "token_budget"
  | "consecutive_rejections"
  | "no_headroom";

export interface ImprovementRoundInput {
  /** 1-based index. */
  round: number;
  /** The current best accepted playbook. A rejected proposal is never this. */
  playbook: Playbook;
  /** Redacted traces from the previous round. Empty on the first round when none were given. */
  traces: string;
  rejections: RejectionLedger;
}

export interface RoundScoreInput {
  id: string;
  score: number;
}

export interface ImprovementRoundOutput {
  /** Curator JSON. Merged onto the current best playbook. */
  curatorText: string;
  /**
   * Traces the next round reflects on. Declared secrets and shaped tokens are removed.
   * Kept up to `TRACE_TEXT_LIMIT` code points.
   */
  traces: string;
  /** Absolute scores for the merged playbook. Required when the merge changes the playbook. */
  scores?: readonly RoundScoreInput[];
  /**
   * Absolute scores for the playbook this round started from.
   * Used only for the first round that reaches the gate. Later rounds pair
   * against the scores of the current best, not this list.
   */
  incumbentScores?: readonly RoundScoreInput[];
  /**
   * Tokens this round used. When `roundTokens` is set, the charge is the larger of the two.
   * Required when `roundTokens` is omitted.
   */
  tokens?: number;
  /** Credentials learned this round. Added to the redaction set and kept. */
  credentials?: readonly string[];
  /** Same as `credentials`. A function is called once. */
  taskCredentials?: readonly string[] | (() => readonly string[]);
  /**
   * Helpful and harmful counts to add before the curator merge.
   * Bullets where harmful then exceeds helpful are pruned.
   */
  bulletMarks?: readonly unknown[];
  /** Override the prune margin. Used when `bulletMarks` is also set, or on its own. */
  pruneMargin?: number;
  /**
   * Refuse the merged playbook without the acceptance gate.
   * The current best stays in place. The reason is stored on the round.
   */
  forceReject?: string;
}

export interface ImprovePlaybookOptions {
  playbook: Playbook;
  /** Rounds to run. Default 1. */
  rounds?: number;
  /**
   * Stop when charged tokens reach or pass this total, and do not start another round.
   * A round is also not started when its reserved tokens alone would pass the total.
   * Requires `roundTokens`. Omitted means no token cap.
   */
  tokenBudget?: number;
  /**
   * Tokens reserved for one round. The charge is the larger of this and the tokens the round reports.
   */
  roundTokens?: number;
  /** Stop after this many rejected proposals in a row. Omitted means no such stop. */
  maxConsecutiveRejections?: number;
  direction?: "maximize" | "minimize";
  /** Passed through to the acceptance gate. */
  gate?: Partial<GateParameters>;
  /**
   * Removed from stored traces before they are cut.
   * Omitted uses the same default as rejection excerpts: harness credentials and `taskCredentials`.
   */
  secrets?: readonly string[];
  /** Included in the default secret list when `secrets` is omitted. */
  taskCredentials?: () => readonly string[];
  /** Store a redacted excerpt on each rejected edit. Default false. */
  rejectionSummary?: boolean;
  /** ADD operations kept from one curator response. Default 8. */
  maxAdds?: number;
  /** Ignore EDIT and REMOVE from the curator text. Default false. */
  addsOnly?: boolean;
  /** Traces the first round reflects on. */
  traces?: string;
  onRound(input: ImprovementRoundInput): Promise<ImprovementRoundOutput>;
  /** Called after each finished round is recorded. A throw here stops the session. */
  onRecord?(record: ImprovementRoundRecord): void;
}

export interface PairedScore {
  id: string;
  incumbent: number;
  candidate: number;
}

export interface ImprovementRoundRecord {
  round: number;
  /** SHA-256 of the proposal. For a no-op this is the current best playbook. */
  proposal: string;
  verdict: RoundVerdict;
  reason: string;
  scores: PairedScore[];
  tokens: number;
  effect: number | null;
  lower: number | null;
  upper: number | null;
  headroom: number | null;
  decisive: number | null;
  required: number | null;
  regressions: number | null;
  /** Redacted traces this round produced, capped at `TRACE_TEXT_LIMIT` code points. */
  traces: string;
  /** Redacted excerpt of a rejected proposal. Empty when summaries are off. */
  summary: string;
}

export interface ImprovementRoundsSummary {
  rounds: ImprovementRoundRecord[];
  /** 1-based indexes of accepted rounds, in order. */
  acceptedRounds: number[];
  stopReason: RoundStopReason;
  /** Digest of the playbook the session started from. */
  baseline: string;
  /** Digest of the current best accepted playbook. */
  best: string;
  /** Mean of (best − baseline) in the objective direction. 0 when nothing was scored. */
  netEffect: number;
  changed: boolean;
  tokens: number;
  playbook: Playbook;
  rejections: RejectionLedger;
}

/** Code points of trace text kept for the next round and for the round record. */
export const TRACE_TEXT_LIMIT = 8_000;

const NO_GATE = {
  effect: null,
  lower: null,
  upper: null,
  headroom: null,
  decisive: null,
  required: null,
  regressions: null,
} as const;

function proposalDigest(playbook: Playbook): string {
  return rejectionProposalKey(playbook);
}

function capTrace(text: string): string {
  const chars = [...text];
  if (chars.length <= TRACE_TEXT_LIMIT) return text;
  return trimPartialRedactionMarker(chars.slice(0, TRACE_TEXT_LIMIT).join(""));
}

function redactRecordText(text: string, secrets: readonly string[]): string {
  if (text === "") return "";
  return capTrace(redactKnownSecrets(text, secrets));
}

function roundCredentials(output: ImprovementRoundOutput): string[] {
  const found: string[] = [];
  if (output.credentials !== undefined) {
    if (!Array.isArray(output.credentials)) fail("invalid_input", "credentials must be a list.");
    found.push(...output.credentials);
  }
  const tasks = output.taskCredentials;
  if (typeof tasks === "function") found.push(...tasks());
  else if (tasks !== undefined) {
    if (!Array.isArray(tasks)) fail("invalid_input", "taskCredentials must be a list.");
    found.push(...tasks);
  }
  return found;
}

function chargeForRound(reserved: number | undefined, reported: unknown): number {
  if (reserved === undefined) {
    integer(reported, "round tokens", 0);
    return reported;
  }
  if (reported === undefined) return reserved;
  integer(reported, "round tokens", 0);
  return Math.max(reserved, reported);
}

function compareUtf8(left: string, right: string): number {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

function readScores(value: unknown, name: string): Map<string, number> {
  if (!Array.isArray(value) || value.length === 0) fail("invalid_input", `${name} are required.`);
  const scores = new Map<string, number>();
  for (const item of value) {
    object(item, name);
    const id = item.id;
    const score = item.score;
    nonempty(id, `${name} id`);
    finite(score, `${name} score`);
    if (scores.has(id)) fail("invalid_input", `Duplicate ${name} id.`);
    scores.set(id, score);
  }
  return scores;
}

function sameIds(left: Map<string, number>, right: Map<string, number>): boolean {
  if (left.size !== right.size) return false;
  for (const id of left.keys()) if (!right.has(id)) return false;
  return true;
}

function paired(incumbent: Map<string, number>, candidate: Map<string, number>): GateItem[] {
  if (!sameIds(incumbent, candidate))
    fail("invalid_input", "Proposal scores must use the incumbent item ids.");
  return [...incumbent.keys()].sort(compareUtf8).map((id) => ({
    id,
    incumbent: incumbent.get(id)!,
    candidate: candidate.get(id)!,
  }));
}

function isNoOp(before: Playbook, merge: CuratorMerge): boolean {
  return merge.rejected || serializePlaybook(merge.playbook) === serializePlaybook(before);
}

function preparePlaybook(playbook: Playbook, output: ImprovementRoundOutput): Playbook {
  if (output.bulletMarks !== undefined && !Array.isArray(output.bulletMarks))
    fail("invalid_input", "bullet marks must be a list.");
  if (output.pruneMargin !== undefined && typeof output.pruneMargin !== "number")
    fail("invalid_input", "prune margin must be a number.");
  if (output.forceReject !== undefined && typeof output.forceReject !== "string")
    fail("invalid_input", "forceReject must be a string.");
  let current = playbook;
  const marks = output.bulletMarks;
  if (marks && marks.length > 0) current = recordBulletFeedback(current, marks).playbook;
  if (output.pruneMargin !== undefined || (marks !== undefined && marks.length > 0))
    current = prunePlaybook(
      current,
      output.pruneMargin === undefined ? undefined : { margin: output.pruneMargin },
    ).playbook;
  return current;
}

function brokenTaskIds(
  items: readonly { id: string; incumbent: number; candidate: number }[],
  direction: "maximize" | "minimize",
): string[] {
  return items
    .filter((item) =>
      direction === "maximize" ? item.candidate < item.incumbent : item.candidate > item.incumbent,
    )
    .map((item) => item.id);
}

function noOpReason(merge: CuratorMerge): string {
  return merge.rejected && merge.rejectReason ? merge.rejectReason : "no_op";
}

function gateFields(decision: GateDecision | undefined): Omit<
  ImprovementRoundRecord,
  "round" | "proposal" | "verdict" | "reason" | "scores" | "tokens" | "traces" | "summary"
> {
  if (!decision) return { ...NO_GATE };
  return {
    effect: decision.effect,
    lower: decision.lower,
    upper: decision.upper,
    headroom: decision.headroom,
    decisive: decision.decisive,
    required: decision.required,
    regressions: decision.regressions,
  };
}

function netEffect(
  baseline: Map<string, number> | null,
  best: Map<string, number> | null,
  direction: "maximize" | "minimize",
): number {
  if (!baseline || !best || baseline.size === 0) return 0;
  const sign = direction === "maximize" ? 1 : -1;
  let sum = 0;
  for (const [id, score] of baseline) sum += sign * ((best.get(id) ?? score) - score);
  return sum / baseline.size;
}

/** Run `rounds` playbook proposals. The default is one round. */
export async function improvePlaybook(
  options: ImprovePlaybookOptions,
): Promise<ImprovementRoundsSummary> {
  if (typeof options.onRound !== "function") fail("invalid_input", "onRound is required.");
  if (options.onRecord !== undefined && typeof options.onRecord !== "function")
    fail("invalid_input", "onRecord must be a function.");
  const rounds = options.rounds ?? 1;
  integer(rounds, "rounds", 1);
  let tokenBudget: number | undefined;
  let roundTokens: number | undefined;
  if (options.tokenBudget !== undefined) {
    integer(options.tokenBudget, "tokenBudget", 0);
    tokenBudget = options.tokenBudget;
  }
  if (options.roundTokens !== undefined) {
    integer(options.roundTokens, "roundTokens", 0);
    roundTokens = options.roundTokens;
  }
  if (tokenBudget !== undefined && roundTokens === undefined)
    fail("invalid_input", "A token budget requires roundTokens.");
  let maxConsecutive: number | undefined;
  if (options.maxConsecutiveRejections !== undefined) {
    integer(options.maxConsecutiveRejections, "maxConsecutiveRejections", 1);
    maxConsecutive = options.maxConsecutiveRejections;
  }
  const direction = options.direction ?? "maximize";
  enumeration(direction, ["maximize", "minimize"], "direction");
  if (options.gate !== undefined) object(options.gate, "gate");
  const gate = options.gate === undefined ? null : clone(options.gate);
  const includeSummary = options.rejectionSummary ?? false;
  if (typeof includeSummary !== "boolean")
    fail("invalid_input", "rejectionSummary must be boolean.");
  if (options.addsOnly !== undefined && typeof options.addsOnly !== "boolean")
    fail("invalid_input", "addsOnly must be boolean.");
  const mergeOptions = {
    ...(options.maxAdds === undefined ? {} : { maxAdds: options.maxAdds }),
    ...(options.addsOnly ? { addsOnly: true } : {}),
  };
  if (options.taskCredentials !== undefined && typeof options.taskCredentials !== "function")
    fail("invalid_input", "taskCredentials must be a function.");
  let secrets: string[];
  if (options.secrets !== undefined) {
    if (!Array.isArray(options.secrets)) fail("invalid_input", "secrets must be a list.");
    for (const secret of options.secrets)
      if (typeof secret !== "string") fail("invalid_input", "secrets must be strings.");
    secrets = appendSecrets([], options.secrets);
  } else {
    const tasks = options.taskCredentials?.() ?? [];
    if (!Array.isArray(tasks)) fail("invalid_input", "taskCredentials must return a list.");
    secrets = rejectionSecretList(tasks);
  }
  const initialTraces = options.traces ?? "";
  if (typeof initialTraces !== "string") fail("invalid_input", "traces must be a string.");

  let playbook = loadPlaybook(serializePlaybook(options.playbook));
  const baselineDigest = proposalDigest(playbook);
  let ledger = emptyRejectionLedger();
  let shownTraces = redactRecordText(initialTraces, secrets);
  let baselineScores: Map<string, number> | null = null;
  let bestScores: Map<string, number> | null = null;
  let spent = 0;
  let consecutive = 0;
  let stopReason: RoundStopReason = "rounds_complete";
  const records: ImprovementRoundRecord[] = [];
  const acceptedRounds: number[] = [];
  const pushRecord = (record: ImprovementRoundRecord) => {
    records.push(record);
    options.onRecord?.(record);
  };

  const budgetReached = () => {
    if (tokenBudget !== undefined && spent >= tokenBudget) {
      stopReason = "token_budget";
      return true;
    }
    return false;
  };
  for (let round = 1; round <= rounds; round += 1) {
    if (budgetReached()) break;
    if (
      tokenBudget !== undefined &&
      roundTokens !== undefined &&
      spent + roundTokens > tokenBudget
    ) {
      stopReason = "token_budget";
      break;
    }
    const output = await options.onRound({
      round,
      playbook: clone(playbook),
      traces: shownTraces,
      rejections: clone(ledger),
    });
    object(output, "round result");
    if (typeof output.curatorText !== "string")
      fail("invalid_input", "curator text must be a string.");
    if (typeof output.traces !== "string") fail("invalid_input", "round traces must be a string.");
    const charged = chargeForRound(roundTokens, output.tokens);
    spent += charged;
    secrets = appendSecrets(secrets, roundCredentials(output));
    const produced = redactRecordText(output.traces, secrets);
    const prepared = preparePlaybook(playbook, output);
    const merged = applyCuratorText(prepared, output.curatorText, mergeOptions);
    const base = {
      round,
      tokens: charged,
      traces: produced,
    };
    shownTraces = produced;

    if (isNoOp(playbook, merged)) {
      pushRecord({
        ...base,
        proposal: proposalDigest(playbook),
        verdict: "no_op",
        reason: noOpReason(merged),
        scores: [],
        summary: "",
        ...NO_GATE,
      });
      if (budgetReached()) break;
      continue;
    }

    const proposed = merged.playbook;
    const digest = proposalDigest(proposed);
    if (ledgerBlocks(ledger, digest)) {
      const prior = ledger.entries.find((entry) => entry.proposal === digest);
      pushRecord({
        ...base,
        proposal: digest,
        verdict: "rejected",
        reason: "already_rejected",
        scores: [],
        summary: prior?.summary ?? "",
        ...NO_GATE,
      });
      consecutive += 1;
      if (budgetReached()) break;
      if (maxConsecutive !== undefined && consecutive >= maxConsecutive) {
        stopReason = "consecutive_rejections";
        break;
      }
      continue;
    }

    const forced = typeof output.forceReject === "string" ? output.forceReject.trim() : "";
    if (forced) {
      pushRecord({
        ...base,
        proposal: digest,
        verdict: "rejected",
        reason: forced,
        scores: [],
        summary: "",
        ...NO_GATE,
      });
      consecutive += 1;
      if (budgetReached()) break;
      if (maxConsecutive !== undefined && consecutive >= maxConsecutive) {
        stopReason = "consecutive_rejections";
        break;
      }
      continue;
    }

    const proposalScores = readScores(output.scores, "scores");
    if (!baselineScores || !bestScores) {
      const incumbent = readScores(output.incumbentScores, "incumbent scores");
      baselineScores = incumbent;
      bestScores = new Map(incumbent);
    }
    const items = paired(bestScores, proposalScores);
    const decision = decideAcceptance({ items, direction, parameters: gate });
    const scores = items.map((item) => ({ ...item }));
    if (decision.outcome === "rejected" && isRejectionReason(decision.reason)) {
      ledger = rememberRejection(
        ledger,
        rejectionEdit({
          proposal: proposed,
          proposalKey: digest,
          includeSummary,
          secrets,
          reason: decision.reason,
          effect: decision.effect,
          lower: decision.lower,
          upper: decision.upper,
          decisive: decision.decisive,
          required: decision.required,
          regressions: decision.regressions,
          itemCount: decision.itemCount,
          brokenTasks: brokenTaskIds(items, direction),
        }),
      );
    }
    if (decision.accept) {
      playbook = proposed;
      bestScores = new Map(proposalScores);
      acceptedRounds.push(round);
      consecutive = 0;
    } else if (decision.outcome === "rejected") consecutive += 1;
    const saved = ledger.entries.find((entry) => entry.proposal === digest);
    pushRecord({
      ...base,
      proposal: digest,
      verdict: decision.outcome,
      reason: decision.reason,
      scores,
      summary: saved?.summary ?? "",
      ...gateFields(decision),
    });
    if (budgetReached()) break;
    if (decision.headroom === 0) {
      stopReason = "no_headroom";
      break;
    }
    if (maxConsecutive !== undefined && consecutive >= maxConsecutive) {
      stopReason = "consecutive_rejections";
      break;
    }
  }

  const best = proposalDigest(playbook);
  return {
    rounds: records,
    acceptedRounds,
    stopReason,
    baseline: baselineDigest,
    best,
    netEffect: netEffect(baselineScores, bestScores, direction),
    changed: best !== baselineDigest,
    tokens: spent,
    playbook: clone(playbook),
    rejections: clone(ledger),
  };
}
