import { formatUsd } from "../kb-qa/money.js";
import { liveCostMicroUsd, projectedInputTokens, type LivePrices } from "../kb-qa/live.js";
import { formatScopedNotes, loadPlaybook } from "../../src/playbook.js";
import {
  AUDIT_COUNT,
  ANCHORED_MAX_ADDS,
  HELD_OUT_COUNT,
  OPTIMIZATION_COUNT,
  VALIDATION_COUNT,
  type ArmName,
} from "./constants.js";
import { DEFAULT_REFLECTOR_PROMPT_CHARS } from "./reflector.js";

export interface EstimatePlan {
  seedCount: number;
  arms: readonly ArmName[];
  heldOut: number;
  optimization: number;
  validation: number;
  audit: number;
  /** Playbook rounds. 1 keeps the single-cycle episode counts. */
  rounds: number;
  /** Train tasks charged to each playbook round. One entry when rounds is 1. */
  roundTrainTasks: number[];
  episodes: {
    baselineHeldOut: number;
    strongHeldOut: number;
    iclHeldOut: number;
    generator: number;
    validationBaseline: number;
    validationPlaybook: number;
    auditBaseline: number;
    auditPlaybook: number;
    playbookHeldOut: number;
    baselineOptimization: number;
    strongValidation: number;
    strongAudit: number;
  };
  reflectorCalls: number;
  curatorCalls: number;
  episodeCount: number;
}

export interface CostProfile {
  name: "low" | "likely" | "high";
  steps: number;
  initialInputTokens: number;
  growthTokens: number;
  outputTokens: number;
  cacheRate: number;
}

export function estimatePlan(input: {
  seedCount: number;
  arms: readonly ArmName[];
  counts?: { heldOut: number; optimization: number; validation: number; audit: number };
  /** When strong, the playbook starts from the strong arm and the gate uses that arm. */
  playbookSeed?: "strong" | null;
  /** Playbook rounds. Omitted and 1 keep the single-cycle plan. */
  rounds?: number;
  /**
   * Train tasks for each round. Required length is `rounds` when rounds is greater than 1.
   * Omitted repeats the optimization count once per round.
   */
  roundTrainTasks?: readonly number[];
}): EstimatePlan {
  const seeds = input.seedCount;
  const heldOut = input.counts?.heldOut ?? HELD_OUT_COUNT;
  const optimization = input.counts?.optimization ?? OPTIMIZATION_COUNT;
  const validation = input.counts?.validation ?? VALIDATION_COUNT;
  const audit = input.counts?.audit ?? AUDIT_COUNT;
  const rounds = input.rounds ?? 1;
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("rounds must be a positive integer.");
  const has = (arm: ArmName) => input.arms.includes(arm);
  const seeded = input.playbookSeed === "strong" && has("playbook");
  const roundTrainTasks =
    rounds === 1
      ? [optimization]
      : input.roundTrainTasks
        ? [...input.roundTrainTasks]
        : Array.from({ length: rounds }, () => optimization);
  if (roundTrainTasks.length !== rounds)
    throw new Error("Round train counts must list one count per round.");
  if (roundTrainTasks.some((count) => !Number.isInteger(count) || count < 1))
    throw new Error("Each round train count must be a positive integer.");
  const trainTasks = roundTrainTasks.reduce((sum, count) => sum + count, 0);
  const multi = rounds > 1;
  const episodes = multi
    ? {
        baselineHeldOut: has("baseline") ? heldOut * seeds : 0,
        strongHeldOut: has("strong") ? heldOut * seeds : 0,
        iclHeldOut: has("icl") ? heldOut * seeds : 0,
        generator: has("playbook") ? trainTasks * seeds : 0,
        validationBaseline: has("playbook") && !seeded ? validation * seeds : 0,
        validationPlaybook: has("playbook") ? validation * rounds * seeds : 0,
        auditBaseline: has("playbook") && !seeded ? audit * seeds : 0,
        auditPlaybook: has("playbook") ? audit * seeds : 0,
        playbookHeldOut: has("playbook") ? heldOut * seeds : 0,
        baselineOptimization: 0,
        strongValidation: seeded ? validation * seeds : 0,
        strongAudit: seeded ? audit * seeds : 0,
      }
    : {
        baselineHeldOut: has("baseline") ? heldOut * seeds : 0,
        strongHeldOut: has("strong") ? heldOut * seeds : 0,
        iclHeldOut: has("icl") ? heldOut * seeds : 0,
        generator: has("playbook") && !seeded ? optimization * seeds : 0,
        validationBaseline: has("playbook") && !seeded ? validation * seeds : 0,
        validationPlaybook: has("playbook") ? validation * seeds : 0,
        auditBaseline: has("playbook") && !seeded ? audit * seeds : 0,
        auditPlaybook: has("playbook") ? audit * seeds : 0,
        playbookHeldOut: has("playbook") ? heldOut * seeds : 0,
        baselineOptimization: seeded && has("baseline") ? optimization * seeds : 0,
        strongValidation: seeded && has("strong") ? validation * seeds : 0,
        strongAudit: seeded && has("strong") ? audit * seeds : 0,
      };
  const episodeCount = Object.values(episodes).reduce((sum, value) => sum + value, 0);
  return {
    seedCount: seeds,
    arms: input.arms,
    heldOut,
    optimization,
    validation,
    audit,
    rounds,
    roundTrainTasks,
    episodes,
    reflectorCalls: has("playbook") ? rounds * seeds : 0,
    curatorCalls: has("playbook") ? rounds * seeds : 0,
    episodeCount,
  };
}

