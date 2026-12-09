import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { mulberry32, shuffle } from "../kb-qa/stats.js";
import {
  AUDIT_COUNT,
  DEFAULT_CHALLENGE_SCENARIOS,
  DEV_COUNT,
  HELD_OUT_COUNT,
  OPTIMIZATION_COUNT,
  TEST_CHALLENGE_COUNT,
  TEST_NORMAL_COUNT,
  TRAIN_COUNT,
  VALIDATION_COUNT,
  CHALLENGE_TASKS_PER_SCENARIO,
  type AllowedSplit,
} from "./constants.js";

export type LockSplit = "test_normal" | "test_challenge";

export interface ChallengeScenarioSizes {
  train: number;
  validation: number;
  audit: number;
  heldOut: number;
}

export interface HeldOutLock {
  schemaVersion: 1;
  split: LockSplit;
  seed: number;
  count: number;
  ids: string[];
  sha256: string;
}

export interface PilotSplits {
  seed: number;
  optimization: string[];
  validation: string[];
  audit: string[];
  heldOut: string[];
  lock: HeldOutLock;
}

export function scenarioId(taskId: string): string {
  const index = taskId.lastIndexOf("_");
  if (index <= 0) return taskId;
  return taskId.slice(0, index);
}

/** Official-train demo scenarios must not appear in a challenge split. */
export function assertOfficialDemoScenarios(
  officialTrain: readonly string[],
  plan: Pick<PilotSplits, "optimization" | "validation" | "audit" | "heldOut">,
): void {
  const challengeScenarios = new Set<string>();
  for (const id of [...plan.optimization, ...plan.validation, ...plan.audit, ...plan.heldOut]) {
    challengeScenarios.add(scenarioId(id));
  }
  const overlap = new Set<string>();
  for (const id of officialTrain) {
    const scenario = scenarioId(id);
    if (challengeScenarios.has(scenario)) overlap.add(scenario);
  }
  if (overlap.size > 0) {
    throw new Error(
      `Official train scenarios overlap a challenge split: ${[...overlap].sort().join(", ")}. Refusing to start.`,
    );
  }
}

export function seededSample(ids: readonly string[], count: number, seed: number): string[] {
  if (!Number.isInteger(count) || count < 1) throw new Error("Sample count must be a positive integer.");
  if (!Number.isInteger(seed)) throw new Error("Sample seed must be an integer.");
  const sorted = [...ids].sort();
  if (sorted.length < count) throw new Error(`Need ${count} task ids and found ${sorted.length}.`);
  return shuffle(sorted, mulberry32(seed)).slice(0, count).sort();
}

/** Dev gate: first 28 sorted ids are validation, the other 29 are audit. */
export function splitDev(ids: readonly string[]): { validation: string[]; audit: string[] } {
  const sorted = [...ids].sort();
  if (sorted.length !== DEV_COUNT)
    throw new Error(`The dev split must contain ${DEV_COUNT} ids and has ${sorted.length}.`);
  return {
    validation: sorted.slice(0, VALIDATION_COUNT),
    audit: sorted.slice(VALIDATION_COUNT),
  };
}

export function heldOutLock(
  ids: readonly string[],
  seed: number,
  split: LockSplit = "test_normal",
): HeldOutLock {
  if (ids.length < 1) throw new Error("Held-out must contain at least one id.");
  if (split === "test_normal" && ids.length !== HELD_OUT_COUNT)
    throw new Error(`Held-out must contain ${HELD_OUT_COUNT} ids.`);
  const ordered = [...ids];
  const sha256 = createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
  return {
    schemaVersion: 1,
    split,
    seed,
    count: ordered.length,
    ids: ordered,
    sha256,
  };
}

