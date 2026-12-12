import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../public/paths.js";
import { LiveGateError, LiveLedger, liveCostMicroUsd, redactSecrets, type LivePrices } from "../kb-qa/live.js";
import { formatUsd } from "../kb-qa/money.js";
import { mulberry32, shuffle } from "../kb-qa/stats.js";
import {
  ARMS,
  DEFAULT_BRIDGE_TIMEOUT_MS,
  DEFAULT_CONCURRENCY,
  DEFAULT_DEMO_TOKEN_BUDGET,
  DEFAULT_DEPLOYMENT,
  DEFAULT_MAX_STEPS,
  CHALLENGE_TASKS_PER_SCENARIO,
  DEFAULT_CHALLENGE_SCENARIOS,
  DEFAULT_SEED,
  DEV_COUNT,
  DROPPED_ATTEMPT_OUTPUT_TOKENS,
  TRAIN_COUNT,
  assertExperimentNamesStable,
  experimentName,
  assertImplementedArm,
  parseTaskSource,
  type AllowedSplit,
  type ArmName,
  type TaskSource,
} from "./constants.js";
import { runCrossFit, validateJit } from "./cross-fit.js";
import { PythonEnv, type EnvClient } from "./env.js";
import { crossFitEpisodes, estimatePlan, jitEstimate, renderEstimate } from "./estimate.js";
import {
  appendSystem,
  demoBlock,
  packDemos,
  placePlaybook,
  plainMessages,
  type ChatMessage,
  type DemoExample,
  type PlaybookPlacement,
  type TaskView,
} from "./messages.js";
import {
  AuthStop,
  AzureChatModel,
  BudgetedModel,
  CapStop,
  errorText,
  outputTokenCap,
  paceFromEnv,
  pricesFromEnv,
  playbookPricesFromEnv,
  reasoningEffortOf,
  resetHarnessSecretOptOutWarning,
  resolveHarnessSecrets,
  secretValues,
  usdToMicro,
  type ChatModel,
} from "./model.js";
import { emptyRejectionLedger } from "../../src/acceptance-gate.js";
import { bulletTexts } from "../../src/playbook.js";
import {
  bulletsFromRules,
  hashPlaybookBullets,
  runPlaybookGate,
  runPlaybookRounds,
  type PlaybookGate,
} from "./playbook.js";
import {
  appendEpisode,
  armReport,
  closeWarningSummary,
  heldOutComparisons,
  episodeKey,
  queueEpisode,
  readEpisodes,
  readPlaybookEvidence,
  writePlaybookEvidence,
  writeReport,
  type AppWorldReport,
} from "./report.js";
import { runEpisode, type EpisodeResult, type EpisodeSplit } from "./react.js";
import { STRONG_PROMPT } from "./strong-prompt.js";
import {
  ensureRunConfig,
  fingerprintOf,
  readSavedGate,
  savedGateFrom,
  sha256Text,
  writeSavedGate,
} from "./resume.js";
import { resolvePythonRoots, resolveSandbox, sandboxProfile } from "./sandbox.js";
import {
  assertOfficialDemoScenarios,
  assignRoundTrain,
  challengeScenarioSizes,
  ensureHeldOutLock,
  planChallengeSplits,
  planOfficialSelection,
  planSplits,
  seededSample,
  type ChallengeScenarioSizes,
  type OfficialSelection,
  type PilotSplits,
} from "./splits.js";

const AZURE_API_VERSION = "v1";

export interface RunOptions {
  env: EnvClient;
  model: ChatModel;
  seed: number;
  arms: readonly ArmName[];
  maxSteps: number;
  concurrency: number;
  demoTokenBudget: number;
  reportDir: string;
  reactPromptText?: string;
  reactPromptPath?: string;
  perCallTokens?: number;
  stepTimeoutMs?: number;
  onProgress?: (line: string) => void;
  prices: LivePrices;
  signal?: AbortSignal;
  resume?: boolean;
  runId?: string;
  deployment?: string;
  hardCapUsd?: string;
  warnUsd?: string;
  maxOutputTokens?: number;
  droppedOutputTokens?: number;
  reasoning?: string;
  sandbox?: boolean;
  source?: TaskSource;
  challengeSizes?: ChallengeScenarioSizes;
  /** When strong, the playbook starts from that arm's rules and the gate uses it. */
  playbookSeed?: "strong" | null;
  /**
   * Playbook improvement rounds. Omitted and 1 keep the single controller cycle.
   * Greater than 1 drives improvePlaybook and cannot be resumed.
   */
  rounds?: number;
  /** Train scenario counts, one per round. Required when rounds is greater than 1. */
  roundTrainScenarios?: readonly number[];
  /**
   * Provider secrets. Train traces and requirement checks are redacted with this list.
   * Omitted means the harness secret list. An explicit list replaces that default.
   */
  secrets?: readonly string[];
  /** Stable hash of the invocation. A resume with a different hash is refused. */
  configFingerprint?: string;
  /** Reflector and curator model. Omitted uses the agent model. */
  playbookModel?: ChatModel;
  playbookPlacement?: PlaybookPlacement;
  stepRatio?: number;
  maxAdds?: number;
  officialSelection?: OfficialSelection;
}

export interface RunResult {
  report: AppWorldReport;
  stopped: boolean;
}

/** Cap identity for one report directory. Spellings of the same folder share a key. */
export async function bindRunCap(
  ledger: LiveLedger,
  reportDir: string,
  identity: string,
  resume: boolean,
): Promise<void> {
  mkdirSync(reportDir, { recursive: true });
  const resolved = realpathSync(reportDir);
  const key = sha256Text(`${resolved}\n${identity}`);
  const hadHistory =
    existsSync(join(resolved, "run-config.json")) || existsSync(join(resolved, "episodes.jsonl"));
  if (resume && hadHistory && !ledger.hasRun(key))
    throw new LiveGateError("Recorded spend for this run is missing. Refusing to start.");
  await ledger.limitCapsToThisRun(key, resume);
}

