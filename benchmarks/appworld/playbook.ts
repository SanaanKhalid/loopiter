import { createHash } from "node:crypto";
import {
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
  applyCuratorText,
  bulletTexts,
  curatorUserPrompt,
  fitPlaybook,
  loadPlaybook,
  serializePlaybook,
  type CuratorMerge,
  type Playbook,
  type PlaybookBullet,
} from "../../src/playbook.js";
import { hash } from "../../src/utils.js";
import {
  AUDIT_COUNT,
  OPTIMIZATION_COUNT,
  PLAYBOOK_BULLETS_MAX,
  TRUSTED_SOURCE,
  VALIDATION_COUNT,
  type ArmName,
} from "./constants.js";
import type { EnvClient } from "./env.js";
import { appendSystem, playbookBlock, taskCredentialValue, type ChatMessage, type TaskView } from "./messages.js";
import {
  CapStop,
  resetHarnessSecretOptOutWarning,
  resolveHarnessSecrets,
  type ChatModel,
  type ModelCallContext,
} from "./model.js";
import { redactStoredText, runEpisode, type EpisodeResult, type EpisodeSplit } from "./react.js";
import {
  assembleReflectorPrompt,
  DEFAULT_REFLECTOR_PROMPT_CHARS,
  fitText,
  STORED_TRACE_FIELD_CHARS,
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
  };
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

function mergeRecord(merge: CuratorMerge | null): PlaybookEvidence["candidate"]["merge"] {
  if (!merge) return { applied: 0, removed: 0, rejected: false, rejectReason: null, ignored: [] };
  return {
    applied: merge.applied,
    removed: merge.removed,
    rejected: merge.rejected,
    rejectReason: merge.rejectReason,
    ignored: merge.ignored,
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
): string {
  const body = curatorUserPrompt(current, lessons);
  const refused = rejections.entries
    .filter((entry) => entry.summary.length > 0)
    .map((entry) => `${redactStoredText(entry.summary, secrets)} (${entry.reason})`)
    .join("\n");
  if (refused.length === 0) return body;
  return `${body}\n\nDo not repeat a rejected edit:\n${refused}`;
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
}): Promise<PlaybookGate> {
  resetHarnessSecretOptOutWarning();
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
      const prompt = assembleReflectorPrompt(tasks, {
        maxChars: input.reflectorPromptChars ?? DEFAULT_REFLECTOR_PROMPT_CHARS,
      });
      const lessons = await input.model.complete(
        [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        callContext(context, input.signal),
      );
      const current = loadPlaybook((await registry.current()).artifact);
      const curated = await input.model.complete(
        [
          { role: "system", content: CURATOR_SYSTEM_PROMPT },
          { role: "user", content: curatorPrompt(current, lessons.text, priorRejections, summarySecrets) },
        ],
        callContext(context, input.signal),
      );
      const merged = applyCuratorText(
        current,
        curated.text,
        input.maxRemovalFraction === undefined ? undefined : { maxRemovalFraction: input.maxRemovalFraction },
      );
      const fitted = fitPlaybook(merged.playbook, PLAYBOOK_BULLETS_MAX, current);
      reflectorText = lessons.text;
      curatorText = curated.text;
      curatorMerge = merged;
      const encoded = encodePlaybook(fitted);
      if (
        merged.rejected ||
        merged.applied === 0 ||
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
      const extra = playbookBlock(bullets);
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
            messagesFor: async (task) => appendSystem(await input.baselineMessages(task), extra),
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
  const accepted = !halted.cap && result.state === "completed";
  const candidateId = result.candidateIds[0];
  if (candidateId) {
    const candidate = await loop.getCandidate(candidateId);
    if (candidate) proposed = loadPlaybook(candidate.proposedChange);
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
      state: halted.cap ? "failed" : result.state,
      reason: halted.cap ? halted.capReason : result.reason,
      servedBaseline,
      incumbent,
      required: policy.objective.minimumValidationDecisive ?? null,
      validation: splitDecision(
        validationComparison,
        policy.objective.minimumValidationDecisive ?? null,
        acceptance?.split === "validation" ? acceptance : undefined,
      ),
      audit: splitDecision(
        stored?.data.audit,
        policy.objective.minimumAuditDecisive ?? null,
        acceptance?.split === "audit" ? acceptance : undefined,
      ),
      rejections,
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