export function challengeScenarioSizes(
  raw: {
    train?: string | undefined;
    validation?: string | undefined;
    audit?: string | undefined;
    heldOut?: string | undefined;
  },
  availableScenarios?: number,
): ChallengeScenarioSizes {
  const sizes: ChallengeScenarioSizes = {
    train: scenarioCount(raw.train, DEFAULT_CHALLENGE_SCENARIOS.train, "--train-scenarios"),
    validation: scenarioCount(raw.validation, DEFAULT_CHALLENGE_SCENARIOS.validation, "--validation-scenarios"),
    audit: scenarioCount(raw.audit, DEFAULT_CHALLENGE_SCENARIOS.audit, "--audit-scenarios"),
    heldOut: scenarioCount(raw.heldOut, DEFAULT_CHALLENGE_SCENARIOS.heldOut, "--held-out-scenarios"),
  };
  const needed = sizes.train + sizes.validation + sizes.audit + sizes.heldOut;
  const available = availableScenarios ?? Math.floor(TEST_CHALLENGE_COUNT / CHALLENGE_TASKS_PER_SCENARIO);
  if (needed > available)
    throw new Error(`Challenge sizes need ${needed} scenarios and ${available} are available.`);
  return sizes;
}

function scenarioCount(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(value.trim())) throw new Error(`${name} must be a positive integer.`);
  return Number(value.trim());
}

/** Whole scenarios from the challenge list. Cuts never share a scenario. */
export function planChallengeSplits(
  ids: readonly string[],
  seed: number,
  sizes: ChallengeScenarioSizes,
): PilotSplits {
  if (!Number.isInteger(seed)) throw new Error("Sample seed must be an integer.");
  for (const [name, count] of Object.entries(sizes)) {
    if (!Number.isInteger(count) || count < 1)
      throw new Error(`Challenge ${name} size must be a positive integer.`);
  }
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const scenario = scenarioId(id);
    const list = groups.get(scenario);
    if (list) list.push(id);
    else groups.set(scenario, [id]);
  }
  for (const list of groups.values()) list.sort();
  const scenarios = shuffle([...groups.keys()].sort(), mulberry32(seed));
  const needed = sizes.train + sizes.validation + sizes.audit + sizes.heldOut;
  if (scenarios.length < needed)
    throw new Error(`Challenge sizes need ${needed} scenarios and ${scenarios.length} are available.`);
  let cursor = 0;
  const take = (count: number) => {
    const chosen = scenarios.slice(cursor, cursor + count);
    cursor += count;
    return chosen.flatMap((scenario) => groups.get(scenario) ?? []);
  };
  const optimization = take(sizes.train);
  const validation = take(sizes.validation);
  const audit = take(sizes.audit);
  const heldOut = take(sizes.heldOut);
  const parts = [
    { name: "optimization", ids: optimization },
    { name: "validation", ids: validation },
    { name: "audit", ids: audit },
    { name: "held-out", ids: heldOut },
  ];
  assertDisjoint(parts);
  assertScenariosDisjoint(parts);
  return {
    seed,
    optimization,
    validation,
    audit,
    heldOut,
    lock: heldOutLock(heldOut, seed, "test_challenge"),
  };
}

function assertScenariosDisjoint(parts: readonly { name: string; ids: readonly string[] }[]): void {
  const seen = new Map<string, string>();
  for (const part of parts) {
    for (const id of part.ids) {
      const scenario = scenarioId(id);
      const prior = seen.get(scenario);
      if (prior && prior !== part.name)
        throw new Error(`Scenario ${scenario} is in both ${prior} and ${part.name}.`);
      seen.set(scenario, part.name);
    }
  }
}

export function assertSplitCounts(splits: Record<AllowedSplit, readonly string[]>): void {
  if (splits.train.length !== TRAIN_COUNT)
    throw new Error(`The train split must contain ${TRAIN_COUNT} ids and has ${splits.train.length}.`);
  if (splits.dev.length !== DEV_COUNT)
    throw new Error(`The dev split must contain ${DEV_COUNT} ids and has ${splits.dev.length}.`);
  if (splits.test_normal.length !== TEST_NORMAL_COUNT)
    throw new Error(
      `The test_normal split must contain ${TEST_NORMAL_COUNT} ids and has ${splits.test_normal.length}.`,
    );
}