export async function runArms(options: RunOptions): Promise<RunResult> {
  // Warn here when the caller opted out. Children see the same explicit list.
  // An omitted list is left unset so each episode reads the harness default.
  resetHarnessSecretOptOutWarning();
  if (options.secrets !== undefined) resolveHarnessSecrets(options.secrets);
  if (!options.arms.includes("baseline"))
    throw new Error("The baseline arm is required.");
  assertRoundRequest(options.rounds, options.roundTrainScenarios, options.resume === true, options.arms);
  const runId = options.runId ?? randomBytes(8).toString("hex");
  assertExperimentNamesStable(runId, options.arms);
  const source = options.source ?? "official";
  const loaded = await loadPlan(options.env, source, options.seed, options.challengeSizes, options.officialSelection);
  const plan = loaded.plan;
  const officialTrain = loaded.officialTrain;
  // Reject a schedule the train pool cannot hold before any arm is scored.
  if ((options.rounds ?? 1) > 1)
    assignRoundTrain(plan.optimization, options.roundTrainScenarios ?? []);
  const lockPath = join(options.reportDir, "held-out.lock.json");
  await ensureHeldOutLock(lockPath, plan.lock);
  const jsonlPath = join(options.reportDir, "episodes.jsonl");
  const reportPath = join(options.reportDir, "report.json");
  const prior = await readEpisodes(jsonlPath);
  if (prior.length > 0 && !options.resume)
    throw new Error("Episode log already has rows. Pass --resume to continue.");
  const playbookPrices = options.playbookModel instanceof BudgetedModel && options.playbookModel.rateCard.id === "playbook"
    ? options.playbookModel.rateCard.prices : undefined;
  const fingerprint =
    options.configFingerprint ??
    fingerprintOf({
      arms: options.arms,
      seed: options.seed,
      lockSha256: plan.lock.sha256,
      maxSteps: options.maxSteps,
      demoTokenBudget: options.demoTokenBudget,
      deployment: options.deployment ?? "",
      prices: options.prices,
      ...(playbookPrices ? { playbookPrices } : {}),
      hardCapUsd: options.hardCapUsd ?? "",
      warnUsd: options.warnUsd ?? "",
      maxOutputTokens: options.maxOutputTokens ?? 0,
      ...(options.droppedOutputTokens !== undefined ? { droppedOutputTokens: options.droppedOutputTokens } : {}),
      reasoning: options.reasoning ?? "",
      promptSha256: sha256Text(options.reactPromptText ?? options.reactPromptPath ?? ""),
      sandbox: options.sandbox ?? false,
      source,
      ...(options.playbookSeed
        ? {
            playbookSeed: options.playbookSeed,
            playbookSeedHash: sha256Text(JSON.stringify(bulletsFromRules(STRONG_PROMPT))),
          }
        : {}),
      ...((options.rounds ?? 1) > 1
        ? { rounds: options.rounds, roundTrainScenarios: options.roundTrainScenarios ?? [] }
        : {}),
    });
  if (options.model instanceof BudgetedModel)
    await bindRunCap(options.model.ledger, options.reportDir, fingerprint, options.resume === true);
  await ensureRunConfig(join(options.reportDir, "run-config.json"), fingerprint);
  const savedGate = options.resume ? await readSavedGate(join(options.reportDir, "playbook-gate.json")) : null;
  const done = new Map<string, EpisodeResult>();
  const resumedTraces: EpisodeResult[] = [];
  const seededResume = options.resume === true && options.playbookSeed === "strong";
  // Rows already in episodes.jsonl are not rewritten and are not retro-redacted.
  for (const row of prior) {
    if (row.incomplete) continue;
    const preScored =
      seededResume &&
      ((row.arm === "baseline" && row.split === "train") ||
        (row.arm === "strong" && (row.split === "validation" || row.split === "audit")));
    const gateSplit = row.split === "train" || row.split === "validation" || row.split === "audit";
    if (gateSplit && !preScored) continue;
    if (row.arm === "playbook" && row.candidateHash !== (savedGate?.candidateHash ?? row.candidateHash))
      continue;
    if (row.arm === "playbook" && !savedGate?.complete) continue;
    done.set(episodeKey(row), row);
    if (preScored) resumedTraces.push(row);
  }
  const heldOut = new Map<ArmName, EpisodeResult[]>();
  const finishedArms = new Set<ArmName>();
  let playbook: PlaybookGate | null = null;
  let evidenceFiles: { candidate: string; decision: string } | null = savedGate?.evidence ?? null;
  let stopped = false;
  let stopReason = "";
  const spend = emptySpend();

  const publish = async (complete: boolean) => {
    const baseline = heldOut.get("baseline") ?? [];
    const byCardMicroUsd = options.model instanceof BudgetedModel ? options.model.ledger.runByCardMicroUsd : undefined;
    const report: AppWorldReport = {
      schemaVersion: 1,
      complete,
      runId,
      seed: options.seed,
      stopped: stopped ? { reason: stopReason } : null,
      arms: options.arms
        .filter((arm) => arm !== "playbook" || heldOut.has("playbook") || playbook)
        .filter((arm) => heldOut.has(arm) || arm === "playbook")
        .map((arm) =>
          armReport(
            arm,
            heldOut.get(arm) ?? [],
            arm === "baseline" ? null : baseline,
            !finishedArms.has(arm),
          ),
        ),
      playbook: playbook
        ? {
            state: playbook.state,
            reason: playbook.reason,
            servedBaseline: playbook.servedBaseline,
            bulletCount: playbook.bullets.length,
            evidence: evidenceFiles,
            ...(playbook.rounds
              ? { rounds: playbook.rounds, stopReason: playbook.roundStopReason ?? playbook.reason }
              : {}),
          }
        : null,
      heldOutComparisons: heldOutComparisons(heldOut, options.playbookSeed === "strong"),
      spend: {
        ...spend,
        ...(byCardMicroUsd ? { byCardMicroUsd } : {}),
        ...(byCardMicroUsd && playbookPrices
          ? { totalMicroUsd: byCardMicroUsd.agent + byCardMicroUsd.playbook } : {}),
      },
    };
    await writeReport(reportPath, report);
    return report;
  };

  try {
    if (options.signal?.aborted) {
      stopped = true;
      stopReason = "interrupted";
    }
    const iclDemos =
      options.arms.includes("icl") && !stopped
        ? await loadDemos(options.env, iclTrainIds(officialTrain), options.seed, options.demoTokenBudget)
        : [];
    const traces: EpisodeResult[] = [...resumedTraces];
    const seeded = options.playbookSeed === "strong" && options.arms.includes("playbook");
    const multiRound = (options.rounds ?? 1) > 1;
    const scoreNamed = async (named: {
      arm: ArmName;
      split: EpisodeSplit;
      taskIds: readonly string[];
      messagesFor: (task: TaskView & { sessionId: string }) => Promise<ChatMessage[]>;
      candidateHash: string;
    }): Promise<boolean> => {
      const sink: EpisodeResult[] = [];
      const scored = await runPool({
        ...options,
        taskIds: named.taskIds,
        arm: named.arm,
        split: named.split,
        messagesFor: named.messagesFor,
        jsonlPath,
        spend,
        prices: options.prices,
        runId,
        done,
        sink,
        candidateHash: named.candidateHash,
        onEpisode: async () => {
          await publish(false);
        },
      });
      traces.push(...sink);
      if (scored.stopped) {
        stopped = true;
        stopReason = scored.reason;
        return false;
      }
      return true;
    };
    if (seeded && !multiRound && options.arms.includes("baseline") && !stopped) {
      const messagesFor = await messagesForArm(options, "baseline", [], []);
      await scoreNamed({
        arm: "baseline",
        split: "train",
        taskIds: plan.optimization,
        messagesFor,
        candidateHash: sha256Text(`baseline\n${options.reactPromptText ?? ""}`),
      });
    }
    for (const arm of ["baseline", "strong", "icl"] as const) {
      if (!options.arms.includes(arm) || stopped) continue;
      const demos = arm === "icl" ? iclDemos : [];
      const messagesFor = await messagesForArm(options, arm, demos, []);
      if (seeded && !multiRound && arm === "strong") {
        const hash = sha256Text(`${arm}\nstrong-prompt`);
        const validationOk = await scoreNamed({
          arm,
          split: "validation",
          taskIds: plan.validation,
          messagesFor,
          candidateHash: hash,
        });
        if (validationOk && !stopped) {
          await scoreNamed({
            arm,
            split: "audit",
            taskIds: plan.audit,
            messagesFor,
            candidateHash: hash,
          });
        }
      }
      const armEpisodes: EpisodeResult[] = [];
      heldOut.set(arm, armEpisodes);
      const episodes = await runPool({
        ...options,
        taskIds: plan.heldOut,
        arm,
        split: "held-out",
        messagesFor,
        jsonlPath,
        spend,
        prices: options.prices,
        runId,
        done,
        sink: armEpisodes,
        candidateHash: sha256Text(
          `${arm}\n${arm === "strong" ? "strong-prompt" : (options.reactPromptText ?? "")}`,
        ),
        onEpisode: async () => {
          await publish(false);
        },
      });
      if (episodes.stopped) {
        stopped = true;
        stopReason = episodes.reason;
      } else finishedArms.add(arm);
      await publish(false);
      options.onProgress?.(`${arm} held-out ${episodes.episodes.length}/${plan.heldOut.length}`);
    }
    if (options.arms.includes("playbook") && !stopped) {
      const baselineMessages = await messagesForArm(options, "baseline", [], []);
      const gatePath = join(options.reportDir, "playbook-gate.json");
      if (savedGate) {
        playbook = {
          state: savedGate.state,
          reason: savedGate.reason,
          bullets: savedGate.bullets,
          servedBaseline: savedGate.servedBaseline,
          reuseHeldOutFrom: savedGate.reuseHeldOutFrom ?? (savedGate.servedBaseline ? "baseline" : null),
          episodes: [],
          stopped: false,
          evidence: (await readPlaybookEvidence(options.reportDir)) ?? {
            candidate: {
              bullets: savedGate.bullets,
              reflector: "",
              curator: "",
              seed: savedGate.incumbent === "strong" ? "strong" : null,
              initialBullets: [],
              merge: { applied: 0, removed: 0, rejected: false, rejectReason: null, ignored: [], dropped: [] },
            },
            decision: {
              state: savedGate.state,
              reason: savedGate.reason,
              servedBaseline: savedGate.servedBaseline,
              incumbent: savedGate.incumbent ?? "baseline",
              required: null,
              validation: null,
              audit: null,
              rejections: emptyRejectionLedger(),
            },
          },
        };
      } else {
        const earlier = await readPlaybookEvidence(options.reportDir);
        const roundCounts = options.roundTrainScenarios ?? [];
        playbook =
          (options.rounds ?? 1) > 1
            ? await runPlaybookRounds({
                env: options.env,
                model: options.model,
                ids: {
                  optimization: plan.optimization,
                  validation: plan.validation,
                  audit: plan.audit,
                },
                roundTrainScenarios: roundCounts,
                maxSteps: options.maxSteps,
                concurrency: options.concurrency,
                baselineMessages,
                incumbentMessages: seeded
                  ? await messagesForArm(options, "strong", [], [])
                  : baselineMessages,
                ...(seeded ? { seed: "strong" as const, initialBullets: bulletsFromRules(STRONG_PROMPT) } : {}),
                priorEpisodes: traces,
                ...(options.signal ? { signal: options.signal } : {}),
                runId,
                ...(options.secrets !== undefined ? { secrets: options.secrets } : {}),
                ...(options.playbookModel ? { playbookModel: options.playbookModel } : {}),
                ...(options.playbookPlacement ? { placement: options.playbookPlacement } : {}),
                ...(options.stepRatio === undefined ? {} : { stepRatio: options.stepRatio }),
                ...(options.maxAdds === undefined ? {} : { maxAdds: options.maxAdds }),
                onEpisode: async (episode) => {
                  addSpend(spend, episode, options.prices);
                  await queueEpisode(jsonlPath, episode);
                  await publish(false);
                },
              })
            : await runPlaybookGate({
          env: options.env,
          model: options.model,
          ids: {
            optimization: plan.optimization,
            validation: plan.validation,
            audit: plan.audit,
          },
          maxSteps: options.maxSteps,
          concurrency: options.concurrency,
          baselineMessages,
          incumbentMessages: seeded
            ? await messagesForArm(options, "strong", [], [])
            : baselineMessages,
          perCallTokens: options.perCallTokens ?? 500_000,
          ...(seeded ? { seed: "strong" as const, initialBullets: bulletsFromRules(STRONG_PROMPT) } : {}),
          priorEpisodes: traces,
          ...(earlier ? { priorRejections: earlier.decision.rejections } : {}),
          ...(options.stepTimeoutMs === undefined ? {} : { stepTimeoutMs: options.stepTimeoutMs }),
          ...(options.signal ? { signal: options.signal } : {}),
          runId,
          ...(options.secrets !== undefined ? { secrets: options.secrets } : {}),
          ...(options.playbookModel ? { playbookModel: options.playbookModel } : {}),
          ...(options.playbookPlacement ? { placement: options.playbookPlacement } : {}),
          ...(options.stepRatio === undefined ? {} : { stepRatio: options.stepRatio }),
          ...(options.maxAdds === undefined ? {} : { maxAdds: options.maxAdds }),
          onEpisode: async (episode) => {
            addSpend(spend, episode, options.prices);
            await queueEpisode(jsonlPath, episode);
            await publish(false);
          },
        });
        evidenceFiles = await writePlaybookEvidence(options.reportDir, playbook.evidence);
      }
      const gateSettled =
        playbook.state === "completed" ||
        playbook.state === "no_improvement" ||
        playbook.state === "waiting_for_evidence";
      if (!savedGate && gateSettled && !playbook.stopped)
        await writeSavedGate(gatePath, savedGateFrom(playbook, runId, evidenceFiles));
      if (playbook.stopped || !gateSettled) {
        stopped = true;
        stopReason = playbook.reason;
        heldOut.set("playbook", []);
      } else if (playbook.reuseHeldOutFrom) {
        finishedArms.add("playbook");
        const source = playbook.reuseHeldOutFrom;
        const reusedHash = savedGate?.candidateHash ?? hashPlaybookBullets(playbook.bullets);
        const reused = (heldOut.get(source) ?? []).map((episode) => ({
          ...episode,
          arm: "playbook" as const,
          reused: true,
          candidateHash: reusedHash,
        }));
        for (const episode of reused) {
          if (!done.has(episodeKey(episode))) await queueEpisode(jsonlPath, episode);
        }
        heldOut.set("playbook", reused);
      } else {
        const messagesFor = await messagesForArm(options, "playbook", [], bulletTexts(playbook.bullets));
        const armEpisodes: EpisodeResult[] = [];
        heldOut.set("playbook", armEpisodes);
        const episodes = await runPool({
          ...options,
          taskIds: plan.heldOut,
          arm: "playbook",
          split: "held-out",
          messagesFor,
          jsonlPath,
          spend,
          prices: options.prices,
          runId,
          done,
          sink: armEpisodes,
          candidateHash: savedGate?.candidateHash ?? hashPlaybookBullets(playbook.bullets),
          onEpisode: async () => {
            await publish(false);
          },
        });
        if (episodes.stopped) {
          stopped = true;
          stopReason = episodes.reason;
        } else finishedArms.add("playbook");
      }
      await publish(false);
    }
  } catch (error) {
    if (error instanceof CapStop) {
      stopped = true;
      stopReason = error.reason;
    } else if (error instanceof AuthStop) {
      stopped = true;
      stopReason = "auth";
      const report = await publish(false);
      throw Object.assign(error, { report });
    } else {
      const report = await publish(false);
      throw Object.assign(error instanceof Error ? error : new Error(errorText(error)), { report });
    }
  }
  const report = await publish(!stopped);
  return { report, stopped };
}

