import { Buffer } from "node:buffer";
import { experimentName, type ArmName } from "./constants.js";
import type { EnvClient, RequirementCheck, TaskScore } from "./env.js";
import {
  extractPython,
  observationMessage,
  plainMessages,
  taskCredentialValue,
  type ChatMessage,
  type TaskView,
} from "./messages.js";
import { redactSecrets } from "../kb-qa/live.js";
import {
  AuthStop,
  CapStop,
  resolveHarnessSecrets,
  type ChatModel,
  type ModelCallContext,
} from "./model.js";
import {
  fitText,
  STORED_TRACE_FIELD_CHARS,
  type ReflectorCheck,
  type ReflectorStep,
} from "./reflector.js";

export type EpisodeSplit = "held-out" | "train" | "validation" | "audit";
export type StopReason = "completed" | "step_cap" | "cap" | "error" | "interrupted";

export interface EpisodeResult {
  taskId: string;
  scenarioId: string;
  arm: ArmName;
  split: EpisodeSplit;
  success: boolean;
  incomplete: boolean;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  reused: boolean;
  stopReason: StopReason;
  capReason: CapStop["reason"] | null;
  error: string | null;
  runId: string;
  /** Sha256 of the prompt or playbook this row was scored with. */
  candidateHash: string;
  /** Null when this row was written before evaluator counts were stored. */
  passCount: number | null;
  failCount: number | null;
  numTests: number | null;
  difficulty: number | null;
  /** Present when evaluation finished and closing the task still reported an error. */
  closeWarning?: string;
  /** Train episodes only. The reflector reads this, not held-out rows. */
  trace?: ReflectorStep[];
  /** Train episodes only. Requirement checks from the task evaluation. */
  checks?: ReflectorCheck[];
}

