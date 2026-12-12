/**
 * Fixed AppWorld pilot sizes. Held-out is a seeded sample of test_normal.
 * The challenge list is read only when the source is test_challenge.
 */

export const TRAIN_COUNT = 90;
export const DEV_COUNT = 57;
export const TEST_NORMAL_COUNT = 168;
export const TEST_CHALLENGE_COUNT = 417;

export const OPTIMIZATION_COUNT = 30;
export const VALIDATION_COUNT = 28;
export const AUDIT_COUNT = 29;
export const HELD_OUT_COUNT = 40;

export const DEFAULT_MAX_STEPS = 50;
export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 16;
export const DEFAULT_SEED = 1;
export const DEFAULT_DEMO_TOKEN_BUDGET = 4_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 4_096;
export const MAX_OUTPUT_TOKENS = 16_384;

/**
 * Output tokens billed when a request is dropped before any response arrives.
 * The input side uses the same ceiling as the worst-case reservation. This is
 * an allowance for tokens the server may already have produced, not a measured
 * count, and each request caps it at that request's max output tokens.
 * Override with `--dropped-output-tokens` or `LOOPITER_BENCH_DROPPED_OUTPUT_TOKENS`.
 */
export const DROPPED_ATTEMPT_OUTPUT_TOKENS = 1_024;

/** Playbook text is a candidate field. It is not the 8000-character prompt cap. */
export const PLAYBOOK_BULLETS_MAX = 64_000;
export const ANCHORED_MAX_ADDS = 4;

export const DEFAULT_DEPLOYMENT = "loopiter-gpt-5-6";
export const DEFAULT_BRIDGE_TIMEOUT_MS = 120_000;

export const ARMS = ["baseline", "strong", "icl", "playbook"] as const;
export type ArmName = (typeof ARMS)[number];

/** Reserved for a follow-up. This harness does not run it. */
export const GEPA_ARM = "gepa" as const;

export const ALLOWED_SPLITS = ["train", "dev", "test_normal"] as const;
export type AllowedSplit = (typeof ALLOWED_SPLITS)[number];
export const FORBIDDEN_SPLIT = "test_challenge";
export const TASK_SOURCES = ["official", "test_challenge"] as const;
export type TaskSource = (typeof TASK_SOURCES)[number];
export const CHALLENGE_TASKS_PER_SCENARIO = 3;
export const DEFAULT_CHALLENGE_SCENARIOS = {
  train: 30,
  validation: 20,
  audit: 20,
  heldOut: 20,
} as const;

export const TRUSTED_SOURCE = "verified-export";
export const EXPERIMENT_NAME = "loopiter";

/** AppWorld output directory name for one run and arm. */
export function experimentName(runId: string, arm: string): string {
  const cleaned = `loopiter-${runId}-${arm}`
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (cleaned || EXPERIMENT_NAME).slice(0, 120);
}

/** Same rules as bridge.py sanitize_experiment_name. */
export function sanitizeExperimentName(raw: string): string {
  const cleaned = (raw || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || EXPERIMENT_NAME).slice(0, 120);
}

/** Refuse a run id whose output directory name would change in the bridge. */
export function assertExperimentNamesStable(runId: string, arms: readonly string[]): void {
  for (const arm of arms) {
    const name = experimentName(runId, arm);
    if (sanitizeExperimentName(name) !== name) {
      throw new Error(
        `Run id ${JSON.stringify(runId)} does not keep a stable output directory name for ${arm}.`,
      );
    }
  }
}

export function assertAllowedSplit(name: string, source: TaskSource = "official"): void {
  if (name === FORBIDDEN_SPLIT) {
    if (source === "test_challenge") return;
    throw new Error("The challenge split is not available to this harness.");
  }
  if (!ALLOWED_SPLITS.includes(name as AllowedSplit))
    throw new Error(`Unknown split ${name}.`);
}

export function parseTaskSource(raw: string | undefined): TaskSource {
  const value = raw?.trim() || "official";
  if (value === "official" || value === "test_challenge") return value;
  throw new Error("--source must be official or test_challenge.");
}

export function isArmName(value: string): value is ArmName {
  return (ARMS as readonly string[]).includes(value);
}

/**
 * GEPA is named so a later change can fill it in. Selecting it stops the
 * process before a model call or a task load.
 */
export function assertImplementedArm(name: string): asserts name is ArmName {
  if (name === GEPA_ARM)
    throw new Error(
      "The gepa arm is an extension point and is not implemented. Remove it from --arms.",
    );
  if (!isArmName(name)) throw new Error(`Unknown arm ${name}.`);
}