async function messagesForArm(
  options: RunOptions,
  arm: ArmName,
  demos: readonly DemoExample[],
  bullets: readonly string[],
): Promise<(task: TaskView & { sessionId: string }) => Promise<ChatMessage[]>> {
  const placement = options.playbookPlacement ?? "system";
  const extra = arm === "icl" ? demoBlock(demos) : "";
  const withPlaybook = async (messages: ChatMessage[] | Promise<ChatMessage[]>) =>
    arm === "playbook" ? placePlaybook(await messages, bullets, placement) : appendSystem(await messages, extra);
  if (arm === "strong") return async (task) => withPlaybook(plainMessages(STRONG_PROMPT, task));
  if (options.reactPromptPath) {
    const promptPath = options.reactPromptPath;
    return async (task) => withPlaybook(options.env.render(task.sessionId, promptPath));
  }
  const text = options.reactPromptText ?? STRONG_PROMPT;
  return async (task) => withPlaybook(plainMessages(text, task));
}

/** In-context demos always come from the official train split. */
export function iclTrainIds(officialTrain: readonly string[]): readonly string[] {
  return [...officialTrain];
}

async function loadPlan(
  env: EnvClient,
  source: TaskSource,
  seed: number,
  sizes: ChallengeScenarioSizes | undefined,
  selection?: OfficialSelection,
): Promise<{ plan: PilotSplits; officialTrain: readonly string[] }> {
  if (source === "test_challenge") {
    const ids = await env.split("test_challenge");
    const officialTrain = await env.split("train");
    const plan = planChallengeSplits(ids, seed, sizes ?? { ...DEFAULT_CHALLENGE_SCENARIOS });
    assertOfficialDemoScenarios(officialTrain, plan);
    return { plan, officialTrain };
  }
  const splits = {
    train: await env.split("train"),
    dev: await env.split("dev"),
    test_normal: await env.split("test_normal"),
  } satisfies Record<AllowedSplit, string[]>;
  const plan =
    selection && (selection.train !== undefined || selection.dev !== undefined)
      ? planOfficialSelection(splits, seed, selection)
      : planSplits(splits, seed);
  return { plan, officialTrain: splits.train };
}

