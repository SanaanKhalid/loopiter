import { createHash } from "node:crypto";
import {
  decideAcceptance,
  emptyRejectionLedger,
  ledgerBlocks,
  loadRejectionLedger,
  rejectionProposalKey,
  type RejectionLedger,
  minimumDecisiveFloor,
} from "../../src/acceptance-gate.js";
import type {
  AutonomyPolicy,
  CallbackContext,
  Comparison,
  DatasetRow,
  DatasetSnapshot,
  DeploymentReceipt,
  DeploymentRequest,
  ImprovementWorkflow,
  JsonValue,
  Observation,
} from "../../src/index.js";
import {
  FeedbackLoop,
  ImprovementController,
  InMemoryStore,
} from "../../src/index.js";
import {
  CURATOR_SYSTEM_PROMPT,
  CURATOR_ANCHORED_SYSTEM_PROMPT,
  applyCuratorText,
  bulletTexts,
  curatorUserPrompt,
  fitPlaybook,
  isAnswerGating,
  loadPlaybook,
  prunePlaybook,
  recordBulletFeedback,
  serializePlaybook,
  type CuratorMerge,
  type Playbook,
  type PlaybookBullet,
} from "../../src/playbook.js";
import {
  improvePlaybook,
  type ImprovementRoundRecord,
  type RoundStopReason,
  type RoundVerdict,
} from "../../src/improvement-rounds.js";
import { hash } from "../../src/utils.js";
import {
  AUDIT_COUNT,
  OPTIMIZATION_COUNT,
  PLAYBOOK_BULLETS_MAX,
  TRUSTED_SOURCE,
  VALIDATION_COUNT,
  type ArmName,
} from "./constants.js";
import { assignRoundTrain, type RoundTrainAssignment } from "./splits.js";
import type { EnvClient } from "./env.js";
import {
  placePlaybook,
  taskCredentialValue,
  type ChatMessage,
  type PlaybookPlacement,
  type TaskView,
} from "./messages.js";
import {
  BudgetedModel,
  CapStop,
  resolveHarnessSecrets,
  type ChatModel,
  type ModelCallContext,
} from "./model.js";
import { redactStoredText, runEpisode, type EpisodeResult, type EpisodeSplit } from "./react.js";
import {
  assembleReflectorPrompt,
  DEFAULT_REFLECTOR_PROMPT_CHARS,
  DEFAULT_REFLECTOR_TASK_FLOOR,
  fitText,
  parseReflection,
  stripEvaluatorDetail,
  STORED_TRACE_FIELD_CHARS,
  type PackingStats,
  type ReflectorCheck,
  type ReflectorStep,
  type ReflectorTask,
} from "./reflector.js";

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const TERMINAL = new Set([
  "completed",
  "no_improvement",
  "failed",
  "paused",
  "waiting_for_evidence",
  "rolled_back",
  "reconciliation_required",
]);

export interface PlaybookBullets {
  bullets: string[];
}

export interface PlaybookPairedResult {
  id: string;
  baseline: number;
  candidate: number;
}

export interface PlaybookSplitDecision {
  decisive: number | null;
  required: number | null;
  paired: PlaybookPairedResult[];
}

/** Proposed text and the gate record. This is not the served prompt. */
export type PlaybookIncumbent = "baseline" | "strong";

export interface PlaybookEvidence {
  candidate: {
    bullets: PlaybookBullet[];
    reflector: string;
    curator: string;
    /** Null when the candidate started empty. */
    seed: "strong" | null;
    initialBullets: string[];
    merge: {
      applied: number;
      removed: number;
      rejected: boolean;
      rejectReason: string | null;
      ignored: { index: number; reason: string }[];
      dropped: { index: number; section: string; text: string; reason: string }[];
    };
  };
  decision: {
    state: string;
    reason: string;
    servedBaseline: boolean;
    /** The arm the gate compared the candidate with. */
    incumbent: PlaybookIncumbent;
    required: number | null;
    validation: PlaybookSplitDecision | null;
    audit: PlaybookSplitDecision | null;
    /** Refused edits, including those loaded from an earlier decision file. */
    rejections: RejectionLedger;
    /** Mean-step guard on validation. Null when validation was not scored. */
    stepGuard?: StepGuardResult | null;
    /** Bullets that tell the agent to withhold a final answer. */
    answerGating?: { rejected: boolean; bullets: string[] } | null;
    /** Present when the playbook ran more than one round. */
    rounds?: PlaybookRoundReport[];
    stopReason?: string;
  };
}

/** One finished playbook round, stored on the report. */
export interface PlaybookRoundReport {
  round: number;
  /** Train scenarios this round sampled. */
  trainCount: number;
  verdict: RoundVerdict;
  /** Acceptance-gate reason for this round. */
  gate: string;
  /** Why the round session stopped. The same value on every finished round. */
  stopReason: string;
  /** Scenario ids, in seeded order. Later rounds prefer scenarios not used yet. */
  scenarios: string[];
}

export interface PlaybookGate {
  state: string;
  reason: string;
  bullets: PlaybookBullet[];
  servedBaseline: boolean;
  /** When set, held-out copies this arm instead of scoring the candidate again. */
  reuseHeldOutFrom: PlaybookIncumbent | null;
  episodes: EpisodeResult[];
  stopped: boolean;
  evidence: PlaybookEvidence;
  /** Set when this gate ran more than one round. Omitted for the single cycle. */
  rounds?: PlaybookRoundReport[];
  roundStopReason?: string;
}