export function costProfiles(maxSteps: number): CostProfile[] {
  const cap = Math.max(1, maxSteps);
  return [
    {
      name: "low",
      steps: Math.min(8, cap),
      initialInputTokens: 2_500,
      growthTokens: 400,
      outputTokens: 400,
      cacheRate: 0.8,
    },
    {
      name: "likely",
      steps: Math.min(20, cap),
      initialInputTokens: 3_500,
      growthTokens: 700,
      outputTokens: 800,
      cacheRate: 0.5,
    },
    {
      name: "high",
      steps: cap,
      initialInputTokens: 6_000,
      growthTokens: 1_200,
      outputTokens: 1_600,
      cacheRate: 0,
    },
  ];
}

export function profileMicro(profile: CostProfile, prices: LivePrices, calls: number): number {
  let perEpisode = 0;
  for (let step = 0; step < profile.steps; step += 1) {
    const input = profile.initialInputTokens + step * profile.growthTokens;
    const cached = step === 0 ? 0 : Math.min(input, Math.floor(input * profile.cacheRate));
    perEpisode += liveCostMicroUsd(
      { input, output: profile.outputTokens, cached },
      prices,
    );
  }
  return perEpisode * calls;
}

export function renderEstimate(input: {
  plan: EstimatePlan;
  prices: LivePrices;
  playbookPrices?: LivePrices;
  maxSteps: number;
  deployment: string;
  source?: string;
}): string {
  const profiles = costProfiles(input.maxSteps);
  const lines = [
    "AppWorld live estimate",
    `Source: ${input.source ?? "official"}`,
    `Arms: ${input.plan.arms.join(", ")}`,
    `Seeds: ${input.plan.seedCount}`,
    `Held-out tasks: ${input.plan.heldOut}`,
    `Train optimization tasks: ${input.plan.optimization}`,
    ...(input.plan.rounds > 1
      ? [
          `Playbook rounds: ${input.plan.rounds}`,
          `Train tasks by round: ${input.plan.roundTrainTasks.join(", ")}`,
        ]
      : []),
    `Dev validation tasks: ${input.plan.validation}`,
    `Dev audit tasks: ${input.plan.audit}`,
    `Deployment: ${input.deployment}`,
    `Prices USD per 1M tokens: input ${input.prices.inputUsdPerMillion}, cached input ${input.prices.cachedInputUsdPerMillion}, output ${input.prices.outputUsdPerMillion}`,
    `Episodes: ${input.plan.episodeCount}`,
    `  held-out baseline ${input.plan.episodes.baselineHeldOut}`,
    `  held-out strong ${input.plan.episodes.strongHeldOut}`,
    `  held-out icl ${input.plan.episodes.iclHeldOut}`,
    `  playbook generator ${input.plan.episodes.generator}`,
    `  validation baseline ${input.plan.episodes.validationBaseline}`,
    `  validation playbook ${input.plan.episodes.validationPlaybook}`,
    `  audit baseline ${input.plan.episodes.auditBaseline}`,
    `  audit playbook ${input.plan.episodes.auditPlaybook}`,
    `  held-out playbook ${input.plan.episodes.playbookHeldOut}`,
    ...(input.plan.episodes.baselineOptimization > 0
      ? [`  baseline optimization ${input.plan.episodes.baselineOptimization}`]
      : []),
    ...(input.plan.episodes.strongValidation > 0
      ? [`  validation strong ${input.plan.episodes.strongValidation}`]
      : []),
    ...(input.plan.episodes.strongAudit > 0 ? [`  audit strong ${input.plan.episodes.strongAudit}`] : []),
    `Reflector calls: ${input.plan.reflectorCalls}`,
    `Curator calls: ${input.plan.curatorCalls}`,
    "Assumed steps are low / likely / high. Cache rate applies after the first step. Output tokens include reasoning tokens. The held-out playbook is counted even when the gate keeps the baseline.",
  ];
  for (const profile of profiles) {
    const episodes = profileMicro(profile, input.prices, input.plan.episodeCount);
    const reflectorInput = Math.ceil(DEFAULT_REFLECTOR_PROMPT_CHARS / 4);
    const extras =
      input.plan.reflectorCalls *
        liveCostMicroUsd(
          {
            input: reflectorInput,
            output: profile.outputTokens,
            cached: Math.min(reflectorInput, Math.floor(reflectorInput * profile.cacheRate)),
          },
          input.playbookPrices ?? input.prices,
        ) +
      input.plan.curatorCalls *
        liveCostMicroUsd(
          {
            input: 8_000,
            output: profile.outputTokens,
            cached: Math.min(8_000, Math.floor(8_000 * profile.cacheRate)),
          },
          input.playbookPrices ?? input.prices,
        );
    lines.push(
      `${profile.name}: ${profile.steps} steps, ${formatUsd(episodes + extras)} USD`,
    );
  }
  lines.push("No provider calls were made.");
  return `${lines.join("\n")}\n`;
}