export async function loadDemos(
  env: EnvClient,
  trainIds: readonly string[],
  seed: number,
  budget: number,
): Promise<DemoExample[]> {
  const order = shuffle([...trainIds].sort(), mulberry32(seed));
  const packed: DemoExample[] = [];
  let skips = 0;
  for (const taskId of order) {
    const demo = await env.solution(taskId);
    const next = packDemos([...packed, demo], budget);
    if (next.length === packed.length) {
      skips += 1;
      if (packed.length > 0 && skips >= 3) break;
      continue;
    }
    packed.push(demo);
    skips = 0;
  }
  return packed;
}

async function runPool(input: {
  env: EnvClient;
  model: ChatModel;
  taskIds: readonly string[];
  arm: ArmName;
  split: EpisodeSplit;
  maxSteps: number;
  concurrency: number;
  messagesFor: (task: TaskView & { sessionId: string }) => ChatMessage[] | Promise<ChatMessage[]>;
  jsonlPath: string;
  spend: AppWorldReport["spend"];
  prices: LivePrices;
  runId: string;
  done: Map<string, EpisodeResult>;
  sink: EpisodeResult[];
  candidateHash: string;
  secrets?: readonly string[];
  signal?: AbortSignal;
  onEpisode?: () => Promise<void>;
  onProgress?: (line: string) => void;
}): Promise<{ episodes: EpisodeResult[]; stopped: boolean; reason: string }> {
  const episodes = input.sink;
  let stopped = false;
  let reason = "";
  let cursor = 0;
  const width = Math.min(input.concurrency, Math.max(input.taskIds.length, 1));
  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      if (stopped || input.signal?.aborted) {
        stopped = true;
        if (!reason) reason = "interrupted";
        return;
      }
      const index = cursor++;
      const taskId = input.taskIds[index];
      if (taskId === undefined) return;
      const key = episodeKey({
        arm: input.arm,
        split: input.split,
        taskId,
        candidateHash: input.candidateHash,
      });
      const prior = input.done.get(key);
      if (prior) {
        episodes.push(prior);
        continue;
      }
      const episode = await runEpisode({
        env: input.env,
        model: input.model,
        taskId,
        arm: input.arm,
        split: input.split,
        maxSteps: input.maxSteps,
        messagesFor: input.messagesFor,
        runId: input.runId,
        candidateHash: input.candidateHash,
        ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
        ...(input.signal ? { context: { signal: input.signal } } : {}),
      });
      addSpend(input.spend, episode, input.prices);
      await queueEpisode(input.jsonlPath, episode);
      input.done.set(key, episode);
      episodes.push(episode);
      await input.onEpisode?.();
      input.onProgress?.(
        `${input.arm} ${input.split} ${episodes.length}/${input.taskIds.length} ${episode.success ? "pass" : "fail"}`,
      );
      if (episode.stopReason === "cap" || episode.stopReason === "interrupted") {
        stopped = true;
        reason = episode.capReason ?? episode.stopReason;
      }
    }
  });
  await Promise.all(workers);
  return { episodes, stopped, reason };
}

function emptySpend(): AppWorldReport["spend"] {
  return {
    totalMicroUsd: 0,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
  };
}

function addSpend(
  spend: AppWorldReport["spend"],
  episode: EpisodeResult,
  prices: LivePrices,
): void {
  if (episode.reused) return;
  spend.totalMicroUsd += liveCostMicroUsd(
    {
      input: episode.inputTokens,
      output: episode.outputTokens,
      cached: Math.min(episode.cachedInputTokens, episode.inputTokens),
    },
    prices,
  );
  spend.calls += episode.steps;
  spend.inputTokens += episode.inputTokens;
  spend.outputTokens += episode.outputTokens;
  spend.cachedInputTokens += episode.cachedInputTokens;
  spend.reasoningTokens += episode.reasoningTokens;
}

export function parseArms(raw: string | undefined): ArmName[] {
  const text = raw?.trim() || ARMS.join(",");
  const names = text.split(",").map((part) => part.trim()).filter(Boolean);
  if (names.length === 0) throw new Error("--arms needs at least one arm.");
  const arms: ArmName[] = [];
  for (const name of names) {
    assertImplementedArm(name);
    if (!arms.includes(name)) arms.push(name);
  }
  const order = ARMS.filter((arm) => arms.includes(arm));
  return [...order];
}

