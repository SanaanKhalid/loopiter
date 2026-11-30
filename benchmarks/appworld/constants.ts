/**
 * Fixed AppWorld pilot sizes. Held-out is a seeded sample of test_normal.
 * The challenge split is never read.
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
export const DEFAULT_SEED = 1;
export const DEFAULT_DEMO_TOKEN_BUDGET = 4_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 4_096;
export const MAX_OUTPUT_TOKENS = 16_384;

/** Playbook text is a candidate field. It is not the 8000-character prompt cap. */
export const PLAYBOOK_BULLETS_MAX = 64_000;

export const DEFAULT_DEPLOYMENT = "loopiter-gpt-5-6";
export const DEFAULT_BRIDGE_TIMEOUT_MS = 120_000;

export const ARMS = ["baseline", "strong", "icl", "playbook"] as const;
export type ArmName = (typeof ARMS)[number];

/** Reserved for a follow-up. This harness does not run it. */
export const GEPA_ARM = "gepa" as const;

export const ALLOWED_SPLITS = ["train", "dev", "test_normal"] as const;
export type AllowedSplit = (typeof ALLOWED_SPLITS)[number];
export const FORBIDDEN_SPLIT = "test_challenge";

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

export function assertAllowedSplit(name: string): asserts name is AllowedSplit {
  if (name === FORBIDDEN_SPLIT)
    throw new Error("The challenge split is not available to this harness.");
  if (!ALLOWED_SPLITS.includes(name as AllowedSplit))
    throw new Error(`Unknown split ${name}.`);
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