/** One bullet per non-empty line, in order. Seeds are loaded from this list. */
export function bulletsFromRules(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

export function parseBullets(text: string): string[] {
  try {
    return bulletTexts(loadPlaybook(text).bullets);
  } catch {
    return [];
  }
}

export function encodePlaybook(playbook: Playbook): { bullets: string } {
  return { bullets: serializePlaybook(fitPlaybook(playbook, PLAYBOOK_BULLETS_MAX)) };
}

export function encodeBullets(bullets: readonly string[]): { bullets: string } {
  return encodePlaybook(loadPlaybook([...bullets]));
}

export function decodeBullets(change: JsonValue): string[] {
  try {
    return bulletTexts(loadPlaybook(change).bullets);
  } catch {
    return [];
  }
}

export function servedIsBaseline(bullets: readonly PlaybookBullet[]): boolean {
  return bullets.length === 0;
}

/** Same bullet-list hash #76 stored on held-out rows and in playbook-gate.json. */
export function hashPlaybookBullets(bullets: readonly PlaybookBullet[]): string {
  return sha256Text(JSON.stringify(bullets));
}

export const DEFAULT_STEP_RATIO = 0.9;

export interface StepGuardResult {
  ratio: number;
  baselineMean: number | null;
  candidateMean: number | null;
  rejected: boolean;
}

function mergeRecord(merge: CuratorMerge | null): PlaybookEvidence["candidate"]["merge"] {
  if (!merge)
    return { applied: 0, removed: 0, rejected: false, rejectReason: null, ignored: [], dropped: [] };
  return {
    applied: merge.applied,
    removed: merge.removed,
    rejected: merge.rejected,
    rejectReason: merge.rejectReason,
    ignored: merge.ignored,
    dropped: merge.dropped,
  };
}

export function playbookPolicy(input: {
  perCallTokens: number;
  maxSteps: number;
  optimization?: number;
  validation?: number;
  audit?: number;
}): AutonomyPolicy {
  const confidence = 0.9;
  const decisive = minimumDecisiveFloor(confidence);
  const optimization = input.optimization ?? OPTIMIZATION_COUNT;
  const validation = input.validation ?? VALIDATION_COUNT;
  const audit = input.audit ?? AUDIT_COUNT;
  const proposeCalls = optimization * input.maxSteps + 2;
  const evaluateCalls = 2 * input.maxSteps;
  const reservationCalls = Math.max(proposeCalls, evaluateCalls);
  return {
    version: "appworld-playbook-v1",
    target: { kind: "prompt", key: "appworld-playbook" },
    changeSchema: {
      type: "object",
      additionalProperties: false,
      required: ["bullets"],
      properties: {
        bullets: { type: "string", maxLength: PLAYBOOK_BULLETS_MAX },
      },
    },
    objective: {
      metric: "accuracy",
      direction: "maximize",
      minimumImprovement: 0.05,
      range: [0, 1],
      alpha: 0.05,
      acceptance: "confidence",
      minimumEffect: 0,
      confidence,
      bootstrapSamples: 2_000,
      bootstrapSeed: 17,
      minimumItems: 0,
      minimumValidationDecisive: decisive,
      minimumAuditDecisive: decisive,
      decisiveFloor: "headroom",
      maxRegressions: 1,
      rejectionSummary: true,
    },
    guardrails: [
      { metric: "accuracy", comparator: "gte", value: 0 },
      { metric: "latencyMs", comparator: "lte", value: 3_600_000 },
    ],
    trustedSources: [TRUSTED_SOURCE],
    minimumNewUnits: optimization,
    minimumValidationUnits: validation,
    minimumAuditUnits: audit,
    outcomeMaturityMs: 0,
    maximumRows: optimization,
    daily: {
      modelRequests: 50_000,
      tokens: input.perCallTokens * 20_000,
      deployments: 2,
    },
    callbackReservation: {
      modelRequests: reservationCalls + 8,
      tokens: input.perCallTokens * reservationCalls,
    },
    cooldownMs: 0,
    rollout: { mode: "immediate" },
    observation: {
      minimumDurationMs: 0,
      timeoutMs: 1_000,
      minimumUnits: 1,
      guardrails: [{ metric: "errors", comparator: "lte", value: 1 }],
      onTimeout: "rollback",
      onFailure: "rollback",
    },
    onInsufficientEvidence: "wait",
    onUncertainDeployment: "reconcile",
    maximumCandidates: 1,
    maximumProposalCalls: 1,
    maximumConsecutiveFailures: 3,
  };
}

function curatorPrompt(
  current: Playbook,
  lessons: string,
  rejections: RejectionLedger,
  secrets: readonly string[],
  notes: readonly string[] = [],
): string {
  const body = curatorUserPrompt(current, lessons);
  const refused = rejections.entries
    .filter((entry) => entry.summary.length > 0 || (entry.brokenTasks ?? []).length > 0)
    .map((entry) => {
      const broken = entry.brokenTasks ?? [];
      const tasks = broken.length > 0 ? broken.join(", ") : "none recorded";
      const summary = entry.summary.length > 0 ? redactStoredText(entry.summary, secrets) : "";
      return `Reason: ${entry.reason}\nValidation tasks broken: ${tasks}\nRejected playbook:\n${summary}`;
    });
  const extra = [...refused, ...notes.map((note) => redactStoredText(note, secrets)).filter((note) => note.length > 0)];
  if (extra.length === 0) return body;
  return `${body}\n\nDo not repeat a rejected edit:\n${extra.join("\n\n")}`;
}

export function answerGatingBullets(bullets: readonly PlaybookBullet[]): string[] {
  return bullets.filter((bullet) => isAnswerGating(bullet.text)).map((bullet) => bullet.text);
}

export function stepRatioGuard(
  baselineSteps: readonly number[],
  candidateSteps: readonly number[],
  ratio = DEFAULT_STEP_RATIO,
): StepGuardResult {
  const mean = (values: readonly number[]) =>
    values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
  const baselineMean = mean(baselineSteps);
  const candidateMean = mean(candidateSteps);
  const rejected =
    baselineMean !== null &&
    candidateMean !== null &&
    baselineMean > 0 &&
    ratio > 0 &&
    candidateMean < ratio * baselineMean;
  return { ratio, baselineMean, candidateMean, rejected };
}

function row(taskId: string, occurredAt: string): DatasetRow {
  return {
    id: taskId,
    episodeId: taskId,
    entityId: taskId,
    occurredAt,
    observedAt: occurredAt,
    source: TRUSTED_SOURCE,
    input: { taskId },
    label: { taskId },
  };
}

function snapshot(ids: { optimization: string[]; validation: string[]; audit: string[] }): DatasetSnapshot {
  return {
    version: "appworld-pilot-v1",
    optimization: ids.optimization.map((id) => row(id, "2026-01-01T00:00:00.000Z")),
    validation: ids.validation.map((id) => row(id, "2026-02-01T00:00:00.000Z")),
    audit: ids.audit.map((id) => row(id, "2026-03-01T00:00:00.000Z")),
  };
}

class PlaybookRegistry {
  version: string;
  private artifacts = new Map<string, JsonValue>();
  private receipts = new Map<string, DeploymentReceipt | null>();
  fingerprint: (artifact: JsonValue) => string = hash;

  constructor(initial: Playbook = loadPlaybook([])) {
    const initialEncoded = encodePlaybook(initial);
    this.version = hash(initialEncoded);
    this.artifacts.set(this.version, initialEncoded);
  }

  async current() {
    return { version: this.version, artifact: await this.get(this.version) };
  }

  async get(version: string | null) {
    if (!version || !this.artifacts.has(version)) throw new Error("Unknown artifact version.");
    return structuredClone(this.artifacts.get(version)!);
  }

  async apply(request: DeploymentRequest) {
    return this.change(request, hash(request.candidate.proposedChange), request.candidate.proposedChange);
  }

  async rollback(request: DeploymentRequest) {
    const version = request.attempt.restoreArtifactVersion ?? this.version;
    return this.change(request, version, await this.get(version));
  }

  async change(request: DeploymentRequest, version: string, artifact: JsonValue) {
    if (this.receipts.has(request.attempt.id)) {
      const prior = this.receipts.get(request.attempt.id);
      if (!prior) throw new Error("Fenced");
      return prior;
    }
    if (this.version !== request.attempt.expectedArtifactVersion) throw new Error("Version conflict");
    const receipt: DeploymentReceipt = {
      attemptId: request.attempt.id,
      artifactVersion: version,
      previousArtifactVersion: this.version,
    };
    this.artifacts.set(version, structuredClone(artifact));
    this.version = version;
    this.receipts.set(request.attempt.id, receipt);
    return receipt;
  }

  async inspect(request: DeploymentRequest) {
    const receipt = this.receipts.get(request.attempt.id);
    if (receipt) return { status: "applied" as const, receipt };
    this.receipts.set(request.attempt.id, null);
    return { status: "not_applied" as const };
  }
}

function reflectorTask(episode: EpisodeResult, secrets: readonly string[]): ReflectorTask {
  return {
    taskId: episode.taskId,
    success: episode.success,
    steps: episode.steps,
    ...(episode.trace ? { trace: episode.trace.map((step) => redactStep(step, secrets)) } : {}),
    ...(episode.checks ? { checks: episode.checks.map((check) => redactCheck(check, secrets)) } : {}),
  };
}

function redactStep(step: ReflectorStep, secrets: readonly string[]): ReflectorStep {
  return { action: storedText(step.action, secrets), output: storedText(step.output, secrets) };
}

function redactCheck(check: ReflectorCheck, secrets: readonly string[]): ReflectorCheck {
  const label = check.label ? storedText(check.label, secrets) : "";
  return {
    requirement: storedText(check.requirement, secrets),
    passed: check.passed,
    message: storedText(check.message, secrets),
    ...(label ? { label } : {}),
  };
}

function storedText(text: string, secrets: readonly string[]): string {
  return fitText(redactStoredText(text, secrets), STORED_TRACE_FIELD_CHARS);
}

async function secretsForReusedRow(
  env: EnvClient,
  taskId: string,
  secrets: readonly string[],
): Promise<string[]> {
  const extra = await env.credentials(taskId);
  return [...new Set([...secrets, ...extra])];
}

function priorEpisode(
  episodes: readonly EpisodeResult[],
  arm: ArmName,
  split: string,
  taskId: string,
): EpisodeResult | undefined {
  return episodes.find(
    (episode) =>
      episode.arm === arm &&
      episode.split === split &&
      episode.taskId === taskId &&
      !episode.incomplete &&
      episode.stopReason !== "error",
  );
}

export async function runPlaybookGate(input: {
  env: EnvClient;
  model: ChatModel;
  ids: { optimization: string[]; validation: string[]; audit: string[] };
  maxSteps: number;
  concurrency: number;
  baselineMessages: (task: TaskView & { sessionId: string }) => ChatMessage[] | Promise<ChatMessage[]>;
  incumbentMessages?: (task: TaskView & { sessionId: string }) => ChatMessage[] | Promise<ChatMessage[]>;
  perCallTokens: number;
  stepTimeoutMs?: number;
  clock?: () => Date;
  signal?: AbortSignal;
  runId?: string;
  seed?: "strong" | null;
  initialBullets?: readonly string[];
  /** Episodes already scored in this run. Propose and the gate reuse matching rows. */
  priorEpisodes?: readonly EpisodeResult[];
  /** Rejected edits from an earlier decision file. The same proposal is not submitted again. */
  priorRejections?: RejectionLedger;
  onEpisode?: (episode: EpisodeResult) => Promise<void> | void;
  /** Unicode code points for the reflector system text plus the user text. */
  reflectorPromptChars?: number;
  /** Provider secrets. Omitted means the harness secret list. An explicit list replaces that default. */
  secrets?: readonly string[];
  /** Discard a merge that removes more than this share of the current bullets. Default 0.5. */
  maxRemovalFraction?: number;
  /** Reflector and curator model. Omitted uses the agent model. */
  playbookModel?: ChatModel;
  /** Where the served playbook is placed. Default `system`. */
  placement?: PlaybookPlacement;
  /** Reject a candidate whose validation mean steps fall below this times the baseline. Default 0.9. */
  stepRatio?: number;
  /** ADD operations kept from one curator response. Default 8. */
  maxAdds?: number;
  /** Per-task floor for the reflector prompt, in code points. */
  minTaskChars?: number;
  /** Prune when harmful - helpful is at least this value. Default 1. */
  pruneMargin?: number;
  /** Extra refusal notes shown to the next curator. */
  guardNotes?: readonly string[];
}): Promise<PlaybookGate> {
  const harnessSecrets = resolveHarnessSecrets(input.secrets);
  const episodeSecrets = input.secrets !== undefined ? { secrets: harnessSecrets } : {};
  const summarySecrets: string[] = [];
  const seenSecrets = new Set<string>();
  const addSummarySecret = (value: string) => {
    if (seenSecrets.has(value)) return;
    seenSecrets.add(value);
    summarySecrets.push(value);
  };
  for (const secret of harnessSecrets) addSummarySecret(secret);
  const taskIds = new Set([
    ...input.ids.optimization,
    ...input.ids.validation,
    ...input.ids.audit,
  ]);
  for (const taskId of taskIds) {
    for (const value of await input.env.credentials(taskId)) {
      const credential = taskCredentialValue(value);
      if (credential) addSummarySecret(credential);
    }
  }
  const episodes: EpisodeResult[] = [];
  const halted = { cap: false, capReason: "total_cap" as CapStop["reason"] };
  let reflectorText = "";
  let curatorText = "";
  let curatorMerge: CuratorMerge | null = null;
  const incumbent: PlaybookIncumbent = input.seed === "strong" ? "strong" : "baseline";
  const incumbentMessages = input.incumbentMessages ?? input.baselineMessages;
  const seedLines = [...(input.initialBullets ?? [])];
  const seedPlaybook = loadPlaybook(seedLines, { section: "seed", seeded: true });
  let proposed = seedPlaybook;
  const priorRejections = input.priorRejections ?? emptyRejectionLedger();
  const referenceScore = new Map<string, number>();
  const registry = new PlaybookRegistry(seedPlaybook);
  const policy = playbookPolicy({
    perCallTokens: input.perCallTokens,
    maxSteps: input.maxSteps,
    optimization: input.ids.optimization.length,
    validation: input.ids.validation.length,
    audit: input.ids.audit.length,
  });
  const configuration = { task: "appworld", candidate: "playbook" };
  const workflow: ImprovementWorkflow = {
    id: "appworld-playbook",
    version: "1",
    optimizerVersion: "appworld-ace-v1",
    evaluatorVersion: "appworld-success-v1",
    policy,
    deployment: registry,
    dataset: async () => snapshot(input.ids),
    artifact: async () => ({
      artifactVersion: (await registry.current()).version,
      configurationHash: hash(configuration),
    }),
    observe: async (): Promise<Observation> => {
      throw new Error("Playbook experiment mode does not observe a production split.");
    },
    propose: async (_proposal, context) => {
      const tasks: ReflectorTask[] = [];
      await mapPool(input.ids.optimization, input.concurrency, async (taskId) => {
        const prior = priorEpisode(input.priorEpisodes ?? [], "baseline", "train", taskId);
        const episode = prior ?? await scoreTask(
          {
            env: input.env,
            model: input.model,
            taskId,
            runId: input.runId ?? "",
            candidateHash: sha256Text("playbook-rollout"),
            arm: "playbook",
            split: "train",
            maxSteps: input.maxSteps,
            messagesFor: input.baselineMessages,
            context: callContext(context, input.signal),
            ...episodeSecrets,
          },
          episodes,
          halted,
          input.onEpisode,
        );
        // A row stored earlier is not rewritten. Read this task's credentials
        // again, without scoring, and redact only the copy fed to the reflector.
        const secrets = prior
          ? await secretsForReusedRow(input.env, taskId, harnessSecrets)
          : harnessSecrets;
        // Trajectories stay on these optimization ids. Held-out rows are not included.
        tasks.push(reflectorTask(episode, secrets));
      });
      const current = loadPlaybook((await registry.current()).artifact);
      const curated = await reflectAndCurate({
        tasks,
        playbook: current,
        model: input.playbookModel ?? input.model,
        secrets: summarySecrets,
        rejections: priorRejections,
        notes: input.guardNotes ?? [],
        call: callContext(context, input.signal),
        reflectorPromptChars: input.reflectorPromptChars,
        minTaskChars: input.minTaskChars,
        maxAdds: input.maxAdds,
        maxRemovalFraction: input.maxRemovalFraction,
        pruneMargin: input.pruneMargin,
      });
      const fitted = curated.playbook;
      reflectorText = curated.reflectorText;
      curatorText = curated.curatorText;
      curatorMerge = curated.merge;
      const encoded = encodePlaybook(fitted);
      if (
        curated.merge.rejected ||
        serializePlaybook(fitted) === serializePlaybook(current) ||
        ledgerBlocks(priorRejections, rejectionProposalKey(encoded))
      ) {
        proposed = current;
        return [];
      }
      proposed = fitted;
      return [encoded];
    },
    rejectionSecrets: () => summarySecrets,
    evaluationBatchSize: 1,
    evaluateBatch: async (batch, context) => {
      const playbook = loadPlaybook(batch.change);
      const bullets = bulletTexts(playbook.bullets);
      const placement = input.placement ?? "system";
      const cases = [];
      for (const example of batch.examples) {
        const taskId = taskIdOf(example);
        let baseline = referenceScore.get(taskId);
        if (baseline === undefined) {
          const prior = priorEpisode(input.priorEpisodes ?? [], incumbent, batch.partition, taskId);
          const episode = prior ?? await scoreTask(
            {
              env: input.env,
              model: input.model,
              taskId,
              runId: input.runId ?? "",
              candidateHash: sha256Text(incumbent),
              arm: incumbent,
              split: batch.partition,
              maxSteps: input.maxSteps,
              messagesFor: incumbentMessages,
              context: callContext(context, input.signal),
              ...episodeSecrets,
            },
            episodes,
            halted,
            input.onEpisode,
          );
          if (episode.stopReason === "error")
            throw new Error(`Baseline episode for ${taskId} failed. The task is excluded from both sides.`);
          baseline = episode.success ? 1 : 0;
          referenceScore.set(taskId, baseline);
        }
        const candidate = await scoreTask(
          {
            env: input.env,
            model: input.model,
            taskId,
            runId: input.runId ?? "",
            candidateHash: hashPlaybookBullets(playbook.bullets),
            arm: "playbook",
            split: batch.partition,
            maxSteps: input.maxSteps,
            messagesFor: async (task) => placePlaybook(await input.baselineMessages(task), bullets, placement),
            context: callContext(context, input.signal),
            ...episodeSecrets,
          },
          episodes,
          halted,
          input.onEpisode,
        );
        if (candidate.stopReason === "error")
          throw new Error(`Candidate episode for ${taskId} failed. The task is excluded from both sides.`);
        cases.push({
          id: example.id,
          baseline,
          candidate: candidate.success ? 1 : 0,
          latencyMs: 1,
        });
      }
      return cases as unknown as JsonValue;
    },
    evaluate: async (evaluation): Promise<Comparison> => {
      const cases = flatten(evaluation.batchResults);
      if (cases.length !== evaluation.examples.length)
        throw new Error("Evaluation batches did not cover every task.");
      const accuracy =
        cases.length === 0
          ? 0
          : cases.reduce((sum, item) => sum + item.candidate, 0) / cases.length;
      return {
        cases: cases.map((item) => ({
          id: item.id,
          baseline: item.baseline,
          candidate: item.candidate,
        })),
        metrics: { accuracy, errors: cases.length === 0 ? 1 : 1 - accuracy, latencyMs: 1, cost: 0 },
        estimatedServingCost: 0,
      };
    },
  };
  registry.fingerprint = () => hash(configuration);
  const clock = input.clock ?? (() => new Date("2026-04-15T12:00:00.000Z"));
  const loop = new FeedbackLoop({
    store: new InMemoryStore(),
    namespace: "appworld-playbook",
    clock,
  });
  if (priorRejections.entries.length > 0) {
    const now = clock().toISOString();
    const targetKey = `target:${hash(policy.target)}`;
    await loop.store.transaction("appworld-playbook", async (tx) => {
      await tx.insert("coordination", {
        id: targetKey,
        namespace: "appworld-playbook",
        revision: 1,
        createdAt: now,
        updatedAt: now,
        format: 1,
        data: { rejections: priorRejections as unknown as JsonValue },
      });
    });
  }
  const stepTimeoutMs = input.stepTimeoutMs ?? 120_000;
  const controller = new ImprovementController(loop, {
    mode: "experiment",
    selfImproving: true,
    workflows: [workflow],
    stepTimeoutMs,
    tickTimeoutMs: Math.min(7_260_000, stepTimeoutMs + 60_000),
  });
  let result = await controller.tick(workflow.id);
  let guard = 0;
  while (!TERMINAL.has(result.state)) {
    result = await controller.tick(workflow.id);
    guard += 1;
    if (guard > 500) throw new Error("Playbook controller did not finish.");
  }
  let accepted = !halted.cap && result.state === "completed";
  const candidateId = result.candidateIds[0];
  if (candidateId) {
    const candidate = await loop.getCandidate(candidateId);
    if (candidate) proposed = loadPlaybook(candidate.proposedChange);
  }
  const gatingBullets = answerGatingBullets(proposed.bullets);
  const scoredEpisodes = [...(input.priorEpisodes ?? []), ...episodes];
  const stepGuard = stepRatioGuard(
    stepsFor(scoredEpisodes, incumbent, "validation"),
    stepsFor(scoredEpisodes, "playbook", "validation"),
    input.stepRatio ?? DEFAULT_STEP_RATIO,
  );
  let guardReason: string | null = null;
  if (!halted.cap && gatingBullets.length > 0) {
    accepted = false;
    guardReason = "answer_gating";
  } else if (accepted && stepGuard.rejected) {
    accepted = false;
    guardReason = "step_ratio";
  }
  const servedSeed = !halted.cap && !accepted && seedPlaybook.bullets.length > 0;
  const servedBaseline = !servedSeed && (halted.cap || !accepted || servedIsBaseline(proposed.bullets));
  const reuseHeldOutFrom: PlaybookIncumbent | null = servedSeed
    ? "strong"
    : servedBaseline
      ? "baseline"
      : null;
  const servedBullets = servedSeed ? seedPlaybook.bullets : servedBaseline ? [] : proposed.bullets;
  const stored = result.runId ? await controller.getRun(result.runId) : undefined;
  const comparisons = stored?.data.comparisons ?? {};
  const validationComparison = candidateId ? comparisons[candidateId] : undefined;
  const acceptance = stored?.data.acceptance;
  const targetKey = `target:${hash(policy.target)}`;
  const coordination = await loop.store.transaction("appworld-playbook", (tx) =>
    tx.get("coordination", targetKey),
  );
  const rejections = loadRejectionLedger(coordination?.data.rejections ?? priorRejections);
  const validation = splitDecision(
    validationComparison,
    policy.objective.minimumValidationDecisive ?? null,
    acceptance?.split === "validation" ? acceptance : undefined,
  );
  const broken = (validation?.paired ?? [])
    .filter((row) => row.candidate < row.baseline)
    .map((row) => row.id);
  const lastRejection = rejections.entries[rejections.entries.length - 1];
  if (lastRejection && lastRejection.brokenTasks.length === 0 && broken.length > 0)
    lastRejection.brokenTasks = broken;
  const evidence: PlaybookEvidence = {
    candidate: {
      bullets: proposed.bullets,
      reflector: reflectorText,
      curator: curatorText,
      seed: input.seed === "strong" ? "strong" : null,
      initialBullets: seedLines,
      merge: mergeRecord(curatorMerge),
    },
    decision: {
      state: halted.cap ? "failed" : guardReason ? "no_improvement" : result.state,
      reason: halted.cap ? halted.capReason : guardReason ?? result.reason,
      servedBaseline,
      incumbent,
      required: policy.objective.minimumValidationDecisive ?? null,
      validation,
      audit: splitDecision(
        stored?.data.audit,
        policy.objective.minimumAuditDecisive ?? null,
        acceptance?.split === "audit" ? acceptance : undefined,
      ),
      rejections,
      stepGuard,
      answerGating: { rejected: gatingBullets.length > 0, bullets: gatingBullets },
    },
  };
  return {
    state: evidence.decision.state,
    reason: evidence.decision.reason,
    bullets: servedBullets,
    servedBaseline,
    reuseHeldOutFrom,
    episodes,
    stopped: halted.cap,
    evidence,
  };
}

/** Same acceptance settings as the single-cycle playbook policy. */
export function playbookAcceptanceGate(): {
  minimumEffect: number;
  confidence: number;
  samples: number;
  seed: number;
  minimumItems: number;
  minimumDecisive: number;
  decisiveFloor: "headroom";
  solvedScore: number;
  maxRegressions: number;
} {
  const confidence = 0.9;
  return {
    minimumEffect: 0,
    confidence,
    samples: 2_000,
    seed: 17,
    minimumItems: 0,
    minimumDecisive: minimumDecisiveFloor(confidence),
    decisiveFloor: "headroom",
    solvedScore: 1,
    maxRegressions: 1,
  };
}

function ledgerStop(model: ChatModel): CapStop | null {
  if (!(model instanceof BudgetedModel)) return null;
  if (model.ledger.stopReason) return new CapStop(model.ledger.stopReason);
  return null;
}

function mergeIsUnchanged(before: Playbook, merged: CuratorMerge): boolean {
  return merged.rejected || serializePlaybook(merged.playbook) === serializePlaybook(before);
}

function stepsFor(episodes: readonly EpisodeResult[], arm: ArmName, split: string): number[] {
  return episodes
    .filter(
      (episode) =>
        episode.arm === arm &&
        episode.split === split &&
        !episode.incomplete &&
        episode.stopReason !== "error",
    )
    .map((episode) => episode.steps);
}

export async function reflectAndCurate(input: {
  tasks: readonly ReflectorTask[];
  playbook: Playbook;
  model: ChatModel;
  secrets: readonly string[];
  rejections: RejectionLedger;
  anchoredApiNames?: readonly string[];
  notes?: readonly string[];
  call?: ModelCallContext;
  reflectorPromptChars?: number | undefined;
  minTaskChars?: number | undefined;
  maxAdds?: number | undefined;
  maxRemovalFraction?: number | undefined;
  pruneMargin?: number | undefined;
}): Promise<{
  playbook: Playbook;
  reflectorPacking: PackingStats;
  reflectorText: string;
  curatorText: string;
  lessons: string;
  merge: CuratorMerge;
  marks: { id: string; helpful?: number; harmful?: number }[];
  tokens: number;
}> {
  if (input.tasks.some((task) =>
    ("heldOut" in task && task.heldOut === true) || ("split" in task && task.split !== "train"),
  )) throw new Error("Reflection accepts only training episodes.");
  const prompt = assembleReflectorPrompt(input.tasks, {
    sanitizeChecks: input.anchoredApiNames !== undefined,
    maxChars: input.reflectorPromptChars ?? DEFAULT_REFLECTOR_PROMPT_CHARS,
    minTaskChars: input.minTaskChars ?? DEFAULT_REFLECTOR_TASK_FLOOR,
    bullets: input.playbook.bullets.map((bullet) => ({
      id: bullet.id,
      section: bullet.section,
      text: bullet.text,
    })),
  });
  const call = input.call;
  const lessons = await input.model.complete(
    [
      { role: "system", content: prompt.system },
      { role: "user", content: prompt.user },
    ],
    call,
  );
  const parsed = parseReflection(lessons.text);
  const lessonText = parsed ? parsed.lessons : stripEvaluatorDetail(lessons.text);
  const marks = parsed
    ? parsed.tasks.flatMap((task) =>
        task.bullets
          .filter((bullet) => bullet.tag !== "neutral")
          .map((bullet) =>
            bullet.tag === "helpful"
              ? { id: bullet.id, helpful: 1 }
              : { id: bullet.id, harmful: 1 },
          ),
      )
    : [];
  let prepared = input.playbook;
  if (marks.length > 0) prepared = recordBulletFeedback(prepared, marks).playbook;
  if (marks.length > 0 || input.pruneMargin !== undefined)
    prepared = prunePlaybook(
      prepared,
      input.pruneMargin === undefined ? undefined : { margin: input.pruneMargin },
    ).playbook;
  const curated = await input.model.complete(
    [
      { role: "system", content: input.anchoredApiNames ? CURATOR_ANCHORED_SYSTEM_PROMPT : CURATOR_SYSTEM_PROMPT },
      {
        role: "user",
        content: curatorPrompt(prepared, lessonText, input.rejections, input.secrets, input.notes ?? []) +
          (input.anchoredApiNames ? `\n\nPublic APIs:\n${input.anchoredApiNames.join("\n")}` : ""),
      },
    ],
    call,
  );
  const merged = applyCuratorText(prepared, curated.text, {
    ...(input.maxRemovalFraction === undefined ? {} : { maxRemovalFraction: input.maxRemovalFraction }),
    ...(input.maxAdds === undefined ? {} : { maxAdds: input.maxAdds }),
    ...(input.anchoredApiNames ? { profile: "appworld-anchored" as const, apiNames: input.anchoredApiNames } : {}),
    addsOnly: true,
  });
  const fitted = fitPlaybook(merged.playbook, PLAYBOOK_BULLETS_MAX, prepared);
  return {
    reflectorPacking: prompt.packing,
    playbook: fitted,
    reflectorText: lessons.text,
    curatorText: curated.text,
    lessons: lessonText,
    merge: { ...merged, playbook: fitted },
    marks,
    tokens: lessons.inputTokens + lessons.outputTokens + curated.inputTokens + curated.outputTokens,
  };
}

function roundReports(
  records: readonly ImprovementRoundRecord[],
  assignment: readonly RoundTrainAssignment[],
  stopReason: string,
): PlaybookRoundReport[] {
  return records.map((record) => {
    const slice = assignment[record.round - 1];
    return {
      round: record.round,
      trainCount: slice?.scenarios.length ?? 0,
      verdict: record.verdict,
      gate: record.reason,
      stopReason,
      scenarios: slice ? [...slice.scenarios] : [],
    };
  });
}

/**
 * Several playbook rounds. Each round trains on its own scenario subset,
 * reflects, curates, and lets `improvePlaybook` gate the merge on validation.
 * Audit runs once, after the last round, on the playbook those rounds kept.
 */
export async function runPlaybookRounds(input: {
  env: EnvClient;
  model: ChatModel;
  ids: { optimization: string[]; validation: string[]; audit: string[] };
  roundTrainScenarios: readonly number[];
  maxSteps: number;
  concurrency: number;
  baselineMessages: (task: TaskView & { sessionId: string }) => ChatMessage[] | Promise<ChatMessage[]>;
  incumbentMessages?: (task: TaskView & { sessionId: string }) => ChatMessage[] | Promise<ChatMessage[]>;
  seed?: "strong" | null;
  initialBullets?: readonly string[];
  priorEpisodes?: readonly EpisodeResult[];
  signal?: AbortSignal;
  runId?: string;
  secrets?: readonly string[];
  onEpisode?: (episode: EpisodeResult) => Promise<void> | void;
  reflectorPromptChars?: number;
  playbookModel?: ChatModel;
  placement?: PlaybookPlacement;
  stepRatio?: number;
  maxAdds?: number;
  minTaskChars?: number;
  pruneMargin?: number;
  guardNotes?: readonly string[];
}): Promise<PlaybookGate> {
  if (input.roundTrainScenarios.length < 2)
    throw new Error("Multiple playbook rounds require a train count for each round.");
  const assignment = assignRoundTrain(input.ids.optimization, input.roundTrainScenarios);
  const harnessSecrets = resolveHarnessSecrets(input.secrets);
  const episodeSecrets = input.secrets !== undefined ? { secrets: harnessSecrets } : {};
  const summarySecrets: string[] = [];
  const seenSecrets = new Set<string>();
  const addSummarySecret = (value: string) => {
    if (seenSecrets.has(value)) return;
    seenSecrets.add(value);
    summarySecrets.push(value);
  };
  for (const secret of harnessSecrets) addSummarySecret(secret);
  const taskIds = new Set([
    ...input.ids.optimization,
    ...input.ids.validation,
    ...input.ids.audit,
  ]);
  for (const taskId of taskIds) {
    for (const value of await input.env.credentials(taskId)) {
      const credential = taskCredentialValue(value);
      if (credential) addSummarySecret(credential);
    }
  }
  const episodes: EpisodeResult[] = [];
  const halted = { cap: false, capReason: "total_cap" as CapStop["reason"] };
  const incumbent: PlaybookIncumbent = input.seed === "strong" ? "strong" : "baseline";
  const incumbentMessages = input.incumbentMessages ?? input.baselineMessages;
  const seedLines = [...(input.initialBullets ?? [])];
  const initial = loadPlaybook(seedLines, input.seed === "strong" ? { section: "seed", seeded: true } : undefined);
  const initialText = serializePlaybook(initial);
  const gate = playbookAcceptanceGate();
  let reflectorText = "";
  let curatorText = "";
  let curatorMerge: CuratorMerge | null = null;
  let tokens = 0;
  let needIncumbent = true;
  const finished: ImprovementRoundRecord[] = [];
  const signal = input.signal ? { signal: input.signal } : {};

  const placement = input.placement ?? "system";
  const messagesForBullets = (bullets: readonly PlaybookBullet[], seededPlaybook: boolean) => {
    if (seededPlaybook && incumbent === "strong") return incumbentMessages;
    const texts = bulletTexts(bullets);
    return async (task: TaskView & { sessionId: string }) =>
      placePlaybook(await input.baselineMessages(task), texts, placement);
  };

  const scoreIds = async (
    taskIdsToScore: readonly string[],
    arm: ArmName,
    split: EpisodeSplit,
    messagesFor: (task: TaskView & { sessionId: string }) => ChatMessage[] | Promise<ChatMessage[]>,
    candidateHash: string,
  ): Promise<{ scores: Map<string, number>; rows: EpisodeResult[] }> => {
    const scores = new Map<string, number>();
    const rows: EpisodeResult[] = [];
    await mapPool(taskIdsToScore, input.concurrency, async (taskId) => {
      const blocked = ledgerStop(input.model);
      if (blocked) throw blocked;
      const prior = priorEpisode(input.priorEpisodes ?? [], arm, split, taskId);
      const episode =
        prior ??
        (await scoreTask(
          {
            env: input.env,
            model: input.model,
            taskId,
            runId: input.runId ?? "",
            candidateHash,
            arm,
            split,
            maxSteps: input.maxSteps,
            messagesFor,
            context: signal,
            ...episodeSecrets,
          },
          episodes,
          halted,
          input.onEpisode,
        ));
      if (!prior) tokens += episode.inputTokens + episode.outputTokens;
      if (episode.stopReason === "error")
        throw new Error(`${arm} episode for ${taskId} failed. The task is excluded from both sides.`);
      scores.set(taskId, episode.success ? 1 : 0);
      rows.push(episode);
    });
    rows.sort((left, right) => (left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0));
    return { scores, rows };
  };

  let summary;
  try {
    summary = await improvePlaybook({
      playbook: initial,
      rounds: assignment.length,
      direction: "maximize",
      gate,
      rejectionSummary: true,
      secrets: summarySecrets,
      addsOnly: true,
      ...(input.maxAdds === undefined ? {} : { maxAdds: input.maxAdds }),
      onRecord: (record) => {
        finished.push(record);
      },
      onRound: async (round) => {
        const blocked = ledgerStop(input.model);
        if (blocked) throw blocked;
        const slice = assignment[round.round - 1];
        if (!slice) throw new Error(`Round ${round.round} has no train scenarios.`);
        const seededPlaybook = serializePlaybook(round.playbook) === initialText && incumbent === "strong";
        const trainMessages = messagesForBullets(round.playbook.bullets, seededPlaybook);
        const trainArm: ArmName = round.playbook.bullets.length === 0 ? "baseline" : "playbook";
        const trainHash =
          trainArm === "baseline" ? sha256Text("baseline") : hashPlaybookBullets(round.playbook.bullets);
        const trained = await scoreIds(slice.taskIds, trainArm, "train", trainMessages, trainHash);
        const tasks = trained.rows.map((episode) => reflectorTask(episode, harnessSecrets));
        const curated = await reflectAndCurate({
          tasks,
          playbook: round.playbook,
          model: input.playbookModel ?? input.model,
          secrets: summarySecrets,
          rejections: round.rejections,
          notes: input.guardNotes ?? [],
          call: signal,
          reflectorPromptChars: input.reflectorPromptChars,
          minTaskChars: input.minTaskChars,
          maxAdds: input.maxAdds,
          pruneMargin: input.pruneMargin,
        });
        tokens += curated.tokens;
        reflectorText = curated.reflectorText;
        curatorText = curated.curatorText;
        curatorMerge = curated.merge;
        const produced = curated.lessons;
        const charged = tokens;
        tokens = 0;
        const marks = curated.marks;
        const pruneMargin = input.pruneMargin;
        if (mergeIsUnchanged(round.playbook, curated.merge))
          return { curatorText: curated.curatorText, traces: produced, tokens: charged, bulletMarks: marks, ...(pruneMargin === undefined ? {} : { pruneMargin }) };
        if (ledgerBlocks(round.rejections, rejectionProposalKey(curated.playbook)))
          return { curatorText: curated.curatorText, traces: produced, tokens: charged };
        if (answerGatingBullets(curated.playbook.bullets).length > 0)
          return {
            curatorText: curated.curatorText,
            traces: produced,
            tokens: charged,
            bulletMarks: marks,
            ...(pruneMargin === undefined ? {} : { pruneMargin }),
            forceReject: "answer_gating",
          };
        const candidateMessages = messagesForBullets(curated.playbook.bullets, false);
        const candidateScores = await scoreIds(
          input.ids.validation,
          "playbook",
          "validation",
          candidateMessages,
          hashPlaybookBullets(curated.playbook.bullets),
        );
        const output: {
          curatorText: string;
          traces: string;
          tokens: number;
          scores: { id: string; score: number }[];
          incumbentScores?: { id: string; score: number }[];
          bulletMarks?: { id: string; helpful?: number; harmful?: number }[];
          pruneMargin?: number;
          forceReject?: string;
        } = {
          curatorText: curated.curatorText,
          traces: produced,
          tokens,
          bulletMarks: marks,
          ...(pruneMargin === undefined ? {} : { pruneMargin }),
          scores: [...candidateScores.scores.entries()].map(([id, score]) => ({ id, score })),
        };
        tokens = 0;
        output.tokens += charged;
        if (needIncumbent) {
          const incumbentScores = await scoreIds(
            input.ids.validation,
            incumbent,
            "validation",
            messagesForBullets(round.playbook.bullets, seededPlaybook),
            seededPlaybook ? sha256Text(incumbent) : hashPlaybookBullets(round.playbook.bullets),
          );
          output.incumbentScores = [...incumbentScores.scores.entries()].map(([id, score]) => ({
            id,
            score,
          }));
          output.tokens += tokens;
          tokens = 0;
          needIncumbent = false;
        }
        const stepGuard = stepRatioGuard(
          stepsFor(episodes, incumbent, "validation"),
          candidateScores.rows.map((row) => row.steps),
          input.stepRatio ?? DEFAULT_STEP_RATIO,
        );
        if (stepGuard.rejected) output.forceReject = "step_ratio";
        return output;
      },
    });
  } catch (error) {
    if (!(error instanceof CapStop)) throw error;
    const reports = roundReports(finished, assignment, error.reason);
    return {
      state: "failed",
      reason: error.reason,
      bullets: [],
      servedBaseline: true,
      reuseHeldOutFrom: null,
      episodes,
      stopped: true,
      rounds: reports,
      roundStopReason: error.reason,
      evidence: roundEvidence({
        proposed: initial,
        reflectorText,
        curatorText,
        merge: curatorMerge,
        seed: input.seed === "strong" ? "strong" : null,
        seedLines,
        incumbent,
        state: "failed",
        reason: error.reason,
        servedBaseline: true,
        required: gate.minimumDecisive,
        validation: null,
        audit: null,
        rejections: emptyRejectionLedger(),
        rounds: reports,
        stopReason: error.reason,
      }),
    };
  }

  const best = summary.playbook;
  const changed = serializePlaybook(best) !== initialText;
  let audit: PlaybookSplitDecision | null = null;
  let serveBest = false;
  let auditReason = "no_op";
  if (changed) {
    let incumbentScores: Map<string, number>;
    let candidateScores: Map<string, number>;
    try {
      const blocked = ledgerStop(input.model);
      if (blocked) throw blocked;
      incumbentScores = (
        await scoreIds(
          input.ids.audit,
          incumbent,
          "audit",
          messagesForBullets(initial.bullets, incumbent === "strong"),
          incumbent === "strong" ? sha256Text("strong") : sha256Text("baseline"),
        )
      ).scores;
      candidateScores = (
        await scoreIds(
          input.ids.audit,
          "playbook",
          "audit",
          messagesForBullets(best.bullets, false),
          hashPlaybookBullets(best.bullets),
        )
      ).scores;
    } catch (error) {
      if (!(error instanceof CapStop)) throw error;
      const reports = roundReports(finished, assignment, error.reason);
      return {
        state: "failed",
        reason: error.reason,
        bullets: [],
        servedBaseline: incumbent !== "strong",
        reuseHeldOutFrom: null,
        episodes,
        stopped: true,
        rounds: reports,
        roundStopReason: error.reason,
        evidence: roundEvidence({
          proposed: best,
          reflectorText,
          curatorText,
          merge: curatorMerge,
          seed: input.seed === "strong" ? "strong" : null,
          seedLines,
          incumbent,
          state: "failed",
          reason: error.reason,
          servedBaseline: incumbent !== "strong",
          required: gate.minimumDecisive,
          validation: null,
          audit: null,
          rejections: summary.rejections,
          rounds: reports,
          stopReason: error.reason,
        }),
      };
    }
    const items = [...incumbentScores.keys()].sort().map((id) => ({
      id,
      incumbent: incumbentScores.get(id) ?? 0,
      candidate: candidateScores.get(id) ?? 0,
    }));
    const decision = decideAcceptance({ items, direction: "maximize", parameters: gate });
    audit = {
      decisive: decision.decisive,
      required: decision.required,
      paired: items.map((item) => ({ id: item.id, baseline: item.incumbent, candidate: item.candidate })),
    };
    serveBest = decision.accept;
    auditReason = decision.reason;
  }
  const gatingBullets = answerGatingBullets(best.bullets);
  if (gatingBullets.length > 0) serveBest = false;
  const servedSeed = !serveBest && incumbent === "strong";
  const servedBaseline = !serveBest && !servedSeed;
  const servedBullets = serveBest ? best.bullets : servedSeed ? initial.bullets : [];
  const reports = roundReports(finished, assignment, summary.stopReason);
  const lastScored = [...summary.rounds].reverse().find((record) => record.scores.length > 0);
  const validation: PlaybookSplitDecision | null = lastScored
    ? {
        decisive: lastScored.decisive,
        required: lastScored.required,
        paired: lastScored.scores.map((row) => ({
          id: row.id,
          baseline: row.incumbent,
          candidate: row.candidate,
        })),
      }
    : null;
  const state = serveBest ? "completed" : "no_improvement";
  const reason = serveBest
    ? "accepted"
    : gatingBullets.length > 0
      ? "answer_gating"
      : changed
        ? auditReason
        : summary.stopReason;
  return {
    state,
    reason,
    bullets: servedBullets,
    servedBaseline,
    reuseHeldOutFrom: serveBest ? null : servedSeed ? "strong" : "baseline",
    episodes,
    stopped: false,
    rounds: reports,
    roundStopReason: summary.stopReason,
    evidence: roundEvidence({
      proposed: best,
      reflectorText,
      curatorText,
      merge: curatorMerge,
      seed: input.seed === "strong" ? "strong" : null,
      seedLines,
      incumbent,
      state,
      reason,
      servedBaseline,
      required: gate.minimumDecisive,
      validation,
      audit,
      rejections: summary.rejections,
      rounds: reports,
      stopReason: summary.stopReason,
    }),
  };
}

function roundEvidence(input: {
  proposed: Playbook;
  reflectorText: string;
  curatorText: string;
  merge: CuratorMerge | null;
  seed: "strong" | null;
  seedLines: string[];
  incumbent: PlaybookIncumbent;
  state: string;
  reason: string;
  servedBaseline: boolean;
  required: number | null;
  validation: PlaybookSplitDecision | null;
  audit: PlaybookSplitDecision | null;
  rejections: RejectionLedger;
  rounds: PlaybookRoundReport[];
  stopReason: RoundStopReason | CapStop["reason"];
}): PlaybookEvidence {
  return {
    candidate: {
      bullets: input.proposed.bullets,
      reflector: input.reflectorText,
      curator: input.curatorText,
      seed: input.seed,
      initialBullets: input.seedLines,
      merge: mergeRecord(input.merge),
    },
    decision: {
      state: input.state,
      reason: input.reason,
      servedBaseline: input.servedBaseline,
      incumbent: input.incumbent,
      required: input.required,
      validation: input.validation,
      audit: input.audit,
      rejections: input.rejections,
      rounds: input.rounds,
      stopReason: input.stopReason,
    },
  };
}

function splitDecision(
  comparison: { cases?: { id?: string; baseline?: number; candidate?: number }[] } | undefined,
  required: number | null,
  acceptance: { decisive: number | null; required: number | null } | undefined,
): PlaybookSplitDecision | null {
  const cases = comparison?.cases ?? [];
  const paired = cases
    .filter((row): row is { id: string; baseline: number; candidate: number } =>
      typeof row.id === "string" && typeof row.baseline === "number" && typeof row.candidate === "number",
    )
    .map((row) => ({ id: row.id, baseline: row.baseline, candidate: row.candidate }));
  if (!comparison && !acceptance) return null;
  const counted = paired.reduce((count, row) => count + (row.baseline === row.candidate ? 0 : 1), 0);
  return {
    decisive: acceptance ? acceptance.decisive : comparison ? counted : null,
    required: acceptance?.required ?? required,
    paired,
  };
}

async function scoreTask(
  input: {
    env: EnvClient;
    model: ChatModel;
    taskId: string;
    arm: ArmName;
    split: EpisodeSplit;
    maxSteps: number;
    messagesFor: (task: TaskView & { sessionId: string }) => ChatMessage[] | Promise<ChatMessage[]>;
    context?: ModelCallContext;
    runId?: string;
    candidateHash?: string;
    secrets?: readonly string[];
  },
  episodes: EpisodeResult[],
  halted: { cap: boolean; capReason: CapStop["reason"] },
  onEpisode?: (episode: EpisodeResult) => Promise<void> | void,
): Promise<EpisodeResult> {
  const finish = async (episode: EpisodeResult) => {
    episodes.push(episode);
    await onEpisode?.(episode);
    if (episode.stopReason === "cap") {
      halted.cap = true;
      halted.capReason = episode.capReason ?? "total_cap";
      throw new CapStop(halted.capReason);
    }
    if (episode.stopReason === "interrupted") throw new Error("Interrupted.");
    return episode;
  };
  let episode = await finish(await runEpisode(input));
  if (input.arm === "baseline" && episode.stopReason === "error")
    episode = await finish(await runEpisode(input));
  return episode;
}

function callContext(context: CallbackContext, extra?: AbortSignal): ModelCallContext {
  const signal = extra ? AbortSignal.any([context.signal, extra]) : context.signal;
  return { meter: context.meter.bind(context), signal };
}

function taskIdOf(row: DatasetRow): string {
  const input = row.input;
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Dataset row is missing a task id.");
  const taskId = input.taskId;
  if (typeof taskId !== "string" || !taskId) throw new Error("Dataset row is missing a task id.");
  return taskId;
}

function flatten(value: JsonValue[] | undefined): { id: string; baseline: number; candidate: number }[] {
  const cases: { id: string; baseline: number; candidate: number }[] = [];
  for (const batch of value ?? []) {
    if (!Array.isArray(batch)) throw new Error("Evaluation batch was not a list.");
    for (const item of batch) {
      if (!item || typeof item !== "object" || Array.isArray(item))
        throw new Error("Evaluation case was not an object.");
      const id = item.id;
      const baseline = item.baseline;
      const candidate = item.candidate;
      if (typeof id !== "string" || typeof baseline !== "number" || typeof candidate !== "number")
        throw new Error("Evaluation case is missing scores.");
      cases.push({ id, baseline, candidate });
    }
  }
  return cases;
}

async function mapPool<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      await fn(item);
    }
  });
  await Promise.all(workers);
}
