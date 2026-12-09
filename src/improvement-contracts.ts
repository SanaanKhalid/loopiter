import type { RejectedEdit, RejectionLedger, RetentionDecision } from "./acceptance-gate.js";
import type {
  ArtifactBaseline,
  CandidateTarget,
  DeploymentAdapter,
  JsonValue,
  JsonObject,
  RecordBase,
} from "./contracts.js";
import type { EvalLock } from "./eval-lock.js";

export type ImprovementMode =
  | "observe"
  | "recommend"
  | "experiment"
  | "autonomous";
export type RunState =
  | "waiting_for_evidence"
  | "proposing"
  | "evaluating"
  | "selected"
  | "deploying"
  | "observing"
  | "completed"
  | "no_improvement"
  | "paused"
  | "failed"
  | "timed_out"
  | "reconciliation_required"
  | "rolling_back"
  | "rolled_back";
/** Deliberately bounded JSON-schema subset; unknown schema keywords fail closed. */
export interface ChangeSchema {
  type: "object" | "string" | "number" | "boolean";
  properties?: Record<string, ChangeSchema>;
  required?: string[];
  additionalProperties?: false;
  enum?: JsonValue[];
  minimum?: number;
  maximum?: number;
  maxLength?: number;
}
export interface MetricGate {
  metric: string;
  comparator: "gte" | "lte";
  value: number;
}
export interface AutonomyPolicy {
  version: string;
  target: CandidateTarget;
  changeSchema: ChangeSchema;
  objective: {
    metric: string;
    direction: "maximize" | "minimize";
    minimumImprovement: number;
    range: [number, number];
    alpha: number;
    /** `confidence` replaces the fixed margin with a paired bootstrap lower bound. */
    acceptance?: "confidence";
    /** Lower bound must be strictly above this. Default 0 when acceptance is confidence. */
    minimumEffect?: number;
    /** Two-sided interval level. Default 0.90 when acceptance is confidence. */
    confidence?: number;
    bootstrapSamples?: number;
    bootstrapSeed?: number;
    /** Extra item-count guard. 0 leaves it off. */
    minimumItems?: number;
    /**
     * Decisive items (scores differ) required on a validation check.
     * Confidence policies default this to `minimumDecisiveFloor`.
     */
    minimumValidationDecisive?: number;
    /** Decisive items required on an audit check. Same default as validation. */
    minimumAuditDecisive?: number;
    /**
     * `sign_test` uses the decisive minimum as a flat count.
     * `headroom` caps it at the items the incumbent has not solved, which
     * cannot exceed the split size. The sign-test count stays the ceiling.
     * Omitted means `sign_test`. Only valid with confidence acceptance.
     */
    decisiveFloor?: "sign_test" | "headroom";
    /**
     * Reject a candidate that makes more than this many solved items worse.
     * Solved is the far end of `range` in the objective direction.
     * Omitted leaves the guard off. Only valid with confidence acceptance.
     */
    maxRegressions?: number;
    /**
     * Store a code-point-capped excerpt of each rejected proposal.
     * Off when omitted. The controller redacts that excerpt with the same
     * rules as other trace text. Only valid with confidence acceptance.
     */
    rejectionSummary?: boolean;
    /**
     * Re-score the incumbent on the named splits and raise the bar to the
     * observed run-to-run noise. Omitted means the check does not run.
     * Only valid with confidence acceptance.
     */
    noiseFloor?: { validation?: boolean; audit?: boolean };
    /**
     * Block a promotion whose control scores regress past the best-ever
     * record by more than `margin`, at the gate's paired bootstrap.
     * Omitted leaves the check off. Only valid with confidence acceptance.
     */
    retention?: { margin: number; confidence?: number };
  };
  guardrails: MetricGate[];
  trustedSources: string[];
  minimumNewUnits: number;
  minimumValidationUnits: number;
  minimumAuditUnits: number;
  outcomeMaturityMs: number;
  maximumRows: number;
  daily: { modelRequests: number; tokens: number; deployments: number };
  /** Optional currency and run limits. Absent means those limits are off. */
  caps?: {
    monthlyBudget?: number;
    callCost?: number;
    runsPerDay?: number;
  };
  callbackReservation: { modelRequests: number; tokens: number };
  cooldownMs: number;
  rollout: { mode: "immediate" | "canary" };
  observation: {
    minimumDurationMs: number;
    timeoutMs: number;
    minimumUnits: number;
    guardrails: MetricGate[];
    onTimeout: "rollback";
    onFailure: "rollback";
  };
  onInsufficientEvidence: "wait";
  onUncertainDeployment: "reconcile";
  maximumCandidates?: number;
  maximumProposalCalls?: number;
  /** Stop proposing after this many consecutive failed cycles. Resume is administrative. */
  maximumConsecutiveFailures?: number;
  /** Optional trusted application statistical method; absent uses paired Hoeffding. */
  auditMethod?: { name: string; version: string };
}
export interface DatasetRow {
  id: string;
  episodeId: string;
  entityId: string;
  occurredAt: string;
  observedAt: string;
  source: string;
  input: JsonValue;
  label: JsonValue;
}
export interface DatasetSnapshot {
  version: string;
  optimization: DatasetRow[];
  validation: DatasetRow[];
  audit: DatasetRow[];
}
export interface EvaluationCase {
  id: string;
  baseline: number;
  candidate: number;
  /** Second incumbent score. Required on every case when that split's noise floor is on. */
  baselineRepeat?: number;
}
export interface Comparison {
  cases: EvaluationCase[];
  metrics: Record<string, number>;
  estimatedServingCost: number;
  uncertainty?: {
    method: string;
    version: string;
    lowerBound: number;
    assumptionsValid: boolean;
  };
}
export interface Observation {
  artifactVersion: string;
  configurationHash: string;
  startedAt: string;
  endedAt: string;
  complete: boolean;
  unitIds: string[];
  metrics: Record<string, number>;
  /** Required in canary mode: externally computed, versioned randomized comparison. */
  controlVersion?: string | null;
  assignmentHash?: string;
  improvementLowerBound?: number;
  controlUnitIds?: string[];
}
export interface CallbackContext {
  operationId: string;
  signal: AbortSignal;
  /** Immutable identity, not credentials or model-written authority. */
  configuration?: Readonly<{
    workflowId: string;
    workflowVersion: string;
    policyVersion: string;
    optimizerVersion: string;
    evaluatorVersion: string;
    definitionHash: string;
  }>;
  /** Reserve before *each* provider call; return actual usage when known. */
  meter<T>(
    maximumTokens: number,
    call: () => Promise<{ value: T; tokens: number | null }>,
  ): Promise<T>;
}
export interface ImprovementWorkflow {
  id: string;
  version: string;
  optimizerVersion: string;
  evaluatorVersion: string;
  policy: AutonomyPolicy;
  dataset(context: CallbackContext): Promise<DatasetSnapshot>;
  artifact(context: CallbackContext): Promise<ArtifactBaseline>;
  propose(
    input: {
      baseline: ArtifactBaseline;
      examples: DatasetRow[];
      ordinal: number;
      previousOutcomes: { state: string; reason: string }[];
      /** Refused edits for this target. Skip a proposal whose key is already here. */
      rejections?: RejectionLedger;
    },
    context: CallbackContext,
  ): Promise<JsonValue[]>;
  /** Optional durable evaluation. One batch is executed per tick; evaluate aggregates batchResults. */
  evaluateBatch?(
    input: {
      baseline: ArtifactBaseline;
      change: JsonValue;
      examples: DatasetRow[];
      partition: "validation" | "audit";
      offset: number;
    },
    context: CallbackContext,
  ): Promise<JsonValue>;
  evaluationBatchSize?: number;
  evaluate(
    input: {
      baseline: ArtifactBaseline;
      change: JsonValue;
      examples: DatasetRow[];
      partition: "validation" | "audit";
      batchResults?: JsonValue[];
    },
    context: CallbackContext,
  ): Promise<Comparison>;
  deployment: DeploymentAdapter;
  observe(
    input: {
      runId: string;
      artifactVersion: string;
      baseline: ArtifactBaseline;
      deployedAt: string;
    },
    context: CallbackContext,
  ): Promise<Observation>;
  /**
   * Task credentials included when `rejectionSecrets` is omitted.
   * Provider keys from the environment are included with them.
   */
  taskCredentials?: () => readonly string[];
  /**
   * Secrets removed from a rejection excerpt before it is truncated.
   * Omitted uses the harness secret list plus `taskCredentials`.
   * Pattern redaction still runs either way.
   */
  rejectionSecrets?: () => readonly string[];
  /** Canary apply/rollback use deployment; promotion must retain artifact identity. */
  rollout?: {
    promote(
      input: {
        operationId: string;
        artifactVersion: string;
        baseline: ArtifactBaseline;
      },
      context: CallbackContext,
    ): Promise<void>;
    inspect(
      input: { operationId: string; artifactVersion: string },
      context: CallbackContext,
    ): Promise<"promoted" | "unknown" | "not_applied">;
  };
}
export interface ImprovementRunData {
  workflowId: string;
  definitionHash: string;
  decisionKey: string;
  state: RunState;
  reason: string;
  baseline: ArtifactBaseline;
  dataset: DatasetSnapshot;
  candidateIds: string[];
  comparisons: Record<string, Comparison>;
  evaluationBatches?: Record<string, JsonValue[]>;
  selectedId?: string;
  audit?: Comparison;
  auditEvaluationId?: string;
  deployedAt?: string;
  artifactVersion?: string;
  observationConfigurationHash?: string;
  attemptId?: string;
  operation?: "apply" | "rollback";
  proposalCalls: number;
  leaseOwner: string | null;
  leaseUntil: string;
  nextEligibleAt?: string;
  lastObservationId?: string;
  pendingPromotion?: boolean;
  previousOutcomes?: { state: string; reason: string }[];
  configuration?: CallbackContext["configuration"];
  operationIds?: string[];
  assignmentHash?: string;
  /** Pre-deployment callback timeouts already spent on this run. */
  stepTimeouts?: number;
  /** Redacted, truncated text from a failed callback. Absent on a clean tick. */
  detail?: string;
  /**
   * Why a finished rollback started. `reason` stays `previous_version_restored`.
   * Absent until that rollback completes.
   */
  cause?: string;
  /** Feedback high-water mark copied when the run starts. Promotion does not pass it. */
  feedbackSeen?: { id: string | null; recordedAt: string | null; seq: number | null };
  /**
   * Retention check recorded when a candidate would be promoted.
   * Absent when the policy omits retention. Nulls, never 0, when not measured.
   */
  retention?: RetentionDecision;
  /** Refused edits recorded on this run. Merged into the target ledger when the run ends. */
  rejectedEdits?: RejectedEdit[];
  /** Recorded when a confidence check waits instead of rejecting the candidate. */
  acceptance?: {
    split: "validation" | "audit";
    candidateId: string;
    outcome: "insufficient";
    reason: string;
    decisive: number | null;
    required: number | null;
    effect: number | null;
    lower: number | null;
    upper: number | null;
    threshold: number;
  };
}
export interface ImprovementRun extends RecordBase {
  format: 1;
  data: ImprovementRunData;
  accounting?: {
    modelRequests: number;
    chargedOrReservedTokens: number;
    deployments: number;
    outstandingOperations: string[];
  };
}
export interface TickResult {
  runId: string | null;
  state: RunState;
  reason: string;
  nextEligibleAt?: string;
  candidateIds: string[];
  budget: { modelRequests: number; tokens: number; deployments: number };
  /** Redacted, truncated callback error. Absent when this tick has no failure text. */
  detail?: string;
  /** Why a finished rollback started. Absent on every other tick. */
  cause?: string;
}
export interface ImprovementControllerOptions {
  selfImproving?: boolean;
  mode?: ImprovementMode;
  workflows: ImprovementWorkflow[];
  /**
   * When set, the loaded validation and audit rows are checked against this
   * lock after the dataset is read and before a model or evaluator call.
   * Omitted leaves the check off.
   */
  requireEvalLock?: {
    lock: EvalLock;
    /** Defaults to validation and audit. */
    splits?: readonly ("validation" | "audit")[];
  };
  /** Per-step callback deadline. `stepTimeoutMs` wins when both are set. */
  callbackTimeoutMs?: number;
  stepTimeoutMs?: number;
  tickTimeoutMs?: number;
}
export type ControllerData = JsonObject;