export function crossFitEpisodes(tasks: number, repeats: {
  baseline: number;
  full: number;
  user: number;
  retrieved: number;
  placebo: number;
  jit?: number;
  "jit-placebo"?: number;
  admission?: number;
  maxAdds?: number;
}) {
  const candidates = Math.min(repeats.maxAdds ?? ANCHORED_MAX_ADDS, ANCHORED_MAX_ADDS);
  return {
    baseline: tasks * repeats.baseline,
    full: tasks * repeats.full,
    user: tasks * repeats.user,
    retrieved: tasks * repeats.retrieved,
    placebo: tasks * repeats.placebo,
    ...(repeats.jit ? { jit: tasks * repeats.jit } : {}),
    ...(repeats["jit-placebo"] ? { "jit-placebo": tasks * repeats["jit-placebo"] } : {}),
    // Each task belongs to one training fold. Recorded references need no replay.
    ...(repeats.admission ? { admission: tasks * repeats.admission * candidates } : {}),
  };
}

export function jitEstimate(episodes: ReturnType<typeof crossFitEpisodes>, maxSteps: number, maxAdds = ANCHORED_MAX_ADDS) {
  const jit = episodes.jit ?? 0;
  const placebo = episodes["jit-placebo"] ?? 0;
  const admission = episodes.admission ?? 0;
  const total = jit + placebo + admission;
  if (!total) return [];
  // SDK text limit at four UTF-8 bytes per code point, with a separate header per bullet.
  // A note can enter the history once and remain in all subsequent model inputs.
  const oneNote = projectedInputTokens(formatScopedNotes(loadPlaybook(["𝟢".repeat(4_000)]).bullets));
  const noteTokens = oneNote * ((jit + placebo) * Math.min(maxAdds, ANCHORED_MAX_ADDS) + admission);
  return [
    `JIT episodes: ${jit}`,
    `JIT placebo episodes: ${placebo}`,
    ...(admission ? [`Admission replay episodes (maximum): ${admission}`] : []),
    "JIT and replay token estimates assume the maximum applicable notes and replays.",
    ...costProfiles(maxSteps).map(({ name, steps, initialInputTokens, growthTokens, outputTokens }) => {
      const ordinary = steps * initialInputTokens + growthTokens * steps * (steps - 1) / 2;
      const input = total * ordinary + noteTokens * (steps - 1);
      return `${name}: ${input} input tokens, ${total * steps * outputTokens} output tokens`;
    }),
  ];
}