/** Refuse a multi-round request that resume cannot continue, and check the schedule shape. */
export function assertRoundRequest(
  rounds: number | undefined,
  schedule: readonly number[] | undefined,
  resume: boolean,
  arms: readonly ArmName[],
): void {
  const count = rounds ?? 1;
  if (!Number.isInteger(count) || count < 1) throw new Error("--rounds must be a positive integer.");
  if (count === 1) {
    if (schedule !== undefined)
      throw new Error(
        "--round-train-scenarios is not used with one round. Set the train count with --train-scenarios.",
      );
    return;
  }
  if (!arms.includes("playbook")) throw new Error("--rounds greater than 1 requires the playbook arm.");
  if (resume)
    throw new Error(
      "Multi-round playbook improvement cannot be resumed. Start a new report directory.",
    );
  if (!schedule || schedule.length !== count)
    throw new Error(`--round-train-scenarios must list ${count} positive integers, one per round.`);
  for (const entry of schedule) {
    if (!Number.isInteger(entry) || entry < 1)
      throw new Error("--round-train-scenarios entries must be positive integers.");
  }
}

export function parseRounds(raw: string | undefined): number {
  if (raw === undefined) return 1;
  return positiveInt(raw, "--rounds");
}

/** One positive integer per round. One round keeps `--train-scenarios` and rejects this flag. */
export function parseRoundTrainSchedule(raw: string | undefined, rounds: number): number[] | undefined {
  if (rounds === 1) {
    if (raw !== undefined)
      throw new Error(
        "--round-train-scenarios is not used with one round. Set the train count with --train-scenarios.",
      );
    return undefined;
  }
  if (raw === undefined)
    throw new Error("--round-train-scenarios is required when --rounds is greater than 1.");
  const parts = raw.split(",");
  if (parts.length !== rounds || parts.some((part) => part.trim() === ""))
    throw new Error(`--round-train-scenarios must list ${rounds} positive integers, one per round.`);
  return parts.map((part) => positiveInt(part, "--round-train-scenarios"));
}

function parsePlaybookSeed(raw: string | undefined): "strong" | null {
  if (raw === undefined || raw.trim() === "" || raw.trim() === "empty") return null;
  if (raw.trim() === "strong") return "strong";
  throw new Error("--playbook-seed must be strong or empty.");
}

