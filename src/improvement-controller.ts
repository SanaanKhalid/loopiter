import type { FeedbackLoop } from "./feedback-loop.js";
import type {
  ControlRecord,
  JsonObject,
  JsonValue,
  PageOptions,
  ArtifactBaseline,
} from "./contracts.js";
import type { StoreTransaction } from "./store.js";
import type {
  AutonomyPolicy,
  CallbackContext,
  Comparison,
  DatasetSnapshot,
  ImprovementControllerOptions,
  ImprovementRun,
  ImprovementRunData,
  ImprovementWorkflow,
  Observation,
  RunState,
  TickResult,
} from "./improvement-contracts.js";
import {
  isRejectionReason,
  ledgerBlocks,
  loadRejectionLedger,
  loadRetentionLedger,
  nextBestEver,
  rejectionEdit,
  rejectionProposalKey,
  rememberRejection,
  rememberRetentionDecision,
  type RejectedEdit,
  type RejectionLedger,
  type RetentionDecision,
  type RetentionLedger,
} from "./acceptance-gate.js";
import {
  compare,
  minimumCertifiableAuditUnits,
  passesGates,
  prepareDataset,
  promotionRetention,
  validateChange,
  validatePolicy,
} from "./improvement-evidence.js";
import { readEvalLock, verifyEvalLock } from "./eval-lock.js";
import { isPromotion, promoteFeedbackCursor, readFeedbackHead } from "./feedback.js";
import { admitModelCall, capBlock } from "./run-caps.js";

function evalLockSplits(
  splits: readonly ("validation" | "audit")[] | undefined,
): readonly ("validation" | "audit")[] {
  const selected = splits ?? ["validation", "audit"];
  if (
    selected.length === 0 ||
    selected.some((split) => split !== "validation" && split !== "audit") ||
    new Set(selected).size !== selected.length
  )
    fail("invalid_input", "requireEvalLock splits must be validation or audit.");
  return selected;
}
import { redactCapture } from "./integrations/privacy.js";
import failureDetailRuleFile from "./failure-detail-rules.js";
import {
  cancellable,
  clone,
  enumeration,
  fail,
  hash,
  id,
  integer,
  json,
  nonempty,
  object,
  timestamp,
} from "./utils.js";

const terminal: RunState[] = [
  "completed",
  "no_improvement",
  "failed",
  "timed_out",
  "rolled_back",
];
const states: RunState[] = [
  "waiting_for_evidence",
  "proposing",
  "evaluating",
  "selected",
  "deploying",
  "observing",
  "completed",
  "no_improvement",
  "paused",
  "failed",
  "timed_out",
  "reconciliation_required",
  "rolling_back",
  "rolled_back",
];
const DEFAULT_STEP_MS = 120_000;
const DEFAULT_TICK_MS = 600_000;
const MAX_STEP_MS = 7_200_000;
const MAX_TICK_MS = 7_260_000;
const FAILURE_DETAIL_UNAVAILABLE = "[detail unavailable]";

const failureDetailRules = failureDetailRuleFile.rules.map(
  (rule) => [new RegExp(rule.pattern, rule.flags), rule.replace] as const,
);
const failureDetailSpace =
  /[\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/g;

/** Sanitize error text, then truncate. */
export function failureDetailText(text: string): string {
  const bounded =
    text.length > failureDetailRuleFile.inputMax
      ? text.slice(0, failureDetailRuleFile.inputMax)
      : text;
  const normalized = bounded.replace(failureDetailSpace, " ");
  const captured = redactCapture(normalized);
  const base = typeof captured === "string" ? captured : normalized;
  const redacted = failureDetailRules
    .reduce((value, [pattern, replace]) => value.replace(pattern, replace), base)
    .trim();
  if (redacted.length <= failureDetailRuleFile.outputMax) return redacted;
  return `${redacted.slice(0, failureDetailRuleFile.outputMax - 3)}...`;
}

function exceptionText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown): void => {
    if (value === null || value === undefined || seen.has(value)) return;
    if (!(value instanceof Error)) return;
    seen.add(value);
    parts.push(value.message);
    const nested = (value as { errors?: unknown }).errors;
    if (Array.isArray(nested)) for (const item of nested) visit(item);
    visit((value as { cause?: unknown }).cause);
  };
  visit(error);
  return parts.join("\n");
}

function safeDetail(text: string): string {
  try {
    const clean = failureDetailText(text).trim();
    return clean || FAILURE_DETAIL_UNAVAILABLE;
  } catch {
    return FAILURE_DETAIL_UNAVAILABLE;
  }
}

function failureDetailFrom(error: unknown): string | undefined {
  try {
    const raw = exceptionText(error);
    if (!raw.trim()) return undefined;
    return safeDetail(raw);
  } catch {
    return FAILURE_DETAIL_UNAVAILABLE;
  }
}

/** First pre-deployment timeout is retried. The next one ends the run as timed_out. */
const STEP_TIMEOUT_ATTEMPTS = 2;
const asJson = (x: unknown) => x as JsonObject;

/** The trigger that started a rollback. The terminal reason stays `previous_version_restored`. */
export function rollbackCause(reason: string): string {
  if (reason === "observation_timeout") return "watch_timeout";
  if (reason === "production_guardrail_failed") return "error_rate";
  if (reason === "retention_regression") return "regression";
  return reason;
}
const plus = (time: string, ms: number) =>
  new Date(Date.parse(time) + ms).toISOString();

/** No background work. One tick advances one durable phase; application owns scheduling. */
const IMPROVEMENT_DISABLE_OFF = new Set(["0", "false", "no", "off"]);
const AMBIGUOUS_DISABLE = new Set(["enable", "enabled"]);

/** Any non-empty LOOPITER_DISABLE except 0, false, no, or off pauses improvement work. */
export function improvementWorkDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = (env.LOOPITER_DISABLE ?? "").trim().toLowerCase();
  if (!raw) return false;
  return !IMPROVEMENT_DISABLE_OFF.has(raw);
}

let ambiguousDisableWarned = false;
/** `enable` and `enabled` still disable. Warn once per process so that is not silent. */
export function warnAmbiguousImprovementDisable(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const shown = (env.LOOPITER_DISABLE ?? "").trim();
  const raw = shown.toLowerCase();
  if (!AMBIGUOUS_DISABLE.has(raw) || ambiguousDisableWarned) return;
  ambiguousDisableWarned = true;
  console.error(
    `warning: LOOPITER_DISABLE=${shown} disables improvement work. It does not turn work on. Unset it, or set 0, false, no, or off, to leave improvement work running.`,
  );
}

function auditEvaluationNotes(
  policy: AutonomyPolicy,
  gate: { outcome: string; decisive: number | null; required: number | null },
): string {
  if (gate.outcome === "insufficient")
    return `Insufficient decisive items (${gate.decisive} of ${gate.required}); not a rejection.`;
  if (policy.auditMethod)
    return `Trusted application audit: ${policy.auditMethod.name}@${policy.auditMethod.version}`;
  if (policy.objective.acceptance === "confidence")
    return "Paired bootstrap lower bound; independent units required.";
  return "Fixed-sample paired Hoeffding; independent units required.";
}

function acceptanceRecord(
  split: "validation" | "audit",
  candidateId: string,
  gate: {
    improvement: number;
    lower: number | null;
    upper: number | null;
    decisive: number | null;
    required: number | null;
  },
  policy: AutonomyPolicy,
): NonNullable<ImprovementRunData["acceptance"]> {
  return {
    split,
    candidateId,
    outcome: "insufficient",
    reason: "insufficient_decisive",
    decisive: gate.decisive,
    required: gate.required,
    effect: gate.improvement,
    lower: gate.lower,
    upper: gate.upper,
    threshold: policy.objective.minimumEffect ?? 0,
  };
}