export type SplitSelection = number | "all";

export interface OfficialSelection {
  train?: SplitSelection;
  dev?: SplitSelection;
}

/**
 * Official train and dev counts. Omitted fields keep the pilot defaults:
 * 30 train tasks, and the full dev list split into validation and audit.
 * `all` uses every id in that split. Held-out stays a seeded normal-test sample.
 */
export function planOfficialSelection(
  splits: Record<AllowedSplit, readonly string[]>,
  seed: number,
  selection: OfficialSelection,
): PilotSplits {
  assertSplitCounts(splits);
  const trainCount = resolveSelection(selection.train, OPTIMIZATION_COUNT, splits.train.length, "train");
  const devCount = resolveSelection(selection.dev, splits.dev.length, splits.dev.length, "dev");
  const optimization = seededSample(splits.train, trainCount, seed);
  const devIds =
    devCount === splits.dev.length ? [...splits.dev] : seededSample(splits.dev, devCount, seed);
  const dev = splitCountedDev(devIds);
  const heldOut = seededSample(splits.test_normal, HELD_OUT_COUNT, seed);
  assertDisjoint([
    { name: "optimization", ids: optimization },
    { name: "validation", ids: dev.validation },
    { name: "audit", ids: dev.audit },
    { name: "held-out", ids: heldOut },
  ]);
  return {
    seed,
    optimization,
    validation: dev.validation,
    audit: dev.audit,
    heldOut,
    lock: heldOutLock(heldOut, seed),
  };
}

function resolveSelection(
  value: SplitSelection | undefined,
  fallback: number,
  available: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (value === "all") return available;
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`--${name} must be a positive integer or all.`);
  if (value > available) throw new Error(`--${name} asks for ${value} tasks and ${available} are available.`);
  return value;
}

/** First half of the sorted ids is validation. The rest is audit. A 57-id dev list stays 28 and 29. */
export function splitCountedDev(ids: readonly string[]): { validation: string[]; audit: string[] } {
  const sorted = [...ids].sort();
  if (sorted.length < 2) throw new Error("The dev selection needs at least two tasks.");
  const validationCount = Math.floor(sorted.length / 2);
  return {
    validation: sorted.slice(0, validationCount),
    audit: sorted.slice(validationCount),
  };
}

/**
 * Two folds that do not share a scenario. Scenarios are shuffled with `seed`
 * and dealt alternately so the folds stay close in size.
 */
export function splitScenarioFolds(taskIds: readonly string[], seed: number): [string[], string[]] {
  if (!Number.isInteger(seed)) throw new Error("Fold seed must be an integer.");
  const groups = new Map<string, string[]>();
  for (const id of taskIds) {
    const scenario = scenarioId(id);
    const list = groups.get(scenario);
    if (list) list.push(id);
    else groups.set(scenario, [id]);
  }
  for (const list of groups.values()) list.sort();
  const scenarios = shuffle([...groups.keys()].sort(), mulberry32(seed));
  if (scenarios.length < 2) throw new Error("A two-fold split needs at least two scenarios.");
  const folds: [string[], string[]] = [[], []];
  scenarios.forEach((scenario, index) => {
    folds[index % 2]!.push(...(groups.get(scenario) ?? []));
  });
  if (folds[0].length === 0 || folds[1].length === 0)
    throw new Error("A two-fold split left an empty fold.");
  return folds;
}

export function planSplits(
  splits: Record<AllowedSplit, readonly string[]>,
  seed: number,
): PilotSplits {
  assertSplitCounts(splits);
  const optimization = seededSample(splits.train, OPTIMIZATION_COUNT, seed);
  const dev = splitDev(splits.dev);
  const heldOut = seededSample(splits.test_normal, HELD_OUT_COUNT, seed);
  assertDisjoint([
    { name: "optimization", ids: optimization },
    { name: "validation", ids: dev.validation },
    { name: "audit", ids: dev.audit },
    { name: "held-out", ids: heldOut },
  ]);
  return {
    seed,
    optimization,
    validation: dev.validation,
    audit: dev.audit,
    heldOut,
    lock: heldOutLock(heldOut, seed),
  };
}

