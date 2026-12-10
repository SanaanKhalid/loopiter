import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { LivePrices } from "../kb-qa/live.js";
import { DROPPED_ATTEMPT_OUTPUT_TOKENS, type TaskSource } from "./constants.js";
import { loadPlaybook, type PlaybookBullet } from "../../src/playbook.js";
import { hashPlaybookBullets, type PlaybookGate } from "./playbook.js";

export interface RunFingerprint {
  arms: readonly string[];
  seed: number;
  lockSha256: string;
  maxSteps: number;
  demoTokenBudget: number;
  deployment: string;
  prices: LivePrices;
  playbookPrices?: LivePrices;
  hardCapUsd: string;
  warnUsd: string;
  maxOutputTokens: number;
  droppedOutputTokens?: number;
  reasoning: string;
  promptSha256: string;
  sandbox: boolean;
  source: TaskSource;
  playbookSeed?: string;
  playbookSeedHash?: string;
  /** Present only when the run improves the playbook for more than one round. */
  rounds?: number;
  roundTrainScenarios?: readonly number[];
}

export interface SavedGate {
  complete: boolean;
  state: string;
  reason: string;
  bullets: PlaybookBullet[];
  candidateHash: string;
  servedBaseline: boolean;
  incumbent?: "baseline" | "strong";
  reuseHeldOutFrom?: "baseline" | "strong" | null;
  runId: string;
  evidence: { candidate: string; decision: string } | null;
}

export function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function fingerprintOf(input: RunFingerprint): string {
  return sha256Text(
    JSON.stringify({
      arms: [...input.arms],
      seed: input.seed,
      lockSha256: input.lockSha256,
      maxSteps: input.maxSteps,
      demoTokenBudget: input.demoTokenBudget,
      deployment: input.deployment,
      prices: input.prices,
      playbookPrices: input.playbookPrices,
      hardCapUsd: input.hardCapUsd,
      warnUsd: input.warnUsd,
      maxOutputTokens: input.maxOutputTokens,
      ...(input.droppedOutputTokens !== undefined &&
      input.droppedOutputTokens !== DROPPED_ATTEMPT_OUTPUT_TOKENS
        ? { droppedOutputTokens: input.droppedOutputTokens }
        : {}),
      reasoning: input.reasoning,
      promptSha256: input.promptSha256,
      sandbox: input.sandbox,
      ...(input.source === "test_challenge" ? { source: input.source } : {}),
      ...(input.playbookSeed
        ? { playbookSeed: input.playbookSeed, playbookSeedHash: input.playbookSeedHash ?? "" }
        : {}),
      ...(input.rounds !== undefined && input.rounds > 1
        ? { rounds: input.rounds, roundTrainScenarios: [...(input.roundTrainScenarios ?? [])] }
        : {}),
    }),
  );
}

export async function ensureRunConfig(path: string, fingerprint: string): Promise<void> {
  let existing: string | undefined;
  try {
    existing = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing !== undefined) {
    let parsed: { fingerprint?: string };
    try {
      parsed = JSON.parse(existing) as { fingerprint?: string };
    } catch {
      throw new Error("Run configuration is unreadable. Refusing to resume.");
    }
    if (parsed.fingerprint !== fingerprint)
      throw new Error("Run configuration does not match this invocation. Refusing to resume.");
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ fingerprint })}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export async function readSavedGate(path: string): Promise<SavedGate | null> {
  try {
    const text = await readFile(path, "utf8");
    const parsed = JSON.parse(text) as SavedGate;
    if (!parsed || parsed.complete !== true || !Array.isArray(parsed.bullets)) return null;
    try {
      return { ...parsed, bullets: loadPlaybook(parsed.bullets).bullets };
    } catch {
      return null;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}

export async function writeSavedGate(path: string, gate: SavedGate): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(gate)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export function savedGateFrom(
  gate: PlaybookGate,
  runId: string,
  evidence: { candidate: string; decision: string } | null,
): SavedGate {
  const bullets = gate.servedBaseline ? [] : gate.bullets;
  return {
    complete: true,
    state: gate.state,
    reason: gate.reason,
    bullets,
    candidateHash: hashPlaybookBullets(bullets),
    servedBaseline: gate.servedBaseline,
    incumbent: gate.evidence.decision.incumbent,
    reuseHeldOutFrom: gate.reuseHeldOutFrom,
    runId,
    evidence,
  };
}