export async function runEpisode(input: {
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
}): Promise<EpisodeResult> {
  const opened = await input.env.open(input.taskId, experimentName(input.runId ?? "", input.arm));
  const usage = { input: 0, output: 0, cached: 0, reasoning: 0 };
  let steps = 0;
  const trace: ReflectorStep[] = [];
  const recordTrace = input.split === "train";
  const secretSet = new Set<string>(resolveHarnessSecrets(input.secrets));
  const absorbCredentials = (values: readonly string[] | undefined) => {
    for (const value of values ?? []) {
      const credential = taskCredentialValue(value);
      if (credential) secretSet.add(credential);
    }
  };
  absorbCredentials(opened.credentials);
  const secrets = () => [...secretSet];
  let closedOnce = false;
  let closeFailure: unknown;
  const takeClose = async (): Promise<TaskScore | undefined> => {
    if (closedOnce) return undefined;
    closedOnce = true;
    let score: TaskScore | undefined;
    try {
      score = await input.env.close(opened.sessionId);
      return score;
    } catch (error) {
      closeFailure = error;
      return undefined;
    } finally {
      // A thrown close still carries the credentials read before it failed.
      absorbCredentials(score?.credentials);
      absorbCredentials(credentialsOn(closeFailure));
    }
  };
  // The trace stays raw until close, when the full credential set is known.
  // Redaction happens once, before the row is returned for persistence.
  const deliver = (episode: EpisodeResult, checks?: RequirementCheck[]): EpisodeResult => {
    const active = secrets();
    const error = episode.error ? clampError(redactStoredText(episode.error, active)) : null;
    const closeWarning = episode.closeWarning ? redactStoredText(episode.closeWarning, active) : "";
    const { closeWarning: _rawWarning, ...rest } = episode;
    const base: EpisodeResult = {
      ...rest,
      error,
      ...(closeWarning ? { closeWarning } : {}),
    };
    if (!recordTrace) return base;
    const stored = checks?.map((check) => storedCheck(check, active));
    return {
      ...base,
      trace: trace.map((step) => ({
        action: storedText(step.action, active),
        output: storedText(step.output, active),
      })),
      ...(stored ? { checks: stored } : {}),
    };
  };
  const blank = (): EpisodeResult => ({
    taskId: input.taskId,
    scenarioId: opened.scenarioId,
    arm: input.arm,
    split: input.split,
    success: false,
    incomplete: true,
    steps,
    ...usageFields(usage),
    reused: false,
    stopReason: "error",
    capReason: null,
    error: null,
    runId: input.runId ?? "",
    candidateHash: input.candidateHash ?? "",
    passCount: null,
    failCount: null,
    numTests: null,
    difficulty: null,
  });
  const infra = (error: unknown): EpisodeResult => ({
    ...blank(),
    incomplete: true,
    stopReason: input.context?.signal?.aborted ? "interrupted" : "error",
    error: error instanceof Error ? error.message : String(error),
  });
  try {
    let messages = await input.messagesFor(opened);
    let completed = false;
    while (steps < input.maxSteps && !completed) {
      if (input.context?.signal?.aborted) {
        await takeClose();
        return deliver({ ...blank(), stopReason: "interrupted" });
      }
      let reply;
      try {
        reply = await input.model.complete(messages, input.context);
      } catch (error) {
        await takeClose();
        if (error instanceof CapStop)
          return deliver({ ...blank(), stopReason: "cap", capReason: error.reason });
        if (error instanceof AuthStop) throw error;
        return deliver(infra(error));
      }
      steps += 1;
      usage.input += reply.inputTokens;
      usage.output += reply.outputTokens;
      usage.cached += reply.cachedInputTokens;
      usage.reasoning += reply.reasoningTokens;
      const code = extractPython(reply.text);
      messages = [...messages, { role: "assistant", content: reply.text }];
      const executed = await input.env.exec(opened.sessionId, code);
      completed = executed.completed;
      if (recordTrace) {
        trace.push({
          action: code.trim() ? code : reply.text,
          output: executed.output,
        });
      }
      messages = [...messages, { role: "user", content: observationMessage(executed.output) }];
    }
    const score = await takeClose();
    if (!score) return deliver(infra(closeFailure ?? new Error("close failed")));
    return deliver(
      {
        ...blank(),
        scenarioId: opened.scenarioId,
        success: score.success,
        passCount: score.passCount,
        failCount: score.failCount,
        numTests: score.numTests,
        difficulty: score.difficulty,
        incomplete: false,
        stopReason: completed ? "completed" : "step_cap",
        ...(score.closeWarning ? { closeWarning: score.closeWarning } : {}),
      },
      score.checks,
    );
  } catch (error) {
    await takeClose();
    if (error instanceof CapStop) return deliver({ ...blank(), stopReason: "cap", capReason: error.reason });
    if (error instanceof AuthStop) throw error;
    return deliver(infra(error));
  }
}

/** Same shape as the failure-detail JWT rule. Values next to ordinary words are left alone. */
const STORED_JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

const MIN_DECLARED_SECRET = 4;
/** Both newline styles count. Matches the bridge cap. */
const NEWLINE_SPLIT_LIMIT = 16;

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function percentLower(encoded: string): string {
  return encoded.replace(/%[0-9A-F]{2}/g, (token) => token.toLowerCase());
}

function codePointLength(value: string): number {
  return [...value].length;
}

/**
 * Spellings of one declared secret. Values shorter than 4 code points are left alone.
 * Includes URL encoding, lowercase percent-hex, form encoding that uses + for a
 * space, JSON escaping, base64 (standard and URL-safe, with and without padding),
 * and a copy split by one newline.
 */