function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value.`);
  return value;
}

function positiveInt(raw: string, name: string, max?: number): number {
  if (!/^[1-9]\d*$/.test(raw.trim())) throw new Error(`${name} must be a positive integer.`);
  const value = Number(raw.trim());
  if (max !== undefined && value > max) throw new Error(`${name} must be at most ${max}.`);
  return value;
}

export async function main(argv = process.argv, env = process.env): Promise<number> {
  const secrets = secretValues(env);
  let azure: AzureChatModel | undefined;
  let playbookAzure: AzureChatModel | undefined;
  try {
    if (argv.includes("--help")) {
      process.stdout.write(
        [
          "Run the AppWorld harness.",
          "--hard-cap-usd and --warn-usd limit this run.",
          "Resume continues spend already recorded for it.",
          "Resume is refused when the report exists and that spend is missing.",
          "Starting again without resume is refused when spend for this run is already recorded.",
          "The shared ledger still records the cumulative total.",
          "--dropped-output-tokens sets the output allowance for a dropped request.",
          "--playbook-seed strong starts the playbook from the strong arm's rules.",
          "--playbook-model names the reflector and curator deployment.",
          "LOOPITER_BENCH_PLAYBOOK_PRICE_* sets a separate rate card under the shared cap.",
          "A different deployment needs that triplet or --playbook-model-same-rate-card.",
          "Cross-fit supports --anchored-profile, --retrieval-repeats, --placebo-repeats and --record-heldout-traces.",
          "--jit-repeats and --jit-placebo-repeats default to zero and use the anchored profile.",
          "--admission-gate tests scoped notes on training tasks. --admission-repeats defaults to 2.",
          "--rounds defaults to 1. A higher value runs that many playbook rounds.",
          "--round-train-scenarios lists one train-scenario count per round.",
          "Multi-round playbook improvement cannot be resumed.",
          "",
        ].join("\n"),
      );
      return 0;
    }
    if (argv.includes("--bundle-reports")) {
      const bundleDir = option(argv, "--report-dir");
      if (!bundleDir) throw new Error("--report-dir is required.");
      process.stdout.write(`${bundleReportDir(bundleDir, option(argv, "--bundle-path"))}\n`);
      return 0;
    }
    const playbookDeployment = option(argv, "--playbook-model");
    const deployment =
      option(argv, "--deployment") ?? (env.AZURE_OPENAI_DEPLOYMENT?.trim() || DEFAULT_DEPLOYMENT);
    const playbookPrices = playbookPricesFromEnv(env);
    assertPlaybookModelRateCard(
      deployment,
      playbookDeployment,
      argv.includes("--playbook-model-same-rate-card"),
      playbookPrices,
    );
    const arms = parseArms(option(argv, "--arms"));
    const playbookSeed = parsePlaybookSeed(option(argv, "--playbook-seed"));
    if (playbookSeed === "strong" && (!arms.includes("playbook") || !arms.includes("strong") || !arms.includes("baseline")))
      throw new Error("--playbook-seed strong requires the baseline, strong, and playbook arms.");
    const seeds = positiveInt(option(argv, "--seeds") ?? "1", "--seeds", 1);
    if (seeds !== 1) throw new Error("This harness runs one seed. Pass --seeds 1.");
    const seed = positiveInt(option(argv, "--seed") ?? String(DEFAULT_SEED), "--seed");
    const maxSteps = positiveInt(option(argv, "--max-steps") ?? String(DEFAULT_MAX_STEPS), "--max-steps", DEFAULT_MAX_STEPS);
    const prices = pricesFromEnv(env);
    const source = parseTaskSource(option(argv, "--source"));
    const scenarioFlags = {
      train: option(argv, "--train-scenarios"),
      validation: option(argv, "--validation-scenarios"),
      audit: option(argv, "--audit-scenarios"),
      heldOut: option(argv, "--held-out-scenarios"),
    };
    if (source === "official" && Object.values(scenarioFlags).some((value) => value !== undefined))
      throw new Error("Scenario sizes are only used with --source test_challenge.");
    const officialSelection = parseOfficialSelection(option(argv, "--train"), option(argv, "--dev"), source);
    const crossFit = argv.includes("--cross-fit");
    const baselineRepeats = parseOptionalRepeats(option(argv, "--baseline-repeats"), "--baseline-repeats");
    const systemRepeats = parseOptionalRepeats(option(argv, "--system-repeats"), "--system-repeats");
    const userRepeats = parseOptionalRepeats(option(argv, "--user-repeats"), "--user-repeats");
    const retrievalRepeats = parseOptionalRepeats(option(argv, "--retrieval-repeats"), "--retrieval-repeats") ?? 0;
    const placeboRepeats = parseOptionalRepeats(option(argv, "--placebo-repeats"), "--placebo-repeats") ?? 0;
    const jitRepeats = parseOptionalRepeats(option(argv, "--jit-repeats"), "--jit-repeats") ?? 0;
    const jitPlaceboRepeats = parseOptionalRepeats(option(argv, "--jit-placebo-repeats"), "--jit-placebo-repeats") ?? 0;
    const admissionGate = argv.includes("--admission-gate");
    const admissionRepeats = parseOptionalRepeats(option(argv, "--admission-repeats"), "--admission-repeats") ?? 2;
    const jitOptions = { jitRepeats, jitPlaceboRepeats, admissionGate, admissionRepeats };
    const anchoredProfile = argv.includes("--anchored-profile");
    const recordHeldoutTraces = argv.includes("--record-heldout-traces");
    const crossFitOnly = ["--retrieval-repeats", "--placebo-repeats", "--jit-repeats", "--jit-placebo-repeats",
      "--admission-gate", "--admission-repeats"];
    if (!crossFit && (anchoredProfile || recordHeldoutTraces || crossFitOnly.some((flag) => argv.includes(flag))))
      throw new Error("Anchored profile, recording and arm repeats are only used with --cross-fit.");
    validateJit(jitOptions, baselineRepeats ?? 2, anchoredProfile);
    if ((retrievalRepeats || placeboRepeats) && !anchoredProfile)
      throw new Error("Retrieval and placebo repeats require --anchored-profile.");
    const playbookPlacement = parsePlacement(option(argv, "--playbook-placement"));
    const stepRatio = parseStepRatio(option(argv, "--step-ratio"));
    const maxAdds = option(argv, "--max-adds");
    if ((baselineRepeats !== undefined || systemRepeats !== undefined || userRepeats !== undefined) && !crossFit)
      throw new Error("Repeat flags are only used with --cross-fit.");
    const challengeSizes = source === "test_challenge" ? challengeScenarioSizes(scenarioFlags) : undefined;
    const rounds = parseRounds(option(argv, "--rounds"));
    if (crossFit && rounds > 1) throw new Error("--cross-fit does not use --rounds.");
    const roundTrainScenarios = parseRoundTrainSchedule(option(argv, "--round-train-scenarios"), rounds);
    assertRoundRequest(rounds, roundTrainScenarios, argv.includes("--resume"), arms);
    if (roundTrainScenarios && challengeSizes) {
      for (const count of roundTrainScenarios) {
        if (count > challengeSizes.train)
          throw new Error(
            `--round-train-scenarios entry ${count} is larger than the train pool of ${challengeSizes.train}.`,
          );
      }
    }
    if (argv.includes("--estimate") && crossFit) {
      const train =
        officialSelection?.train === "all" || officialSelection?.train === undefined
          ? TRAIN_COUNT
          : officialSelection.train;
      const dev =
        officialSelection?.dev === "all" || officialSelection?.dev === undefined
          ? DEV_COUNT
          : officialSelection.dev;
      const tasks = train + dev;
      const adds = maxAdds !== undefined && (jitRepeats || jitPlaceboRepeats || admissionGate)
        ? positiveInt(maxAdds, "--max-adds") : undefined;
      const episodes = crossFitEpisodes(tasks, {
        baseline: baselineRepeats ?? 2,
        full: systemRepeats ?? 2,
        user: userRepeats ?? 0,
        retrieved: retrievalRepeats,
        placebo: placeboRepeats,
        jit: jitRepeats,
        "jit-placebo": jitPlaceboRepeats,
        admission: admissionGate ? admissionRepeats : 0,
        ...(adds === undefined ? {} : { maxAdds: adds }),
      });
      process.stdout.write(
        [
          "AppWorld cross-fit estimate",
          `Tasks: ${tasks}`,
          `Baseline episodes: ${episodes.baseline}`,
          `System placement episodes: ${episodes.full}`,
          `User placement episodes: ${episodes.user}`,
          `Retrieved episodes: ${episodes.retrieved}`,
          `Placebo episodes: ${episodes.placebo}`,
          ...jitEstimate(episodes, maxSteps, adds),
          "Reflector calls: 2",
          "Curator calls: 2",
          "No provider calls were made.",
          "",
        ].join("\n"),
      );
      return 0;
    }
    if (argv.includes("--estimate") && rounds > 1 && source !== "test_challenge")
      throw new Error(
        "--estimate with --rounds greater than 1 requires --source test_challenge. The official train list is not loaded, so a scenario count cannot be turned into task counts.",
      );
    const tasksPerScenario = CHALLENGE_TASKS_PER_SCENARIO;
    if (argv.includes("--estimate")) {
      const counts =
        source === "test_challenge" && challengeSizes
          ? {
              optimization: challengeSizes.train * CHALLENGE_TASKS_PER_SCENARIO,
              validation: challengeSizes.validation * CHALLENGE_TASKS_PER_SCENARIO,
              audit: challengeSizes.audit * CHALLENGE_TASKS_PER_SCENARIO,
              heldOut: challengeSizes.heldOut * CHALLENGE_TASKS_PER_SCENARIO,
            }
          : undefined;
      process.stdout.write(
        renderEstimate({
          plan: estimatePlan({
            seedCount: 1,
            arms,
            ...(counts ? { counts } : {}),
            ...(playbookSeed ? { playbookSeed } : {}),
            ...(rounds > 1
              ? {
                  rounds,
                  roundTrainTasks: (roundTrainScenarios ?? []).map((count) => count * tasksPerScenario),
                }
              : {}),
          }),
          prices,
          ...(playbookPrices ? { playbookPrices } : {}),
          maxSteps,
          deployment,
          source,
        }),
      );
      return 0;
    }
    const reportDir = option(argv, "--report-dir");
    if (!reportDir) throw new Error("--report-dir is required.");
    const ledgerDir = option(argv, "--ledger-dir") ?? reportDir;
    const hardCap = option(argv, "--hard-cap-usd");
    const warn = option(argv, "--warn-usd");
    if (!hardCap || !warn) throw new Error("--hard-cap-usd and --warn-usd are required.");
    const warnUsd = Number(warn);
    const hardUsd = Number(hardCap);
    if (!(warnUsd > 0) || !(hardUsd > 0) || warnUsd > hardUsd)
      throw new Error("--warn-usd must be greater than zero and at most --hard-cap-usd.");
    const endpoint = env.AZURE_OPENAI_ENDPOINT?.trim() ?? "";
    const apiKey = env.AZURE_OPENAI_API_KEY?.trim() ?? "";
    if (!endpoint || !apiKey) throw new Error("AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_API_KEY are required.");
    const root = env.APPWORLD_ROOT?.trim();
    if (!root) throw new Error("APPWORLD_ROOT is required.");
    const python = option(argv, "--python") ?? (env.APPWORLD_PYTHON?.trim() || "python3");
    const bridge = join(repoRoot(import.meta.url), "benchmarks/appworld/bridge.py");
    const prompt = resolveReactPrompt(root, option(argv, "--react-prompt"));
    const maxOutput = outputTokenCap(option(argv, "--max-output-tokens") ?? env.LOOPITER_BENCH_PREDICT_MAX_OUTPUT_TOKENS);
    const droppedOutputTokens = positiveInt(
      option(argv, "--dropped-output-tokens") ??
        env.LOOPITER_BENCH_DROPPED_OUTPUT_TOKENS ??
        String(DROPPED_ATTEMPT_OUTPUT_TOKENS),
      "--dropped-output-tokens",
    );
    const pace = paceFromEnv(env);
    const ledger = await LiveLedger.open(
      join(ledgerDir, "ledger.json"),
      {
        totalMicroUsd: usdToMicro(hardUsd),
        invocationMicroUsd: usdToMicro(hardUsd),
        warnMicroUsd: usdToMicro(warnUsd),
      },
      prices,
    );
    const reasoningEffort = reasoningEffortOf(env);
    azure = new AzureChatModel({
      endpoint,
      apiKey,
      deployment,
      apiVersion: env.AZURE_OPENAI_API_VERSION?.trim() || AZURE_API_VERSION,
      maxOutputTokens: maxOutput,
      timeoutMs: positiveInt(option(argv, "--request-timeout-seconds") ?? "120", "--request-timeout-seconds") * 1000,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    });
    if (playbookDeployment) {
      playbookAzure = new AzureChatModel({
        endpoint,
        apiKey,
        deployment: playbookDeployment,
        apiVersion: env.AZURE_OPENAI_API_VERSION?.trim() || AZURE_API_VERSION,
        maxOutputTokens: maxOutput,
        timeoutMs: positiveInt(option(argv, "--request-timeout-seconds") ?? "120", "--request-timeout-seconds") * 1000,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      });
    }
    const budgetOptions = {
      maxOutputTokens: maxOutput,
      droppedOutputTokens,
      maxTokensPerMinute: pace.maxTokensPerMinute,
      maxRequestsPerMinute: pace.maxRequestsPerMinute,
      stopAtWarn: argv.includes("--stop-at-warn"),
      secrets: [apiKey, ...secrets],
    };
    const model = new BudgetedModel(azure, ledger, budgetOptions);
    const playbookModel = playbookAzure
      ? new BudgetedModel(playbookAzure, ledger, {
          ...budgetOptions,
          ...(playbookPrices ? { rateCard: { id: "playbook", prices: playbookPrices } } : {}),
        })
      : model;
    const bridgeTimeoutMs =
      positiveInt(
        option(argv, "--bridge-timeout-seconds") ?? String(DEFAULT_BRIDGE_TIMEOUT_MS / 1000),
        "--bridge-timeout-seconds",
      ) * 1000;
    const sandbox = resolveSandbox({
      platform: process.platform,
      noSandbox: argv.includes("--no-sandbox"),
      sandboxExec: existsSync("/usr/bin/sandbox-exec"),
    });
    if (sandbox.warning) console.error(sandbox.warning);
    const runId = randomBytes(8).toString("hex");
    const outputArms = [...new Set<ArmName>([...arms, "baseline"])];
    assertExperimentNamesStable(runId, outputArms);
    const writableRoots = outputArms.map((arm) =>
      join(root, "experiments", "outputs", experimentName(runId, arm)),
    );
    for (const directory of writableRoots) mkdirSync(directory, { recursive: true });
    let sandboxLaunch: { execPath: string; profilePath: string } | undefined;
    if (sandbox.enabled) {
      const profile = sandboxProfile({
        appworldRoot: root,
        pythonRoots: resolvePythonRoots(python),
        bridgePath: bridge,
        home: homedir(),
        tempDir: tmpdir(),
        writableRoots,
      });
      const profilePath = join(tmpdir(), `loopiter-${randomBytes(4).toString("hex")}.sb`);
      writeFileSync(profilePath, profile, { mode: 0o600 });
      sandboxLaunch = { execPath: "/usr/bin/sandbox-exec", profilePath };
    }
    const world = new PythonEnv(
      python,
      bridge,
      root,
      positiveInt(option(argv, "--concurrency") ?? String(DEFAULT_CONCURRENCY), "--concurrency", 8),
      env,
      bridgeTimeoutMs,
      sandboxLaunch,
      source,
    );
    const abort = new AbortController();
    const stop = () => {
      abort.abort();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      if (argv.includes("--calibrate")) {
        const count = positiveInt(option(argv, "--calibrate") ?? "1", "--calibrate");
        await bindRunCap(ledger, reportDir, `calibrate\n${seed}\n${hardCap}\n${warn}`, false);
        const capped = await calibrate({
          world,
          model,
          reportDir,
          seed,
          count,
          maxSteps,
          prompt,
          prices,
          concurrency: positiveInt(option(argv, "--concurrency") ?? String(DEFAULT_CONCURRENCY), "--concurrency", 8),
          runId,
          source,
          secrets: [apiKey, ...secrets],
          ...(challengeSizes ? { challengeSizes } : {}),
        });
        return capped ? 1 : 0;
      }
      if (crossFit) {
        await bindRunCap(ledger, reportDir, `cross-fit\n${seed}\n${hardCap}\n${warn}`, false);
        const baselineMessages = (task: { sessionId: string }) => world.render(task.sessionId, prompt);
        const jsonlPath = join(reportDir, "episodes.jsonl");
        const cross = await runCrossFit({
          env: world,
          model,
          playbookModel,
          taskIds: await crossFitPool(world, seed, officialSelection),
          seed,
          maxSteps,
          concurrency: positiveInt(option(argv, "--concurrency") ?? String(DEFAULT_CONCURRENCY), "--concurrency", 8),
          ...(baselineRepeats === undefined ? {} : { baselineRepeats }),
          ...(systemRepeats === undefined ? {} : { systemRepeats }),
          ...(userRepeats === undefined ? {} : { userRepeats }),
          retrievalRepeats, placeboRepeats, anchoredProfile, recordHeldoutTraces,
          ...jitOptions,
          baselineMessages,
          reportDir,
          runId,
          signal: abort.signal,
          secrets: [apiKey, ...secrets],
          ...(stepRatio === undefined ? {} : { stepRatio }),
          ...(maxAdds === undefined ? {} : { maxAdds: positiveInt(maxAdds, "--max-adds") }),
          onEpisode: async (episode) => {
            await appendEpisode(jsonlPath, episode);
          },
        });
        process.stdout.write(`${cross.complete ? "complete" : "incomplete"} ${join(reportDir, "report.json")}\n`);
        return cross.complete ? 0 : 1;
      }
      const result = await runArms({
        env: world,
        model,
        playbookModel,
        source,
        ...(challengeSizes ? { challengeSizes } : {}),
        seed,
        arms,
        maxSteps,
        concurrency: positiveInt(option(argv, "--concurrency") ?? String(DEFAULT_CONCURRENCY), "--concurrency", 8),
        demoTokenBudget: positiveInt(
          option(argv, "--demo-token-budget") ?? String(DEFAULT_DEMO_TOKEN_BUDGET),
          "--demo-token-budget",
        ),
        reportDir,
        reactPromptPath: prompt,
        perCallTokens: 500_000,
        stepTimeoutMs: 7_200_000,
        prices,
        signal: abort.signal,
        resume: argv.includes("--resume"),
        runId,
        deployment,
        hardCapUsd: hardCap,
        warnUsd: warn,
        maxOutputTokens: maxOutput,
        droppedOutputTokens,
        reasoning: reasoningEffort ?? "",
        sandbox: sandbox.enabled,
        ...(playbookSeed ? { playbookSeed } : {}),
        ...(rounds > 1 && roundTrainScenarios ? { rounds, roundTrainScenarios } : {}),
        ...(officialSelection ? { officialSelection } : {}),
        ...(playbookPlacement ? { playbookPlacement } : {}),
        ...(stepRatio === undefined ? {} : { stepRatio }),
        ...(maxAdds === undefined ? {} : { maxAdds: positiveInt(maxAdds, "--max-adds") }),
        secrets: [apiKey, ...secrets],
        onProgress: (line) => process.stderr.write(`${redactSecrets(line, [apiKey])}\n`),
      });
      process.stdout.write(`${result.report.complete ? "complete" : "incomplete"} ${join(reportDir, "report.json")}\n`);
      const warnings = closeWarningSummary(result.report.arms);
      if (warnings) process.stdout.write(`${warnings}\n`);
      return result.stopped ? 1 : 0;
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      await world.closeAll();
    }
  } catch (error) {
    process.stderr.write(`${redactSecrets(errorText(error), secrets)}\n`);
    return error instanceof CapStop ? 1 : 2;
  } finally {
    await playbookAzure?.close();
    await azure?.close();
  }
}

async function calibrate(input: {
  world: EnvClient;
  model: ChatModel;
  reportDir: string;
  seed: number;
  count: number;
  maxSteps: number;
  prompt: string;
  prices: LivePrices;
  concurrency: number;
  runId: string;
  source: TaskSource;
  secrets: readonly string[];
  challengeSizes?: ChallengeScenarioSizes;
}): Promise<boolean> {
  const loaded = await loadPlan(input.world, input.source, input.seed, input.challengeSizes);
  await ensureHeldOutLock(join(input.reportDir, "held-out.lock.json"), loaded.plan.lock);
  const train = input.source === "test_challenge" ? loaded.plan.optimization : loaded.officialTrain;
  const ids = shuffle([...train].sort(), mulberry32(input.seed)).slice(0, input.count);
  const spend = emptySpend();
  const sink: EpisodeResult[] = [];
  const pool = await runPool({
    env: input.world,
    model: input.model,
    taskIds: ids,
    arm: "baseline",
    split: "train",
    maxSteps: input.maxSteps,
    concurrency: input.concurrency,
    messagesFor: (task) => input.world.render(task.sessionId, input.prompt),
    jsonlPath: join(input.reportDir, "calibrate.jsonl"),
    spend,
    prices: input.prices,
    runId: input.runId,
    done: new Map(),
    sink,
    candidateHash: sha256Text("calibrate"),
    secrets: input.secrets,
  });
  const episodes = pool.episodes;
  const inputTokens = sum(episodes, (episode) => episode.inputTokens);
  const outputTokens = sum(episodes, (episode) => episode.outputTokens);
  const cached = sum(episodes, (episode) => episode.cachedInputTokens);
  const reasoning = sum(episodes, (episode) => episode.reasoningTokens);
  const steps = sum(episodes, (episode) => episode.steps);
  const perStep = (value: number) => (steps === 0 ? 0 : value / steps);
  const micro = liveCostMicroUsd(
    { input: inputTokens, output: outputTokens, cached },
    input.prices,
  );
  process.stdout.write(
    [
      `Calibrated ${episodes.length} train tasks with the baseline arm.`,
      `Steps: ${steps}`,
      `Input tokens: ${inputTokens}`,
      `Input tokens per step: ${perStep(inputTokens)}`,
      `Output tokens: ${outputTokens}`,
      `Output tokens per step: ${perStep(outputTokens)}`,
      `Reasoning tokens: ${reasoning}`,
      `Reasoning tokens per step: ${perStep(reasoning)}`,
      `Cached input tokens: ${cached}`,
      `Cache hit rate: ${inputTokens === 0 ? 0 : cached / inputTokens}`,
      `Spend: ${formatUsd(micro)} USD`,
      pool.stopped ? "Stopped: spend cap." : "Finished the calibration sample.",
      "",
    ].join("\n"),
  );
  return pool.stopped;
}

function sum(episodes: readonly EpisodeResult[], read: (episode: EpisodeResult) => number): number {
  return episodes.reduce((total, episode) => total + read(episode), 0);
}

export function resolveReactPrompt(root: string, explicit: string | undefined): string {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error("ReAct prompt file was not found. Pass --react-prompt.");
    return explicit;
  }
  const candidates = [
    join(root, "experiments/prompts/react_code_agent/instructions.txt"),
    join(root, "experiments/prompts/react.txt"),
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  throw new Error(
    "ReAct prompt file was not found under the AppWorld root. Pass --react-prompt.",
  );
}

export function parseOfficialSelection(
  train: string | undefined,
  dev: string | undefined,
  source: TaskSource,
): OfficialSelection | undefined {
  if (train === undefined && dev === undefined) return undefined;
  if (source !== "official") throw new Error("--train and --dev are only used with --source official.");
  return {
    ...(train === undefined ? {} : { train: parseSplitSelection(train, "--train") }),
    ...(dev === undefined ? {} : { dev: parseSplitSelection(dev, "--dev") }),
  };
}

function parseSplitSelection(raw: string, name: string): number | "all" {
  if (raw.trim() === "all") return "all";
  return positiveInt(raw, name);
}

function parseOptionalRepeats(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${name} must be a non-negative integer.`);
  const count = Number(raw.trim());
  if (!Number.isSafeInteger(count)) throw new Error(`${name} exceeds the safe integer range.`);
  return count;
}

