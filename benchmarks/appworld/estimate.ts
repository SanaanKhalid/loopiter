import { formatUsd } from "../kb-qa/money.js";
import { liveCostMicroUsd, type LivePrices } from "../kb-qa/live.js";
import {
  AUDIT_COUNT,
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
}): EstimatePlan {
  const seeds = input.seedCount;
  const heldOut = input.counts?.heldOut ?? HELD_OUT_COUNT;
  const optimization = input.counts?.optimization ?? OPTIMIZATION_COUNT;
  const validation = input.counts?.validation ?? VALIDATION_COUNT;
  const audit = input.counts?.audit ?? AUDIT_COUNT;
  const has = (arm: ArmName) => input.arms.includes(arm);
  const seeded = input.playbookSeed === "strong" && has("playbook");
  const episodes = {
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
    episodes,
    reflectorCalls: has("playbook") ? seeds : 0,
    curatorCalls: has("playbook") ? seeds : 0,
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
          input.prices,
        ) +
      input.plan.curatorCalls *
        liveCostMicroUsd(
          {
            input: 8_000,
            output: profile.outputTokens,
            cached: Math.min(8_000, Math.floor(8_000 * profile.cacheRate)),
          },
          input.prices,
        );
    lines.push(
      `${profile.name}: ${profile.steps} steps, ${formatUsd(episodes + extras)} USD`,
    );
  }
  lines.push("No provider calls were made.");
  return `${lines.join("\n")}\n`;
}