export interface RoundTrainAssignment {
  /** Scenario ids for this round, in seeded order. */
  scenarios: string[];
  /** Every task in those scenarios. Validation, audit, and held-out are not included. */
  taskIds: string[];
  /** Scenarios that an earlier round already used. Empty when this round is entirely fresh. */
  reused: string[];
}

/**
 * Draw each round's train scenarios from the seeded optimization list.
 * The list is already disjoint from validation, audit, and held-out.
 * Scenarios stay in first-seen order. A later round takes scenarios that
 * earlier rounds did not use. When too few unused scenarios remain, the
 * round continues from the start of that same order. A scenario is not
 * repeated inside one round. A count larger than the pool is an error.
 */
export function assignRoundTrain(
  optimizationIds: readonly string[],
  counts: readonly number[],
): RoundTrainAssignment[] {
  const groups = new Map<string, string[]>();
  for (const id of optimizationIds) {
    const scenario = scenarioId(id);
    const list = groups.get(scenario);
    if (list) list.push(id);
    else groups.set(scenario, [id]);
  }
  const order = [...groups.keys()];
  if (order.length === 0) throw new Error("The train pool has no scenarios.");
  const used = new Set<string>();
  let cursor = 0;
  return counts.map((count, index) => {
    const round = index + 1;
    if (!Number.isInteger(count) || count < 1)
      throw new Error(`Round ${round} train count must be a positive integer.`);
    if (count > order.length)
      throw new Error(
        `Round ${round} asks for ${count} train scenarios and the seeded pool has ${order.length}.`,
      );
    const chosen: string[] = [];
    const reused: string[] = [];
    let scanned = 0;
    const scanLimit = order.length * (count + 1);
    while (chosen.length < count) {
      if (scanned > scanLimit) throw new Error(`Round ${round} could not sample train scenarios.`);
      const scenario = order[cursor % order.length];
      if (scenario === undefined) throw new Error(`Round ${round} could not sample train scenarios.`);
      cursor += 1;
      scanned += 1;
      if (chosen.includes(scenario)) continue;
      const freshLeft = order.some((item) => !used.has(item) && !chosen.includes(item));
      if (used.has(scenario) && freshLeft) continue;
      chosen.push(scenario);
      if (used.has(scenario)) reused.push(scenario);
      used.add(scenario);
    }
    return {
      scenarios: chosen,
      taskIds: chosen.flatMap((scenario) => groups.get(scenario) ?? []),
      reused,
    };
  });
}

export function assertDisjoint(parts: readonly { name: string; ids: readonly string[] }[]): void {
  const seen = new Map<string, string>();
  for (const part of parts) {
    for (const id of part.ids) {
      const prior = seen.get(id);
      if (prior) throw new Error(`Task ${id} is in both ${prior} and ${part.name}.`);
      seen.set(id, part.name);
    }
  }
}

export function locksMatch(left: HeldOutLock, right: HeldOutLock): boolean {
  return (
    left.schemaVersion === right.schemaVersion &&
    left.split === right.split &&
    left.seed === right.seed &&
    left.count === right.count &&
    left.sha256 === right.sha256 &&
    left.ids.length === right.ids.length &&
    left.ids.every((id, index) => id === right.ids[index])
  );
}

/** Write the held-out lock, or refuse when the file on disk is a different list. */
export async function ensureHeldOutLock(path: string, lock: HeldOutLock): Promise<void> {
  let existing: string | undefined;
  try {
    existing = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing !== undefined) {
    let parsed: HeldOutLock;
    try {
      parsed = JSON.parse(existing) as HeldOutLock;
    } catch {
      throw new Error("Held-out lock is unreadable. Refusing to start.");
    }
    if (!locksMatch(parsed, lock))
      throw new Error("Held-out lock does not match this seed, source, and id list. Refusing to start.");
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}