export function assertPlaybookModelRateCard(
  agentDeployment: string,
  playbookDeployment: string | undefined,
  acknowledged: boolean,
  prices?: LivePrices,
): void {
  if (prices && acknowledged)
    throw new Error("Choose either LOOPITER_BENCH_PLAYBOOK_PRICE_* or --playbook-model-same-rate-card.");
  if (prices && !playbookDeployment) throw new Error("Playbook pricing requires --playbook-model.");
  if (!playbookDeployment) {
    if (acknowledged)
      throw new Error("--playbook-model-same-rate-card requires --playbook-model.");
    return;
  }
  if (playbookDeployment === agentDeployment || prices) return;
  if (!acknowledged) {
    throw new Error(
      "--playbook-model uses the agent rate card (LOOPITER_BENCH_PRICE_INPUT_PER_1M, LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M, and LOOPITER_BENCH_PRICE_OUTPUT_PER_1M). Set the LOOPITER_BENCH_PLAYBOOK_PRICE_* triplet or pass --playbook-model-same-rate-card when that deployment bills at the same rates.",
    );
  }
}

export function parsePlacement(raw: string | undefined): PlaybookPlacement | undefined {
  if (raw === undefined) return undefined;
  if (raw === "system" || raw === "user") return raw;
  throw new Error("--playbook-placement must be system or user.");
}

export function parseStepRatio(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > 1)
    throw new Error("--step-ratio must be a number greater than 0 and at most 1.");
  return value;
}

async function crossFitPool(
  env: EnvClient,
  seed: number,
  selection: OfficialSelection | undefined,
): Promise<string[]> {
  const train = await env.split("train");
  const dev = await env.split("dev");
  const trainCount = selection?.train === undefined || selection.train === "all" ? train.length : selection.train;
  const devCount = selection?.dev === undefined || selection.dev === "all" ? dev.length : selection.dev;
  return [...seededSample(train, trainCount, seed), ...seededSample(dev, devCount, seed)];
}

/** Bundle a report directory so episodes and the report can be copied off a machine. */
export function bundleReportDir(reportDir: string, archivePath?: string): string {
  const resolved = realpathSync(reportDir);
  const archive = archivePath ?? `${resolved}.tar.gz`;
  const result = spawnSync("tar", ["-czf", archive, "-C", dirname(resolved), basename(resolved)], {
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error("Could not bundle the report directory.");
  return archive;
}

const invoked =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${redactSecrets(errorText(error), secretValues(process.env))}\n`);
      process.exitCode = 1;
    });
}