export function secretSpellings(secret: string): string[] {
  const points = [...secret];
  if (points.length < MIN_DECLARED_SECRET) return [];
  const forms = new Set<string>([secret]);
  const encoded = encodeURIComponent(secret);
  const lower = percentLower(encoded);
  if (encoded !== secret) forms.add(encoded);
  if (lower !== encoded) forms.add(lower);
  if (encoded.includes("%20")) {
    forms.add(encoded.replaceAll("%20", "+"));
    forms.add(lower.replaceAll("%20", "+"));
  }
  const escaped = JSON.stringify(secret).slice(1, -1);
  if (escaped !== secret) forms.add(escaped);
  const standard = Buffer.from(secret, "utf8").toString("base64");
  const url = standard.replaceAll("+", "-").replaceAll("/", "_");
  for (const value of [standard, standard.replace(/=+$/u, ""), url, url.replace(/=+$/u, "")]) {
    if (value.length >= MIN_DECLARED_SECRET) forms.add(value);
  }
  let newlineForms = 0;
  for (const index of newlineSplitIndexes(points.length)) {
    const head = points.slice(0, index).join("");
    const tail = points.slice(index).join("");
    for (const newline of ["\n", "\r\n"]) {
      if (newlineForms >= NEWLINE_SPLIT_LIMIT) break;
      forms.add(`${head}${newline}${tail}`);
      newlineForms += 1;
    }
  }
  return [...forms];
}

/** Split points for a credential. At most half the newline-form cap, spread across the value. */
function newlineSplitIndexes(length: number): number[] {
  const count = length - 1;
  if (count <= 0) return [];
  const positions = Math.max(1, Math.floor(NEWLINE_SPLIT_LIMIT / 2));
  if (count <= positions) return Array.from({ length: count }, (_, index) => index + 1);
  if (positions === 1) return [Math.floor(length / 2)];
  const indexes: number[] = [];
  for (let step = 0; step < positions; step += 1) {
    const index = 1 + Math.round((step * (length - 2)) / (positions - 1));
    if (!indexes.includes(index)) indexes.push(index);
  }
  return indexes;
}

/** Python's IGNORECASE matches U+0130 as i. The regex flag here does not, so fold it first. */
function foldDottedI(value: string): string {
  return value.replaceAll("\u0130", "i");
}

function credentialsOn(error: unknown): readonly string[] | undefined {
  if (!error || typeof error !== "object" || !("credentials" in error)) return undefined;
  const value = (error as { credentials?: unknown }).credentials;
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function redactCaseInsensitive(text: string, secrets: readonly string[]): string {
  const ordered = [...new Set(secrets.filter((secret) => codePointLength(secret) >= MIN_DECLARED_SECRET))].sort(
    (left, right) => codePointLength(right) - codePointLength(left),
  );
  if (ordered.length === 0) return text;
  const folded = foldDottedI(text);
  const pattern = new RegExp(ordered.map((secret) => escapeRegExp(foldDottedI(secret))).join("|"), "giu");
  const matches = folded.matchAll(pattern);
  let redacted = "";
  let cursor = 0;
  for (const match of matches) {
    const start = match.index;
    if (start === undefined) continue;
    const end = start + match[0].length;
    redacted += text.slice(cursor, start) + "[redacted]";
    cursor = end;
  }
  if (cursor === 0) return text;
  return redacted + text.slice(cursor);
}

/**
 * A declared credential is removed everywhere it appears, including when the
 * value is an ordinary word. That is accepted. Case-changed copies are included.
 */
export function redactStoredText(text: string, secrets: readonly string[]): string {
  const eligible = secrets.filter((secret) => codePointLength(secret) >= MIN_DECLARED_SECRET);
  const exact = redactSecrets(text, eligible.flatMap(secretSpellings));
  return redactCaseInsensitive(exact, eligible).replace(STORED_JWT, "[redacted]");
}

function storedText(text: string, secrets: readonly string[]): string {
  return fitText(redactStoredText(text, secrets), STORED_TRACE_FIELD_CHARS);
}

function storedCheck(check: RequirementCheck, secrets: readonly string[]): ReflectorCheck {
  const label = check.label ? storedText(check.label, secrets) : "";
  return {
    requirement: storedText(check.requirement, secrets),
    passed: check.passed,
    message: storedText(check.message, secrets),
    ...(label ? { label } : {}),
  };
}

function clampError(text: string): string {
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

function usageFields(usage: { input: number; output: number; cached: number; reasoning: number }) {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    cachedInputTokens: usage.cached,
    reasoningTokens: usage.reasoning,
  };
}

export function staticMessages(system: string, extra = ""): (task: TaskView) => ChatMessage[] {
  return (task) => plainMessages(system, task, extra);
}
