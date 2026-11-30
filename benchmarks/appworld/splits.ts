import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { mulberry32, shuffle } from "../kb-qa/stats.js";
import {
  AUDIT_COUNT,
  DEV_COUNT,
  HELD_OUT_COUNT,
  OPTIMIZATION_COUNT,
  TEST_NORMAL_COUNT,
  TRAIN_COUNT,
  VALIDATION_COUNT,
  type AllowedSplit,
} from "./constants.js";

export interface HeldOutLock {
  schemaVersion: 1;
  split: "test_normal";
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

export function heldOutLock(ids: readonly string[], seed: number): HeldOutLock {
  if (ids.length !== HELD_OUT_COUNT)
    throw new Error(`Held-out must contain ${HELD_OUT_COUNT} ids.`);
  const ordered = [...ids];
  const sha256 = createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
  return {
    schemaVersion: 1,
    split: "test_normal",
    seed,
    count: ordered.length,
    ids: ordered,
    sha256,
  };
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
      throw new Error("Held-out lock does not match this seed and id list. Refusing to start.");
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}