export class ImprovementController {
  private readonly options: ImprovementControllerOptions;
  private readonly workflows = new Map<string, ImprovementWorkflow>();
  private readonly definitions = new Map<string, string>();
  private readonly callbackMs: number;
  private readonly tickMs: number;
  private retiredStale = false;
  constructor(
    readonly loop: FeedbackLoop,
    options: ImprovementControllerOptions,
  ) {
    if ("experimentalAutoApply" in options || "autonomy" in options)
      fail(
        "migration_required",
        "Use mode and the explicit selfImproving flag.",
      );
    if (
      options.selfImproving !== undefined &&
      typeof options.selfImproving !== "boolean"
    )
      fail("invalid_input", "selfImproving must be boolean.");
    if (options.mode === null) fail("invalid_input", "Invalid mode.");
    const mode = options.mode ?? "autonomous";
    const selfImproving = options.selfImproving ?? true;
    enumeration(
      mode,
      ["observe", "recommend", "experiment", "autonomous"],
      "mode",
    );
    this.options = { ...options, mode, selfImproving };
    this.callbackMs =
      options.stepTimeoutMs ?? options.callbackTimeoutMs ?? DEFAULT_STEP_MS;
    this.tickMs =
      options.tickTimeoutMs ?? Math.max(DEFAULT_TICK_MS, this.callbackMs + 1000);
    integer(this.callbackMs, "stepTimeoutMs");
    integer(this.tickMs, "tickTimeoutMs");
    if (this.callbackMs > MAX_STEP_MS || this.tickMs > MAX_TICK_MS)
      fail("invalid_input", "Step timeout cannot exceed 2 hours.");
    if (this.tickMs < this.callbackMs)
      fail("invalid_input", "Tick timeout must cover the step timeout.");
    if (!Array.isArray(options.workflows) || !options.workflows.length)
      fail("invalid_input", "Workflows required.");
    for (const raw of options.workflows) {
      const w = { ...raw, policy: clone(raw.policy) };
      for (const k of [
        "id",
        "version",
        "optimizerVersion",
        "evaluatorVersion",
      ] as const)
        nonempty(w[k], k);
      validatePolicy(w.policy);
      if (
        w.evaluateBatch !== undefined &&
        typeof w.evaluateBatch !== "function"
      )
        fail("invalid_adapter", "Invalid evaluateBatch.");
      if (w.evaluationBatchSize !== undefined) {
        integer(w.evaluationBatchSize, "evaluationBatchSize");
        if (w.evaluationBatchSize > 32)
          fail("invalid_input", "Maximum batch size is 32.");
      }
      for (const k of [
        "dataset",
        "artifact",
        "propose",
        "evaluate",
        "observe",
      ] as const)
        if (typeof w[k] !== "function")
          fail("invalid_adapter", `Missing ${k}.`);
      for (const k of ["apply", "inspect", "rollback"] as const)
        if (typeof w.deployment?.[k] !== "function")
          fail("invalid_adapter", `Missing ${k}.`);
      if (
        w.policy.rollout.mode === "canary" &&
        (!w.rollout ||
          typeof w.rollout.promote !== "function" ||
          typeof w.rollout.inspect !== "function")
      )
        fail(
          "invalid_adapter",
          "Canary requires durable promotion and inspection.",
        );
      if (this.workflows.has(w.id))
        fail("invalid_input", "Duplicate workflow ID.");
      this.workflows.set(w.id, w);
      this.definitions.set(
        w.id,
        hash({
          version: w.version,
          optimizer: w.optimizerVersion,
          evaluator: w.evaluatorVersion,
          ...(w.evaluateBatch ? { batchSize: w.evaluationBatchSize ?? 4 } : {}),
          policy: w.policy,
        }),
      );
    }
    if (options.requireEvalLock !== undefined) {
      readEvalLock(options.requireEvalLock.lock);
      evalLockSplits(options.requireEvalLock.splits);
    }
  }
  private assertRequiredEvalLock(dataset: DatasetSnapshot): void {
    const required = this.options.requireEvalLock;
    if (!required) return;
    const items = evalLockSplits(required.splits).flatMap((split) =>
      dataset[split].map((row) => ({
        id: row.id,
        input: row.input,
        expected: row.label,
      })),
    );
    const report = verifyEvalLock({ items }, required.lock);
    if (!report.ok)
      fail(
        "eval_lock_drift",
        `Eval lock drift added ${report.added} removed ${report.removed} changed ${report.changed}.`,
      );
  }
  private workflow(key: string) {
    return (
      this.workflows.get(key) ?? fail("not_found", "Workflow not configured.")
    );
  }
  private targetKey(w: ImprovementWorkflow) {
    return `target:${hash(w.policy.target)}`;
  }
  private async read(
    tx: StoreTransaction,
    kind: "runs" | "operations" | "budgets" | "coordination" | "observations",
    key: string,
  ) {
    return this.loop.read(tx, kind, key);
  }
  private async put(
    tx: StoreTransaction,
    kind: "runs" | "operations" | "budgets" | "coordination" | "observations",
    key: string,
    data: unknown,
  ) {
    json(data, 16 * 1024 * 1024);
    const old = await this.read(tx, kind, key),
      now = this.loop.now();
    const row: ControlRecord = {
      id: key,
      namespace: this.loop.namespace,
      revision: (old?.revision ?? 0) + 1,
      createdAt: old?.createdAt ?? now,
      updatedAt: old && old.updatedAt > now ? old.updatedAt : now,
      format: 1,
      data: asJson(clone(data)),
    };
    if (old) await tx.replace(kind, row, old.revision);
    else await tx.insert(kind, row);
    return row;
  }
  private parse(row: ControlRecord): ImprovementRun {
    const d = row.data;
    enumeration(d.state, states, "stored run state");
    nonempty(d.workflowId, "workflowId");
    nonempty(d.definitionHash, "definitionHash");
    nonempty(d.decisionKey, "decisionKey");
    timestamp(d.leaseUntil, "leaseUntil");
    if (d.leaseOwner !== null) nonempty(d.leaseOwner, "leaseOwner");
    integer(d.proposalCalls, "proposalCalls", 0);
    if (d.stepTimeouts !== undefined) integer(d.stepTimeouts, "stepTimeouts", 0);
    if (d.cause !== undefined) nonempty(d.cause, "cause");
    if (!Array.isArray(d.candidateIds))
      fail("integrity_error", "Invalid candidate references.");
    d.candidateIds.forEach((v) => nonempty(v, "candidateId"));
    object(d.comparisons, "comparisons");
    this.baseline(d.baseline);
    return row as unknown as ImprovementRun;
  }
  async getRun(key: string): Promise<ImprovementRun | undefined> {
    return this.loop.store.transaction(this.loop.namespace, async (tx) => {
      const row = await this.read(tx, "runs", key);
      if (!row) return undefined;
      const run = this.parse(row);
      if (
        run.data.decisionKey !==
          hash({
            namespace: this.loop.namespace,
            workflowId: run.data.workflowId,
            definitionHash: run.data.definitionHash,
            baseline: run.data.baseline,
            dataset: run.data.dataset,
          }) ||
        run.id !== `run_${run.data.decisionKey}`
      )
        fail("integrity_error", "Run evidence/baseline identity was altered.");
      const accounting = {
        modelRequests: 0,
        chargedOrReservedTokens: 0,
        deployments: 0,
        outstandingOperations: [] as string[],
      };
      for (const oid of run.data.operationIds ?? []) {
        const op = await this.read(tx, "operations", oid);
        if (!op) fail("integrity_error", "Run operation missing.");
        accounting.modelRequests += Number(op.data.requests ?? 0);
        accounting.chargedOrReservedTokens += Number(
          op.data.chargedTokens ?? op.data.tokens ?? 0,
        );
        if (op.data.status !== "completed")
          accounting.outstandingOperations.push(oid);
      }
      if (await this.read(tx, "operations", `${key}:deployment_budget`))
        accounting.deployments = 1;
      return { ...run, accounting };
    });
  }
  async listRuns(options: PageOptions = {}) {
    const p = await this.loop.list("runs", options);
    return { ...p, items: p.items.map((r) => this.parse(r)) };
  }
  async pause(key: string, reason: string) {
    this.workflow(key);
    nonempty(reason, "reason");
    await this.loop.store.transaction(this.loop.namespace, async (tx) => {
      const old = await this.read(tx, "coordination", `workflow:${key}`);
      await this.put(tx, "coordination", `workflow:${key}`, {
        ...old?.data,
        paused: true,
        reason,
      });
      const now = this.loop.now();
      await tx.insert("events", {
        id: id("event"),
        namespace: this.loop.namespace,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        type: "improvement.administrative_pause",
        subjectId: key,
        details: { reason },
      });
    });
  }
  async resume(key: string) {
    const w = this.workflow(key);
    await this.loop.store.transaction(this.loop.namespace, async (tx) => {
      const old = await this.read(tx, "coordination", `workflow:${key}`);
      await this.put(tx, "coordination", `workflow:${key}`, {
        ...old?.data,
        paused: false,
        reason: "explicit_resume",
      });
      const target = await this.read(tx, "coordination", this.targetKey(w));
      if (target && !target.data.activeRun)
        await this.put(tx, "coordination", this.targetKey(w), {
          ...target.data,
          consecutiveFailures: 0,
          consecutiveTimeouts: 0,
        });
      const now = this.loop.now();
      await tx.insert("events", {
        id: id("event"),
        namespace: this.loop.namespace,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        type: "improvement.administrative_resume",
        subjectId: key,
        details: {},
      });
    });
  }
  private async paused(tx: StoreTransaction, w: ImprovementWorkflow) {
    return (
      (await this.read(tx, "coordination", `workflow:${w.id}`))?.data.paused ===
      true
    );
  }
  private baseline(raw: unknown): asserts raw is ArtifactBaseline {
    object(raw, "artifact");
    if (raw.artifactVersion !== null)
      nonempty(raw.artifactVersion, "artifactVersion");
    nonempty(raw.configurationHash, "configurationHash");
  }
  private configuration(w: ImprovementWorkflow) {
    return Object.freeze({
      workflowId: w.id,
      workflowVersion: w.version,
      policyVersion: w.policy.version,
      optimizerVersion: w.optimizerVersion,
      evaluatorVersion: w.evaluatorVersion,
      definitionHash: this.definitions.get(w.id)!,
    });
  }
  private async plain<T>(
    w: ImprovementWorkflow,
    fn: (c: CallbackContext) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return cancellable(
      async (inner) => {
        const value = await fn({
          signal: inner,
          operationId: id("read"),
          configuration: this.configuration(w),
          meter: async () =>
            fail(
              "invalid_adapter",
              "Read-only dataset/artifact callbacks cannot call models.",
            ),
        });
        const clean = await this.loop.prepareControllerPayload(value);
        inner.throwIfAborted();
        return clean;
      },
      signal,
      this.callbackMs,
    );
  }
  private budgetKey(w: ImprovementWorkflow) {
    return `${w.id}:${this.loop.now().slice(0, 10)}`;
  }
  private async budget(w: ImprovementWorkflow) {
    const r = await this.loop.store.transaction(this.loop.namespace, (tx) =>
      this.read(tx, "budgets", this.budgetKey(w)),
    );
    return {
      modelRequests: Number(r?.data.modelRequests ?? 0),
      tokens: Number(r?.data.tokens ?? 0),
      deployments: Number(r?.data.deployments ?? 0),
    };
  }
  private async reserve(
    tx: StoreTransaction,
    w: ImprovementWorkflow,
    requests: number,
    tokens: number,
    deployments = 0,
  ) {
    const key = this.budgetKey(w),
      old = (await this.read(tx, "budgets", key))?.data ?? {};
    const next = {
      modelRequests: Number(old.modelRequests ?? 0) + requests,
      tokens: Number(old.tokens ?? 0) + tokens,
      deployments: Number(old.deployments ?? 0) + deployments,
    };
    for (const k of ["modelRequests", "tokens", "deployments"] as const) {
      integer(next[k], k, 0);
      if (next[k] > w.policy.daily[k])
        fail("budget_exhausted", `Daily ${k} exhausted.`);
    }
    await this.put(tx, "budgets", key, next);
    return key;
  }
  private async owned(
    tx: StoreTransaction,
    runId: string,
    owner: string,
    allowPaused = false,
  ) {
    const row = await this.read(tx, "runs", runId);
    if (!row) fail("not_found", "Run missing.");
    const run = this.parse(row),
      w = this.workflow(run.data.workflowId);
    if (run.data.leaseOwner !== owner || run.data.leaseUntil <= this.loop.now())
      fail("lease_lost", "Run lease lost; late result discarded.");
    if (!allowPaused && (await this.paused(tx, w)))
      fail("paused", "Workflow paused.");
    if (!allowPaused && run.data.definitionHash !== this.definitions.get(w.id))
      fail("policy_changed", "Run configuration changed.");
    if (!allowPaused) {
      const config = (await this.read(tx, "coordination", `workflow:${w.id}`))
        ?.data;
      if (
        config?.definitionHash !== this.definitions.get(w.id) ||
        config?.mode !== this.options.mode ||
        config?.selfImproving !== this.options.selfImproving
      )
        fail(
          "policy_changed",
          "A later invocation changed controller authorization.",
        );
    }
    return run;
  }
  private async save(
    runId: string,
    owner: string,
    patch: Partial<ImprovementRunData>,
    allowPaused = false,
  ) {
    return this.loop.store.transaction(this.loop.namespace, async (tx) => {
      const run = await this.owned(tx, runId, owner, allowPaused),
        data = { ...run.data, ...clone(patch) };
      if (
        !Object.hasOwn(patch, "detail") &&
        data.state !== "failed" &&
        data.reason !== "callback_failed" &&
        data.reason !== "cancelled"
      )
        delete data.detail;
      const row = await this.put(tx, "runs", runId, data);
      const event = {
        id: id("event"),
        namespace: this.loop.namespace,
        revision: 1,
        createdAt: this.loop.now(),
        updatedAt: this.loop.now(),
        type: `improvement.${data.state}`,
        subjectId: runId,
        details: { reason: data.reason },
      };
      await tx.insert("events", event);
      const waiting = data.state === "waiting_for_evidence";
      if (terminal.includes(data.state) || waiting) {
        const w = this.workflow(data.workflowId),
          key = this.targetKey(w),
          lock = await this.read(tx, "coordination", key);
        if (lock?.data.activeRun === runId) {
          const timedOut = data.state === "timed_out";
          const consecutiveFailures =
            data.state === "completed"
              ? 0
              : timedOut || waiting
                ? Number(lock.data.consecutiveFailures ?? 0)
                : Number(lock.data.consecutiveFailures ?? 0) + 1;
          const consecutiveTimeouts =
            data.state === "completed"
              ? 0
              : timedOut
                ? Number(lock.data.consecutiveTimeouts ?? 0) + 1
                : Number(lock.data.consecutiveTimeouts ?? 0);
          const previousOutcomes = [
            ...((lock.data.previousOutcomes ?? []) as JsonValue[]),
            { state: data.state, reason: data.reason },
          ].slice(-10);
          const nextLock: JsonObject = {
            ...lock.data,
            activeRun: null,
            consecutiveFailures,
            consecutiveTimeouts,
            previousOutcomes,
            nextEligibleAt: plus(this.loop.now(), w.policy.cooldownMs),
          };
          const retention = retainedLedger(w, data, lock.data.retention);
          if (retention) nextLock.retention = retention as unknown as JsonValue;
          const rejected = rejectedLedger(data, lock.data.rejections);
          if (rejected) nextLock.rejections = rejected as unknown as JsonValue;
          await this.put(tx, "coordination", key, nextLock);
        }
      }
      if (isPromotion(data.state, data.reason))
        await promoteFeedbackCursor(
          tx,
          this.loop.namespace,
          this.loop.now(),
          this.targetKey(this.workflow(data.workflowId)),
          runId,
          data.feedbackSeen ?? { id: null, recordedAt: null, seq: null },
        );
      return this.parse(row);
    });
  }
  private async operation<T>(
    run: ImprovementRun,
    owner: string,
    kind: string,
    fn: (context: CallbackContext) => Promise<T>,
    signal: AbortSignal,
    allowPaused = false,
  ): Promise<T> {
    const w = this.workflow(run.data.workflowId);
    let operationId = `${run.id}:${kind}`;
    let cached: JsonValue | undefined;
    await this.loop.store.transaction(this.loop.namespace, async (tx) => {
      const current = await this.owned(tx, run.id, owner, allowPaused);
      let old = await this.read(tx, "operations", operationId);
      let attempt = 0;
      while (old?.data.status === "timed_out") {
        attempt += 1;
        if (attempt > STEP_TIMEOUT_ATTEMPTS)
          fail(
            "timeout_retries_exhausted",
            "Step timeout retries are exhausted.",
          );
        operationId = `${run.id}:${kind}:retry:${attempt}`;
        old = await this.read(tx, "operations", operationId);
      }
      if (old) {
        if (old.data.status === "completed") {
          if (!Object.hasOwn(old.data, "result"))
            fail(
              "integrity_error",
              "Completed callback has no durable result.",
            );
          cached = old.data.result;
          return;
        }
        fail(
          "ambiguous_callback",
          "Callback was dispatched previously; not replayed.",
        );
      }
      await admitModelCall(
        tx,
        this.loop.namespace,
        w.policy.caps,
        this.loop.now(),
        kind,
        this.targetKey(w),
      );
      await this.put(tx, "operations", operationId, {
        runId: run.id,
        kind,
        status: "pending",
        requests: 0,
        tokens: 0,
        chargedTokens: 0,
      });
      await this.put(tx, "runs", run.id, {
        ...current.data,
        operationIds: [...(current.data.operationIds ?? []), operationId],
      });
    });
    if (cached !== undefined) return clone(cached) as T;
    try {
      const result = await cancellable(
        async (inner) => {
          const context: CallbackContext = {
            operationId,
            signal: inner,
            configuration: this.configuration(w),
            meter: async <TValue>(
              maxTokens: number,
              call: () => Promise<{ value: TValue; tokens: number | null }>,
            ) => {
              integer(maxTokens, "maximum tokens", 0);
              inner.throwIfAborted();
              const day = await this.loop.store.transaction(
                this.loop.namespace,
                async (tx) => {
                  await this.owned(tx, run.id, owner, allowPaused);
                  const op = (await this.read(tx, "operations", operationId))!;
                  const requests = Number(op.data.requests) + 1,
                    tokens = Number(op.data.tokens) + maxTokens;
                  integer(requests, "operation requests");
                  integer(tokens, "operation tokens", 0);
                  integer(op.data.chargedTokens, "charged tokens", 0);
                  if (
                    requests > w.policy.callbackReservation.modelRequests ||
                    tokens > w.policy.callbackReservation.tokens
                  )
                    fail("budget_exhausted", "Callback budget exhausted.");
                  const day = await this.reserve(tx, w, 1, maxTokens);
                  await this.put(tx, "operations", operationId, {
                    ...op.data,
                    requests,
                    tokens,
                    chargedTokens:
                      Number(op.data.chargedTokens ?? 0) + maxTokens,
                  });
                  return day;
                },
              );
              const output = await call();
              inner.throwIfAborted();
              if (output.tokens !== null) {
                integer(output.tokens, "actual tokens", 0);
                await this.loop.store.transaction(
                  this.loop.namespace,
                  async (tx) => {
                    await this.owned(tx, run.id, owner, allowPaused);
                    const b = (await this.read(tx, "budgets", day))!,
                      op = (await this.read(tx, "operations", operationId))!;
                    await this.put(tx, "budgets", day, {
                      ...b.data,
                      tokens:
                        Number(b.data.tokens) - (maxTokens - output.tokens!),
                    });
                    await this.put(tx, "operations", operationId, {
                      ...op.data,
                      chargedTokens:
                        Number(op.data.chargedTokens) -
                        (maxTokens - output.tokens!),
                    });
                  },
                );
              }
              if (output.tokens !== null && output.tokens > maxTokens)
                fail(
                  "budget_contract",
                  "Provider exceeded reserved maximum; actual usage charged and result rejected.",
                );
              return output.value;
            },
          };
          return this.loop.prepareControllerPayload(await fn(context));
        },
        signal,
        this.callbackMs,
      );
      await this.loop.store.transaction(this.loop.namespace, async (tx) => {
        await this.owned(tx, run.id, owner, allowPaused);
        const op = (await this.read(tx, "operations", operationId))!;
        await this.put(tx, "operations", operationId, {
          ...op.data,
          status: "completed",
          result: result as JsonValue,
        });
      });
      return result;
    } catch (error) {
      // A timeout closes this attempt so a bounded retry can use a new id.
      // Crash, cancellation and a lost lease stay pending and are never replayed or refunded.
      if ((error as { code?: unknown }).code === "timeout")
        await this.loop.store
          .transaction(this.loop.namespace, async (tx) => {
            const op = await this.read(tx, "operations", operationId);
            if (op?.data.status === "pending")
              await this.put(tx, "operations", operationId, {
                ...op.data,
                status: "timed_out",
              });
          })
          .catch(() => undefined);
      throw error;
    }
  }
  private async noteTimeout(w: ImprovementWorkflow): Promise<number> {
    return this.loop.store.transaction(this.loop.namespace, async (tx) => {
      const key = this.targetKey(w);
      const lock = await this.read(tx, "coordination", key);
      const consecutiveTimeouts =
        Number(lock?.data.consecutiveTimeouts ?? 0) + 1;
      integer(consecutiveTimeouts, "consecutiveTimeouts", 0);
      await this.put(tx, "coordination", key, {
        ...lock?.data,
        consecutiveTimeouts,
      });
      return consecutiveTimeouts;
    });
  }
  private undecided(run: ImprovementRun): boolean {
    return (
      run.data.state === "timed_out" ||
      (run.data.state === "failed" &&
        ["cancelled", "timeout", "timed_out"].includes(run.data.reason))
    );
  }
  private async retireUndecided(candidateIds: string[], reason: string) {
    nonempty(reason, "reason");
    for (const cid of candidateIds) {
      const candidate = await this.loop.getCandidate(cid);
      if (candidate?.status === "proposed")
        await this.loop.rejectCandidate(cid, reason);
    }
  }
  private async retireStale() {
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const listed = await this.loop.list("candidates", {
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      for (const candidate of listed.items) {
        if (candidate.status !== "proposed") continue;
        const runId = candidate.metadata?.runId;
        if (typeof runId !== "string" || !runId) continue;
        let run: ImprovementRun | undefined;
        try {
          run = await this.getRun(runId);
        } catch {
          continue;
        }
        if (!run || !this.undecided(run)) continue;
        await this.loop.rejectCandidate(candidate.id, run.data.reason);
      }
      if (!listed.nextCursor) break;
      cursor = listed.nextCursor;
    }
  }
  /** A pure step timeout retries once, then ends as timed_out without a failure strike. */
  private async recordStepTimeout(
    rid: string,
    owner: string,
  ): Promise<boolean> {
    const current = await this.getRun(rid);
    if (!current || current.data.leaseOwner !== owner) return false;
    const recovery =
      current.data.pendingPromotion ||
      [
        "deploying",
        "rolling_back",
        "reconciliation_required",
        "observing",
      ].includes(current.data.state);
    if (
      recovery ||
      !["proposing", "evaluating", "selected"].includes(current.data.state)
    )
      return false;
    const attempts = Number(current.data.stepTimeouts ?? 0) + 1;
    if (attempts < STEP_TIMEOUT_ATTEMPTS) {
      await this.save(
        rid,
        owner,
        { stepTimeouts: attempts, reason: "timed_out" },
        true,
      );
      return true;
    }
    const saved = await this.save(
      rid,
      owner,
      {
        stepTimeouts: attempts,
        state: "timed_out",
        reason: "timed_out",
      },
      true,
    );
    await this.retireUndecided(saved.data.candidateIds, "timed_out");
    return true;
  }
  private async consumeAudit(
    run: ImprovementRun,
    owner: string,
    rows: ImprovementRun["data"]["dataset"]["audit"] = run.data.dataset.audit,
  ) {
    await this.loop.store.transaction(this.loop.namespace, async (tx) => {
      await this.owned(tx, run.id, owner);
      for (const row of rows) {
        for (const identity of [
          `id:${row.id}`,
          `episode:${row.episodeId}`,
          `entity:${row.entityId}`,
        ]) {
          const key = `audit:${hash(identity)}`,
            prior = await this.read(tx, "coordination", key);
          if (prior && prior.data.runId !== run.id)
            fail("audit_consumed", "Fresh audit data required.");
          if (!prior) await this.put(tx, "coordination", key, { runId: run.id });
        }
      }
    });
  }
  async tick(workflowId: string, signal?: AbortSignal): Promise<TickResult> {
    if (!this.retiredStale) {
      await this.retireStale();
      this.retiredStale = true;
    }
    const w = this.workflow(workflowId),
      mode = this.options.mode!;
    const signal2 = AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(this.tickMs),
    ]);
    const owner = id("worker");
    let run: ImprovementRun | undefined;
    const idle = async (
      reason: string,
      state: RunState = "waiting_for_evidence",
      next?: string,
    ): Promise<TickResult> => ({
      runId: null,
      state,
      reason,
      candidateIds: [],
      budget: await this.budget(w),
      ...(next ? { nextEligibleAt: next } : {}),
    });
    await this.loop.store.transaction(this.loop.namespace, async (tx) => {
      const old = await this.read(tx, "coordination", `workflow:${w.id}`);
      await this.put(tx, "coordination", `workflow:${w.id}`, {
        ...old?.data,
        definitionHash: this.definitions.get(w.id)!,
        mode,
        selfImproving: this.options.selfImproving === true,
      });
    });
    const lock = await this.loop.store.transaction(
      this.loop.namespace,
      async (tx) => ({
        target: await this.read(tx, "coordination", this.targetKey(w)),
        paused: await this.paused(tx, w),
      }),
    );
    try {
      if (lock.target?.data.activeRun)
        run = await this.getRun(String(lock.target.data.activeRun));
      if (!run) {
        if (lock.paused) return idle("workflow_paused", "paused");
        if (this.options.selfImproving !== true || improvementWorkDisabled())
          return idle("self_improvement_disabled", "paused");
        if (
          mode === "autonomous" &&
          w.policy.objective.acceptance !== "confidence" &&
          !w.policy.auditMethod &&
          w.policy.minimumAuditUnits <
            minimumCertifiableAuditUnits(w.policy.objective)
        )
          return idle("audit_size_cannot_certify", "paused");
        const failureCap = w.policy.maximumConsecutiveFailures ?? 3;
        if (Number(lock.target?.data.consecutiveFailures ?? 0) >= failureCap)
          return idle("repeated_failures_require_review", "paused");
        if (Number(lock.target?.data.consecutiveTimeouts ?? 0) >= failureCap)
          return idle("repeated_timeouts_require_review", "paused");
        const next = lock.target?.data.nextEligibleAt;
        if (typeof next === "string" && next > this.loop.now())
          return idle("cooldown", "waiting_for_evidence", next);
        const baseline = await this.plain(w, (c) => w.artifact(c), signal2);
        this.baseline(baseline);
        const dataset = prepareDataset(
          await this.plain(w, (c) => w.dataset(c), signal2),
          w.policy,
          this.loop.now(),
        );
        this.assertRequiredEvalLock(dataset);
        if (mode === "observe") return idle("observation_only");
        if (
          dataset.optimization.length < w.policy.minimumNewUnits ||
          dataset.validation.length < w.policy.minimumValidationUnits ||
          dataset.audit.length < w.policy.minimumAuditUnits
        )
          return idle("insufficient_evidence");
        const blocked = await this.loop.store.transaction(this.loop.namespace, (tx) =>
          capBlock(tx, w.policy.caps, this.loop.now(), "propose:0", this.targetKey(w)),
        );
        if (blocked) return idle(blocked);
        const definitionHash = this.definitions.get(w.id)!,
          decisionKey = hash({
            namespace: this.loop.namespace,
            workflowId,
            definitionHash,
            baseline,
            dataset,
          });
        const runId = `run_${decisionKey}`;
        const existing = await this.getRun(runId);
        if (existing)
          return {
            runId,
            state: existing.data.state,
            reason: "unchanged_evidence",
            candidateIds: existing.data.candidateIds,
            budget: await this.budget(w),
          };
        run = await this.loop.store.transaction(
          this.loop.namespace,
          async (tx) => {
            const target = await this.read(
              tx,
              "coordination",
              this.targetKey(w),
            );
            if (target?.data.activeRun)
              fail("target_busy", "Target already has an improvement cycle.");
            if (await this.paused(tx, w)) fail("paused", "Workflow paused.");
            const used = new Set((target?.data.usedUnits ?? []) as string[]);
            if (
              dataset.optimization.filter((r) => !used.has(r.entityId)).length <
              w.policy.minimumNewUnits
            )
              fail("insufficient_new_evidence", "Not enough new entities.");
            const d: ImprovementRunData = {
              workflowId,
              definitionHash,
              decisionKey,
              state: "proposing",
              reason: "eligible_evidence",
              baseline,
              dataset,
              candidateIds: [],
              comparisons: {},
              proposalCalls: 0,
              leaseOwner: null,
              leaseUntil: this.loop.now(),
              configuration: this.configuration(w),
              operationIds: [],
              feedbackSeen: await readFeedbackHead(tx, this.targetKey(w)),
              previousOutcomes: (target?.data.previousOutcomes ?? []) as {
                state: string;
                reason: string;
              }[],
            };
            const r = this.parse(await this.put(tx, "runs", runId, d));
            await this.put(tx, "coordination", this.targetKey(w), {
              ...target?.data,
              activeRun: runId,
              usedUnits: [
                ...new Set([
                  ...used,
                  ...dataset.optimization.map((r) => r.entityId),
                ]),
              ],
            });
            return r;
          },
        );
      }
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const reason =
        typeof code === "string"
          ? code
          : signal2.aborted
            ? "cancelled"
            : "callback_failed";
      const detail = failureDetailFrom(error);
      if (reason === "timeout") {
        const count = await this.noteTimeout(w);
        if (count >= (w.policy.maximumConsecutiveFailures ?? 3))
          return idle("repeated_timeouts_require_review", "paused");
        return idle("timed_out");
      }
      const idleResult = await idle(reason);
      return detail ? { ...idleResult, detail } : idleResult;
    }
    const rid = run.id;
    // A different workflow may own this target; it must be resumed by its own definition.
    if (run.data.workflowId !== workflowId)
      return idle("target_owned_by_other_workflow");
    try {
      run = await this.loop.store.transaction(
        this.loop.namespace,
        async (tx) => {
          const current = this.parse((await this.read(tx, "runs", rid))!);
          if (
            current.data.leaseOwner &&
            current.data.leaseUntil > this.loop.now()
          )
            fail("run_busy", "Another worker owns this run.");
          return this.parse(
            await this.put(tx, "runs", rid, {
              ...current.data,
              leaseOwner: owner,
              leaseUntil: plus(
                this.loop.now(),
                this.tickMs + this.callbackMs + 60000,
              ),
            }),
          );
        },
      );
      const d = run.data,
        recovering = [
          "deploying",
          "reconciliation_required",
          "rolling_back",
          "observing",
        ].includes(d.state);
      if (recovering && d.selectedId) {
        const candidate = await this.loop.getCandidate(d.selectedId),
          receipt = candidate?.rollbackReceipt;
        if (candidate?.status === "rolled_back" && receipt) {
          const actual = await this.plain(w, (c) => w.artifact(c), signal2);
          this.baseline(actual);
          if (
            actual.artifactVersion !== receipt.artifactVersion ||
            receipt.artifactVersion !== d.baseline.artifactVersion ||
            actual.configurationHash !== d.baseline.configurationHash ||
            receipt.previousArtifactVersion !==
              (d.artifactVersion ??
                candidate.deploymentReceipt?.artifactVersion)
          )
            fail(
              "out_of_band_change",
              "Reviewed rollback does not match actual serving state.",
            );
          const cause =
            d.state === "rolling_back" ? rollbackCause(d.reason) : undefined;
          run = await this.save(
            rid,
            owner,
            {
              state: "rolled_back",
              reason: "reviewed_rollback_confirmed",
              ...(cause ? { cause } : {}),
            },
            true,
          );
          return {
            runId: rid,
            state: run.data.state,
            reason: run.data.reason,
            candidateIds: d.candidateIds,
            budget: await this.budget(w),
            ...(run.data.cause ? { cause: run.data.cause } : {}),
          };
        }
      }
      if (d.definitionHash !== this.definitions.get(workflowId)) {
        await this.save(
          rid,
          owner,
          { reason: "policy_changed_requires_recovery" },
          true,
        );
        return {
          ...(await idle("policy_changed_requires_recovery", "paused")),
          runId: rid,
          candidateIds: d.candidateIds,
        };
      }
      if (
        (lock.paused ||
          this.options.selfImproving !== true ||
          improvementWorkDisabled()) &&
        !recovering
      ) {
        await this.save(
          rid,
          owner,
          {
            reason: lock.paused
              ? "workflow_paused"
              : "self_improvement_disabled",
          },
          true,
        );
        return {
          ...(await idle(
            lock.paused ? "workflow_paused" : "self_improvement_disabled",
            "paused",
          )),
          runId: rid,
          candidateIds: d.candidateIds,
        };
      }
      signal2.throwIfAborted();
      if (
        d.state === "observing" &&
        d.nextEligibleAt &&
        d.nextEligibleAt > this.loop.now() &&
        Date.parse(this.loop.now()) <
          Date.parse(d.deployedAt!) + w.policy.observation.timeoutMs
      )
        return {
          runId: rid,
          state: d.state,
          reason: d.reason,
          candidateIds: d.candidateIds,
          budget: await this.budget(w),
          nextEligibleAt: d.nextEligibleAt,
        };
      if (d.state === "proposing") {
        const ordinal = d.proposalCalls;
        const rejections = await this.rejectionLedger(w);
        const proposals = await this.operation(
          run,
          owner,
          `propose:${ordinal}`,
          (c) =>
            w.propose(
              {
                baseline: clone(d.baseline),
                examples: clone(d.dataset.optimization),
                ordinal,
                previousOutcomes: clone(d.previousOutcomes ?? []),
                rejections,
              },
              c,
            ),
          signal2,
        );
        if (
          !Array.isArray(proposals) ||
          proposals.length > (w.policy.maximumCandidates ?? 3)
        )
          fail("proposal_limit", "Invalid/oversized proposal batch.");
        const ids = [...d.candidateIds];
        for (const proposal of proposals) {
          const proposalKey = rejectionProposalKey(proposal);
          if (ledgerBlocks(rejections, proposalKey)) continue;
          validateChange(proposal, w.policy.changeSchema);
          const candidate = await this.loop.createCandidate({
            id: `candidate_${hash({ runId: rid, proposal })}`,
            target: w.policy.target,
            baseline: d.baseline,
            proposedChange: proposal,
            evidence: {
              decisionKey: d.decisionKey,
              datasetHash: hash(d.dataset),
              proposalKey,
            },
            risk: "low",
            metadata: { runId: rid, policyVersion: w.policy.version },
          });
          validateChange(candidate.proposedChange, w.policy.changeSchema);
          if (
            hash(candidate.baseline) !== hash(d.baseline) ||
            hash(candidate.target) !== hash(w.policy.target) ||
            storedProposalKey(candidate.evidence) !== proposalKey
          )
            fail("integrity_error", "Sanitizer changed candidate identity.");
          if (!ids.includes(candidate.id)) ids.push(candidate.id);
          if (ids.length > (w.policy.maximumCandidates ?? 3))
            fail("proposal_limit", "Too many candidates.");
        }
        const calls = ordinal + 1,
          done =
            ids.length > 0 || calls >= (w.policy.maximumProposalCalls ?? 3);
        run = await this.save(rid, owner, {
          proposalCalls: calls,
          candidateIds: ids,
          state: done
            ? ids.length
              ? mode === "recommend"
                ? "completed"
                : "evaluating"
              : "no_improvement"
            : "proposing",
          reason:
            mode === "recommend"
              ? "recommendations_only"
              : ids.length
                ? "proposals_ready"
                : "no_proposal",
        });
      } else if (d.state === "evaluating") {
        const comparisons = { ...d.comparisons };
        for (const cid of d.candidateIds) {
          if (comparisons[cid]) continue;
          const candidate = (await this.loop.getCandidate(cid))!;
          const report = await this.evaluatePartition(
            run,
            owner,
            cid,
            "validation",
            signal2,
          );
          if (!report)
            return {
              runId: rid,
              state: "evaluating",
              reason: "evaluation_batch_saved",
              candidateIds: d.candidateIds,
              budget: await this.budget(w),
            };
          compare(report, d.dataset.validation, w.policy);
          comparisons[cid] = report;
          run = await this.save(rid, owner, {
            comparisons,
            reason: "validation_recorded",
          });
        }
        const judged = d.candidateIds.map((cid) => ({
          cid,
          gate: compare(comparisons[cid]!, d.dataset.validation, w.policy),
        }));
        const ranked = judged
          .filter((row) => row.gate.passed)
          .sort(
            (a, b) =>
              b.gate.improvement - a.gate.improvement ||
              comparisons[a.cid]!.estimatedServingCost -
                comparisons[b.cid]!.estimatedServingCost ||
              a.cid.localeCompare(b.cid),
          );
        const waiting = judged.find((row) => row.gate.outcome === "insufficient");
        const rejectedEdits = await this.rejectionEdits(w, judged);
        if (ranked.length)
          run = await this.save(rid, owner, {
            selectedId: ranked[0]!.cid,
            state: "selected",
            reason: "winner_selected",
            ...(rejectedEdits.length ? { rejectedEdits } : {}),
          });
        else if (waiting)
          run = await this.save(rid, owner, {
            state: "waiting_for_evidence",
            reason: "insufficient_decisive",
            acceptance: acceptanceRecord(
              "validation",
              waiting.cid,
              waiting.gate,
              w.policy,
            ),
            ...(rejectedEdits.length ? { rejectedEdits } : {}),
          });
        else
          run = await this.save(rid, owner, {
            state: "no_improvement",
            reason: judged.some((row) => row.gate.marginBlocked)
              ? "below_minimum_improvement"
              : "validation_failed",
            ...(rejectedEdits.length ? { rejectedEdits } : {}),
          });
      } else if (d.state === "selected") {
        const cid = d.selectedId!,
          candidate = (await this.loop.getCandidate(cid))!;
        const audit = await this.evaluatePartition(
          run,
          owner,
          cid,
          "audit",
          signal2,
        );
        if (!audit)
          return {
            runId: rid,
            state: "selected",
            reason: "audit_batch_saved",
            candidateIds: d.candidateIds,
            budget: await this.budget(w),
          };
        const gates = compare(audit, d.dataset.audit, w.policy, true);
        const auditMetrics = {
          ...audit.metrics,
          improvement: gates.improvement,
          ...(typeof gates.lower === "number" ? { lowerBound: gates.lower } : {}),
          sampleCount: gates.sampleCount,
          ...(typeof gates.decisive === "number" ? { decisiveItems: gates.decisive } : {}),
          ...(typeof gates.required === "number" ? { requiredDecisive: gates.required } : {}),
        };
        if (candidate.status === "proposed")
          await this.loop.evaluateCandidate(
            cid,
            {
              evaluator: workflowId,
              version: w.evaluatorVersion,
              datasetHash: hash(d.dataset.audit),
              signal: signal2,
            },
            () => ({
              passed: gates.passed,
              metrics: auditMetrics,
              notes: auditEvaluationNotes(w.policy, gates),
              ...(gates.outcome === "insufficient"
                ? { outcome: "insufficient" as const, reason: "insufficient_decisive" }
                : {}),
            }),
          );
        const audited = (await this.loop.getCandidate(cid))!;
        const auditEvaluation = audited.evaluations.at(-1);
        if (
          !["evaluated", "approved"].includes(audited.status) ||
          !auditEvaluation ||
          auditEvaluation.evaluator !== workflowId ||
          auditEvaluation.version !== w.evaluatorVersion ||
          auditEvaluation.datasetHash !== hash(d.dataset.audit) ||
          auditEvaluation.baselineHash !== hash(d.baseline) ||
          auditEvaluation.passed !== gates.passed ||
          hash(auditEvaluation.metrics) !== hash(auditMetrics)
        )
          fail(
            "audit_evaluation_conflict",
            "The current evaluation is not this frozen audit. Human changes are not overwritten.",
          );
        run = await this.save(rid, owner, {
          audit,
          auditEvaluationId: auditEvaluation.id,
        });
        if (gates.outcome === "insufficient")
          run = await this.save(rid, owner, {
            audit,
            state: "waiting_for_evidence",
            reason: "insufficient_decisive",
            acceptance: acceptanceRecord("audit", cid, gates, w.policy),
          });
        else if (!gates.passed) {
          const rejectedEdits = [
            ...(d.rejectedEdits ?? []),
            ...(await this.rejectionEdits(w, [{ cid, gate: gates }])),
          ];
          run = await this.save(rid, owner, {
            audit,
            state: "no_improvement",
            reason: gates.marginBlocked ? "below_minimum_improvement" : "audit_failed",
            ...(rejectedEdits.length ? { rejectedEdits } : {}),
          });
        }
        else if (mode !== "autonomous")
          run = await this.save(rid, owner, {
            audit,
            state: "completed",
            reason: "experiment_only",
          });
        else if (w.policy.objective.retention) {
          const retention = promotionRetention(
            w.policy,
            audit.cases,
            (await this.retentionLedger(w)).bestEver,
          );
          if (retention.outcome === "retention_regression") {
            run = await this.save(rid, owner, {
              audit,
              retention,
              state: "no_improvement",
              reason: "retention_regression",
            });
          } else if (retention.outcome === "insufficient") {
            run = await this.save(rid, owner, {
              audit,
              retention,
              state: "waiting_for_evidence",
              reason: "insufficient_decisive",
            });
          } else {
            run = await this.deployPassedAudit(rid, owner, w, audit, signal2, retention);
          }
        } else {
          run = await this.deployPassedAudit(rid, owner, w, audit, signal2);
        }
      } else if (
        (["deploying", "rolling_back", "reconciliation_required"].includes(
          d.state,
        ) ||
          (d.state === "paused" && d.operation === "apply")) &&
        !d.pendingPromotion
      ) {
        const attemptId = d.attemptId!,
          cid = d.selectedId!;
        const existing = await this.loop.store.transaction(
          this.loop.namespace,
          (tx) => this.loop.read(tx, "attempts", attemptId),
        );
        let attempt;
        if (existing)
          attempt = await this.loop.reconcileAttempt(
            attemptId,
            w.deployment,
            signal2,
          );
        else {
          if (
            d.operation === "apply" &&
            (this.options.selfImproving !== true ||
              mode !== "autonomous" ||
              lock.paused ||
              improvementWorkDisabled())
          )
            return {
              ...(await idle("self_improvement_disabled", "paused")),
              runId: rid,
              candidateIds: d.candidateIds,
            };
          const current = await this.plain(w, (c) => w.artifact(c), signal2);
          if (d.operation === "apply" && improvementWorkDisabled()) {
            await this.save(
              rid,
              owner,
              { state: "paused", reason: "self_improvement_disabled" },
              true,
            );
            return {
              ...(await idle("self_improvement_disabled", "paused")),
              runId: rid,
              candidateIds: d.candidateIds,
            };
          }
          this.baseline(current);
          if (d.operation === "apply" && hash(current) !== hash(d.baseline))
            fail("stale_baseline", "Target changed before dispatch.");
          if (
            d.operation === "rollback" &&
            (current.artifactVersion !== d.artifactVersion ||
              current.configurationHash !== d.observationConfigurationHash)
          )
            fail(
              "out_of_band_change",
              "Will not roll back an unrelated configuration.",
            );
          if (d.operation === "apply" && d.state === "paused")
            await this.save(rid, owner, { state: "deploying" }, true);
          // Check durable authorization immediately before the adapter dispatch, after
          // the core has persisted its attempt. Failed authorization is inspect-only.
          const adapter = {
            inspect: w.deployment.inspect.bind(w.deployment),
            rollback: w.deployment.rollback.bind(w.deployment),
            apply: async (
              request: import("./contracts.js").DeploymentRequest,
            ) => {
              await this.loop.store.transaction(this.loop.namespace, (tx) =>
                this.owned(tx, rid, owner),
              );
              return w.deployment.apply(request);
            },
          };
          attempt =
            d.operation === "rollback"
              ? await this.loop.rollbackCandidate(cid, {
                  adapter,
                  attemptId,
                  signal: signal2,
                  expectedArtifactVersion: d.artifactVersion!,
                })
              : await this.loop.deployCandidate(cid, {
                  adapter,
                  attemptId,
                  signal: signal2,
                  expectedArtifactVersion: d.baseline.artifactVersion,
                  authorization: { runId: rid, leaseOwner: owner },
                });
        }
        if (attempt.status === "pending")
          run = await this.save(
            rid,
            owner,
            { state: "reconciliation_required", reason: "deployment_unknown" },
            true,
          );
        else if (attempt.status === "not_applied")
          run = await this.save(
            rid,
            owner,
            {
              state:
                d.operation === "rollback"
                  ? "reconciliation_required"
                  : "failed",
              reason: "operation_fenced_not_applied",
            },
            true,
          );
        else if (d.operation === "rollback")
          run = await this.save(
            rid,
            owner,
            {
              state: "rolled_back",
              reason: "previous_version_restored",
              cause: rollbackCause(d.reason),
            },
            true,
          );
        else {
          const actual = await this.plain(w, (c) => w.artifact(c), signal2);
          this.baseline(actual);
          if (
            actual.artifactVersion !== attempt.receipt!.artifactVersion ||
            actual.configurationHash !== d.baseline.configurationHash
          )
            fail(
              "out_of_band_change",
              "Applied version or pinned execution context changed.",
            );
          run = await this.save(
            rid,
            owner,
            {
              state: "observing",
              reason: "deployment_is_not_improvement",
              artifactVersion: attempt.receipt!.artifactVersion!,
              observationConfigurationHash: actual.configurationHash,
              deployedAt: attempt.updatedAt,
            },
            true,
          );
        }
      } else if (d.state === "observing" || d.pendingPromotion) {
        const actual = await this.plain(w, (c) => w.artifact(c), signal2);
        this.baseline(actual);
        if (
          actual.artifactVersion !== d.artifactVersion ||
          actual.configurationHash !== d.observationConfigurationHash
        )
          fail(
            "out_of_band_change",
            "Serving configuration changed during observation.",
          );
        const promotion = await this.loop.store.transaction(
          this.loop.namespace,
          (tx) => this.read(tx, "operations", `${rid}:promote`),
        );
        if (promotion) {
          const status = await this.plain(
            w,
            (c) =>
              w.rollout!.inspect(
                {
                  operationId: `${rid}:promote`,
                  artifactVersion: d.artifactVersion!,
                },
                c,
              ),
            signal2,
          );
          enumeration(
            status,
            ["promoted", "unknown", "not_applied"],
            "promotion inspection",
          );
          run = await this.save(
            rid,
            owner,
            status === "promoted"
              ? {
                  state: "completed",
                  reason: "canary_promoted",
                  pendingPromotion: false,
                }
              : status === "not_applied"
                ? {
                    state: "rolling_back",
                    operation: "rollback",
                    attemptId: `${rid}:rollback`,
                    reason: "promotion_fenced_withdraw",
                    pendingPromotion: false,
                  }
                : {
                    state: "reconciliation_required",
                    reason: "promotion_requires_reconciliation",
                    pendingPromotion: true,
                  },
            true,
          );
          return {
            runId: rid,
            state: run.data.state,
            reason: run.data.reason,
            candidateIds: d.candidateIds,
            budget: await this.budget(w),
          };
        }
        if (d.pendingPromotion) {
          run = await this.save(
            rid,
            owner,
            {
              state: "observing",
              pendingPromotion: false,
              reason: "promotion_not_dispatched",
            },
            true,
          );
          return {
            runId: rid,
            state: run.data.state,
            reason: run.data.reason,
            candidateIds: d.candidateIds,
            budget: await this.budget(w),
          };
        }
        if (
          Date.parse(this.loop.now()) >=
          Date.parse(d.deployedAt!) + w.policy.observation.timeoutMs
        ) {
          run = await this.save(
            rid,
            owner,
            {
              state: "rolling_back",
              operation: "rollback",
              attemptId: `${rid}:rollback`,
              reason: "observation_timeout",
            },
            true,
          );
        } else {
          const observed = await this.operation(
            run,
            owner,
            `observe:${run.revision}`,
            (c) =>
              w.observe(
                {
                  runId: rid,
                  artifactVersion: d.artifactVersion!,
                  baseline: d.baseline,
                  deployedAt: d.deployedAt!,
                },
                c,
              ),
            signal2,
            true,
          );
          this.validateObservation(observed, run, w);
          if (w.policy.rollout.mode === "canary")
            run = await this.save(
              rid,
              owner,
              { assignmentHash: observed.assignmentHash! },
              true,
            );
          const oid = `${rid}:observation:${run.revision}`;
          await this.loop.store.transaction(this.loop.namespace, async (tx) => {
            await this.owned(tx, rid, owner, true);
            if (!(await this.read(tx, "observations", oid)))
              await this.put(tx, "observations", oid, observed);
          });
          const enough =
            observed.complete &&
            observed.unitIds.length >= w.policy.observation.minimumUnits &&
            Date.parse(observed.endedAt) - Date.parse(d.deployedAt!) >=
              w.policy.observation.minimumDurationMs;
          const passed = passesGates(
            observed.metrics,
            w.policy.observation.guardrails,
          );
          if (
            !passed &&
            observed.complete &&
            observed.unitIds.length >= w.policy.observation.minimumUnits
          )
            run = await this.save(
              rid,
              owner,
              {
                state: "rolling_back",
                operation: "rollback",
                attemptId: `${rid}:rollback`,
                reason: "production_guardrail_failed",
                lastObservationId: oid,
              },
              true,
            );
          else if (enough && passed) {
            if (w.policy.rollout.mode === "canary") {
              if (
                observed.improvementLowerBound! <=
                w.policy.objective.minimumImprovement
              ) {
                await this.save(
                  rid,
                  owner,
                  { reason: "canary_not_superior", lastObservationId: oid },
                  true,
                );
                return {
                  ...(await idle("canary_not_superior", "observing")),
                  runId: rid,
                  candidateIds: d.candidateIds,
                };
              }
              if (
                lock.paused ||
                this.options.selfImproving !== true ||
                mode !== "autonomous" ||
                improvementWorkDisabled()
              )
                return {
                  ...(await idle("promotion_paused", "paused")),
                  runId: rid,
                  candidateIds: d.candidateIds,
                };
              run = await this.save(rid, owner, {
                pendingPromotion: true,
                reason: "promotion_dispatch_pending",
                lastObservationId: oid,
              });
              await this.operation(
                run,
                owner,
                "promote",
                async (c) => {
                  await w.rollout!.promote(
                    {
                      operationId: c.operationId,
                      artifactVersion: d.artifactVersion!,
                      baseline: d.baseline,
                    },
                    c,
                  );
                  return true;
                },
                signal2,
              );
            }
            run = await this.save(
              rid,
              owner,
              {
                state: "completed",
                reason:
                  w.policy.rollout.mode === "immediate"
                    ? "offline_pass_and_production_limits_met_not_causal_proof"
                    : "canary_promoted",
                lastObservationId: oid,
              },
              true,
            );
          } else
            run = await this.save(
              rid,
              owner,
              {
                reason: "waiting_for_mature_outcomes",
                lastObservationId: oid,
                nextEligibleAt: plus(
                  this.loop.now(),
                  Math.min(60000, w.policy.observation.timeoutMs),
                ),
              },
              true,
            );
        }
      }
    } catch (error) {
      const rawCode = (error as { code?: unknown }).code,
        code =
          typeof rawCode === "string"
            ? rawCode
            : signal2.aborted
              ? "cancelled"
              : "callback_failed";
      const detail = failureDetailFrom(error);
      if (code === "run_busy")
        return {
          ...(await idle(code)),
          runId: rid,
          candidateIds: run?.data.candidateIds ?? [],
          ...(detail ? { detail } : {}),
        };
      if (code === "timeout" && (await this.recordStepTimeout(rid, owner))) {
        // Retry or terminal timed_out. Not a consecutive-failure strike.
      } else if (code !== "lease_lost") {
        const current = await this.getRun(rid);
        if (current?.data.leaseOwner === owner) {
          const recovery =
            current.data.pendingPromotion ||
            ["deploying", "rolling_back", "reconciliation_required"].includes(
              current.data.state,
            );
          const pause = [
            "paused",
            "policy_changed",
            "budget_cap",
            "daily_run_cap",
            "invalid_state",
            "cap_conflict",
          ].includes(code);
          // Observation failure must never restart the deployment/observation clock.
          run = await this.save(
            rid,
            owner,
            {
              state: recovery
                ? "reconciliation_required"
                : pause || current.data.state === "observing"
                  ? current.data.state
                  : "failed",
              reason: code,
              ...(detail ? { detail } : {}),
            },
            true,
          ).catch(() => current);
          if (run && this.undecided(run))
            await this.retireUndecided(run.data.candidateIds, run.data.reason);
        }
      }
    } finally {
      await this.loop.store.transaction(this.loop.namespace, async (tx) => {
        const r = await this.read(tx, "runs", rid);
        if (r?.data.leaseOwner === owner)
          await this.put(tx, "runs", rid, {
            ...r.data,
            leaseOwner: null,
            leaseUntil: this.loop.now(),
          });
      });
    }
    run = await this.getRun(rid);
    return {
      runId: rid,
      state: run!.data.state,
      reason: run!.data.reason,
      candidateIds: run!.data.candidateIds,
      budget: await this.budget(w),
      ...(run!.data.nextEligibleAt
        ? { nextEligibleAt: run!.data.nextEligibleAt }
        : {}),
      ...(run!.data.detail ? { detail: safeDetail(run!.data.detail) } : {}),
      ...(run!.data.cause ? { cause: run!.data.cause } : {}),
    };
  }
  private async evaluatePartition(
    run: ImprovementRun,
    owner: string,
    cid: string,
    partition: "validation" | "audit",
    signal: AbortSignal,
  ): Promise<Comparison | undefined> {
    const w = this.workflow(run.data.workflowId);
    const candidate = (await this.loop.getCandidate(cid))!;
    const key = `${partition}:${cid}`;
    const input = {
      baseline: run.data.baseline,
      change: candidate.proposedChange,
      examples: clone(run.data.dataset[partition]),
      partition,
    };
    if (!w.evaluateBatch) {
      if (partition === "audit") await this.consumeAudit(run, owner, input.examples);
      return this.operation(
        run,
        owner,
        key,
        (c) => w.evaluate(input, c),
        signal,
      );
    }
    const batches = run.data.evaluationBatches?.[key] ?? [];
    const size = w.evaluationBatchSize ?? 4;
    const offset = batches.length * size;
    if (offset < input.examples.length) {
      const slice = input.examples.slice(offset, offset + size);
      if (partition === "audit") await this.consumeAudit(run, owner, slice);
      const result = await this.operation(
        run,
        owner,
        `${key}:batch:${offset}`,
        (c) =>
          w.evaluateBatch!(
            {
              ...input,
              offset,
              examples: slice,
            },
            c,
          ),
        signal,
      );
      json(result, 1024 * 1024);
      await this.save(run.id, owner, {
        evaluationBatches: {
          ...run.data.evaluationBatches,
          [key]: [...batches, result],
        },
        reason: `${partition}_batch_saved`,
      });
      return undefined;
    }
    if (partition === "audit") await this.consumeAudit(run, owner, input.examples);
    return this.operation(
      run,
      owner,
      key,
      (c) => w.evaluate({ ...input, batchResults: clone(batches) }, c),
      signal,
    );
  }
  private validateObservation(
    o: Observation,
    run: ImprovementRun,
    w: ImprovementWorkflow,
  ) {
    json(o, 16 * 1024 * 1024);
    this.baseline(o);
    timestamp(o.startedAt, "observation start");
    timestamp(o.endedAt, "observation end");
    if (
      o.artifactVersion !== run.data.artifactVersion ||
      o.configurationHash !== run.data.observationConfigurationHash ||
      Date.parse(o.startedAt) !== Date.parse(run.data.deployedAt!) ||
      Date.parse(o.endedAt) > Date.parse(this.loop.now()) ||
      Date.parse(o.endedAt) < Date.parse(o.startedAt)
    )
      fail("invalid_observation", "Observation identity/window mismatch.");
    if (
      typeof o.complete !== "boolean" ||
      !Array.isArray(o.unitIds) ||
      new Set(o.unitIds).size !== o.unitIds.length
    )
      fail("invalid_observation", "Invalid observation units.");
    o.unitIds.forEach((s) => nonempty(s, "observation unit"));
    passesGates(o.metrics, w.policy.observation.guardrails);
    if (w.policy.rollout.mode === "canary") {
      if (o.controlVersion !== run.data.baseline.artifactVersion)
        fail("invalid_observation", "Canary control mismatch.");
      nonempty(o.assignmentHash, "assignmentHash");
      if (
        typeof o.improvementLowerBound !== "number" ||
        !Number.isFinite(o.improvementLowerBound)
      )
        fail("invalid_observation", "Canary uncertainty bound required.");
      if (
        run.data.assignmentHash &&
        o.assignmentHash !== run.data.assignmentHash
      )
        fail("invalid_observation", "Cohort assignment definition changed.");
      const width = w.policy.objective.range[1] - w.policy.objective.range[0];
      if (o.improvementLowerBound! < -width || o.improvementLowerBound! > width)
        fail("invalid_observation", "Canary bound outside objective range.");
      if (
        !Array.isArray(o.controlUnitIds) ||
        new Set(o.controlUnitIds).size !== o.controlUnitIds.length ||
        (o.complete &&
          o.controlUnitIds.length < w.policy.observation.minimumUnits)
      )
        fail(
          "invalid_observation",
          "Independent mature control units required.",
        );
      const candidateUnits = new Set(o.unitIds);
      o.controlUnitIds.forEach((unit) => {
        nonempty(unit, "control unit");
        if (candidateUnits.has(unit))
          fail("invalid_observation", "Canary/control units overlap.");
      });
    }
  }
  private async deployPassedAudit(
    rid: string,
    owner: string,
    w: ImprovementWorkflow,
    audit: Comparison,
    signal: AbortSignal,
    retention?: RetentionDecision,
  ) {
    const currentRun = (await this.getRun(rid))!;
    const current = await this.plain(w, (c) => w.artifact(c), signal);
    this.baseline(current);
    if (hash(current) !== hash(currentRun.data.baseline))
      fail("stale_baseline", "Serving baseline changed.");
    await this.loop.store.transaction(this.loop.namespace, async (tx) => {
      await this.owned(tx, rid, owner);
      const opId = `${rid}:deployment_budget`;
      if (!(await this.read(tx, "operations", opId))) {
        await this.reserve(tx, w, 0, 0, 1);
        await this.put(tx, "operations", opId, {
          status: "completed",
          result: true,
        });
      }
    });
    const cid = currentRun.data.selectedId!;
    const evaluated = (await this.loop.getCandidate(cid))!;
    if (evaluated.status === "evaluated")
      await this.loop.approveCandidate(cid, {
        actor: "loopiter/autonomous",
        evaluationId: currentRun.data.auditEvaluationId!,
        authorization: { runId: rid, leaseOwner: owner },
      });
    return this.save(rid, owner, {
      audit,
      ...(retention ? { retention } : {}),
      state: "deploying",
      reason: "audit_passed",
      attemptId: `${rid}:apply`,
      operation: "apply",
    });
  }
  private async rejectionLedger(w: ImprovementWorkflow): Promise<RejectionLedger> {
    const row = await this.loop.store.transaction(this.loop.namespace, (tx) =>
      this.read(tx, "coordination", this.targetKey(w)),
    );
    try {
      return loadRejectionLedger(row?.data.rejections);
    } catch (error) {
      fail(
        "invalid_rejection",
        error instanceof Error ? error.message : "Invalid rejection ledger.",
      );
    }
  }
  private async rejectionEdits(
    w: ImprovementWorkflow,
    rows: readonly {
      cid: string;
      gate: {
        outcome: string;
        reason: string;
        improvement: number;
        lower: number | null;
        upper: number | null;
        decisive: number | null;
        required: number | null;
        regressions: number | null;
        sampleCount: number;
      };
    }[],
  ): Promise<RejectedEdit[]> {
    if (w.policy.objective.acceptance !== "confidence") return [];
    const includeSummary = w.policy.objective.rejectionSummary === true;
    const secrets = includeSummary ? rejectionSecretsFor(w) : [];
    const edits: RejectedEdit[] = [];
    for (const row of rows) {
      if (row.gate.outcome !== "rejected" || !isRejectionReason(row.gate.reason)) continue;
      const candidate = await this.loop.getCandidate(row.cid);
      if (!candidate) continue;
      const proposalKey =
        storedProposalKey(candidate.evidence) ?? rejectionProposalKey(candidate.proposedChange);
      edits.push(
        rejectionEdit({
          ...(includeSummary ? { proposal: candidate.proposedChange, secrets } : {}),
          proposalKey,
          includeSummary,
          reason: row.gate.reason,
          effect: row.gate.improvement,
          lower: row.gate.lower,
          upper: row.gate.upper,
          decisive: row.gate.decisive,
          required: row.gate.required,
          regressions: row.gate.regressions,
          itemCount: row.gate.sampleCount,
        }),
      );
    }
    return edits;
  }
  private async retentionLedger(w: ImprovementWorkflow): Promise<RetentionLedger> {
    const row = await this.loop.store.transaction(this.loop.namespace, (tx) =>
      this.read(tx, "coordination", this.targetKey(w)),
    );
    try {
      return loadRetentionLedger(row?.data.retention);
    } catch (error) {
      fail(
        "invalid_retention",
        error instanceof Error ? error.message : "Invalid retention ledger.",
      );
    }
  }
}

function harnessSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return [env.AZURE_OPENAI_API_KEY, env.OPENAI_API_KEY].filter(
    (value): value is string => typeof value === "string" && value.length >= 4,
  );
}

function rejectionSecretsFor(w: ImprovementWorkflow): readonly string[] {
  if (w.rejectionSecrets) return w.rejectionSecrets();
  const seen = new Set<string>();
  const secrets: string[] = [];
  for (const value of [...harnessSecretValues(), ...(w.taskCredentials?.() ?? [])]) {
    if (value.length < 4 || seen.has(value)) continue;
    seen.add(value);
    secrets.push(value);
  }
  return secrets;
}

function storedProposalKey(evidence: JsonValue): string | null {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return null;
  const key = (evidence as { proposalKey?: unknown }).proposalKey;
  return typeof key === "string" ? key : null;
}

function rejectedLedger(data: ImprovementRunData, stored: unknown): RejectionLedger | undefined {
  const edits = data.rejectedEdits;
  if (!edits?.length) return undefined;
  let ledger = loadRejectionLedger(stored);
  for (const edit of edits) ledger = rememberRejection(ledger, edit);
  return ledger;
}

function retainedLedger(
  w: ImprovementWorkflow,
  data: ImprovementRunData,
  stored: unknown,
): RetentionLedger | undefined {
  const retention = data.retention;
  if (!w.policy.objective.retention || !retention || !data.selectedId || !data.audit)
    return undefined;
  const finished =
    data.state === "completed" &&
    data.reason !== "experiment_only" &&
    (retention.outcome === "pass" || retention.outcome === "not_measured");
  const blocked =
    data.reason === "retention_regression" ||
    (data.state === "waiting_for_evidence" && retention.outcome === "insufficient");
  if (!finished && !blocked) return undefined;
  let ledger = rememberRetentionDecision(loadRetentionLedger(stored), {
    ...retention,
    candidateId: data.selectedId,
  });
  if (finished) {
    ledger = {
      ...ledger,
      bestEver: nextBestEver({
        current: ledger.bestEver,
        candidateId: data.selectedId,
        items: data.audit.cases.map((row) => ({ id: row.id, score: row.candidate })),
        direction: w.policy.objective.direction,
      }),
    };
  }
  return ledger;
}
