import { randomUUID } from "node:crypto";
import { capturePayload, redactCapture, type CapturePolicy } from "./privacy.js";
import type {
  AiExecution,
  ArtifactVersions,
  JsonObject,
  JsonValue,
} from "../contracts.js";
import type { FeedbackLoop } from "../feedback-loop.js";

export interface ExecutionContext {
  /** A new ID for each provider call, including steps in a tool loop. */
  id?: string;
  episodeId?: string;
  entityId?: string;
  parentExecutionId?: string;
  artifacts: ArtifactVersions;
  metadata?: JsonObject;
  /** Application-selected released guidance; requires artifacts.prompt. */
  guidance?: string;
}

export interface CaptureRequest {
  integration: string;
  model: string;
  input: JsonValue;
}

export interface CaptureOptions {
  /** Optional privacy policy. Existing integrations retain their full-capture default. */
  capture?: CapturePolicy;
  loop: FeedbackLoop;
  /** Resolve per request, rather than mutating a shared client with tenant state. */
  context(
    request: CaptureRequest,
  ): ExecutionContext | Promise<ExecutionContext>;
  /** Bound stream buffering. Without a capture policy, overflow fails capture and cancels consumption. With a capture policy, overflow truncates the stored record and consumption continues. */
  maximumOutputBytes?: number;
  /** Awaited after persistence, including the initial pending record. */
  onExecution?(execution: AiExecution): void | Promise<void>;
  /** Called when a capture policy stores truncated output instead of failing the request. */
  onError?(error: unknown): void;
}

export type CaptureStatus = "completed" | "incomplete" | "cancelled" | "failed";

/** Provider values are normalized before the normal SDK sanitizer and byte limits. */
function providerValue(value: unknown, normalize: boolean): unknown {
  const ancestors = new Set<object>();
  function visit(item: unknown): unknown {
    if (item === null || typeof item === "string" || typeof item === "boolean")
      return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (item instanceof URL) return normalize ? item.href : new URL(item.href);
    if (item instanceof Uint8Array)
      return normalize
        ? { encoding: "base64", data: Buffer.from(item).toString("base64") }
        : new Uint8Array(item);
    if (typeof item !== "object" || !item || ancestors.has(item))
      throw new TypeError(
        "Captured provider payloads must be finite, acyclic JSON values.",
      );
    ancestors.add(item);
    try {
      if (Array.isArray(item)) return item.map(visit);
      if (
        Object.getPrototypeOf(item) !== Object.prototype &&
        Object.getPrototypeOf(item) !== null
      )
        throw new TypeError(
          "Unsupported provider payload object; supply plain JSON.",
        );
      const result: Record<string, unknown> = Object.create(
        normalize ? null : Object.getPrototypeOf(item),
      );
      for (const [key, entry] of Object.entries(item))
        if (entry !== undefined)
          Object.defineProperty(result, key, {
            value: visit(entry),
            enumerable: true,
            configurable: true,
            writable: true,
          });
      return result;
    } finally {
      ancestors.delete(item);
    }
  }
  return visit(value);
}

export function captureJson(value: unknown): JsonValue {
  return providerValue(value, true) as JsonValue;
}

/** Detach supported request payloads before awaiting application callbacks. */
export function captureSnapshot(value: unknown): unknown {
  return providerValue(value, false);
}

export function finishStatus(reason: unknown): CaptureStatus {
  const normalized =
    typeof reason === "object" && reason !== null
      ? (reason as { unified?: unknown }).unified
      : reason;
  return ["stop", "tool_calls", "tool-calls", "function_call"].includes(
    String(normalized),
  )
    ? "completed"
    : normalized === "error"
      ? "failed"
      : "incomplete";
}

export async function resolveContext(
  options: CaptureOptions,
  request: CaptureRequest,
) {
  // Detach mutable application configuration before any external operation.
  const context = captureJson(
    await options.context(structuredClone(request)),
  ) as unknown as ExecutionContext;
  if (!context.artifacts || typeof context.artifacts !== "object")
    throw new TypeError("Capture context requires artifact versions.");
  if (
    context.guidance !== undefined &&
    (typeof context.guidance !== "string" || !context.artifacts.prompt)
  )
    throw new TypeError(
      "Released guidance requires a string and artifacts.prompt.",
    );
  return context;
}

function recordOf(value: unknown): Record<string, JsonValue> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, JsonValue>;
}

function streamOutput(index: number) {
  return {
    index,
    content: "",
    refusal: "",
    reasoning: "",
    other: "",
    parts: new Map<number, { content: string; refusal: string; reasoning: string; other: string }>(),
    toolCalls: new Map<number, { index: number; id?: string; name?: string; arguments: string }>(),
    id: undefined as string | undefined,
    finishReason: undefined as string | undefined,
  };
}

type StreamRow = ReturnType<typeof streamOutput>;

function numericIndex(value: JsonValue | undefined): number {
  return typeof value === "number" ? value : 0;
}

const RESPONSE_TEXT: Record<string, "content" | "refusal" | "reasoning" | "other"> = {
  "response.output_text.delta": "content",
  "response.refusal.delta": "refusal",
  "response.reasoning_text.delta": "reasoning",
  "response.reasoning_summary_text.delta": "reasoning",
};

const RESPONSE_ARGUMENTS = new Set([
  "response.function_call_arguments.delta",
  "response.mcp_call_arguments.delta",
]);

function responsePart(row: StreamRow, index: number) {
  let part = row.parts.get(index);
  if (!part) {
    part = { content: "", refusal: "", reasoning: "", other: "" };
    row.parts.set(index, part);
  }
  return part;
}

function joinedField(row: StreamRow, field: "content" | "refusal" | "reasoning" | "other"): string {
  if (row.parts.size === 0) return row[field];
  return [...row.parts.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, part]) => part[field])
    .filter((text) => text.length > 0)
    .join("\n");
}

/** JSON arguments get the same key redaction as an object payload. */
function redactArguments(raw: string): JsonValue {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return raw;
  try {
    const parsed = JSON.parse(trimmed) as JsonValue;
    if (!parsed || typeof parsed !== "object") return raw;
    return redactCapture(parsed);
  } catch {
    return raw;
  }
}

/** Redacted streams keep assembled text, not the raw deltas. */
function assembleStream(events: readonly JsonValue[]): JsonValue {
  const outputs = new Map<number, ReturnType<typeof streamOutput>>();
  let usage: JsonValue | undefined;
  const ensure = (index: number) => {
    let row = outputs.get(index);
    if (!row) {
      row = streamOutput(index);
      outputs.set(index, row);
    }
    return row;
  };
  const tool = (row: ReturnType<typeof streamOutput>, index: number) => {
    let call = row.toolCalls.get(index);
    if (!call) {
      call = { index, arguments: "" };
      row.toolCalls.set(index, call);
    }
    return call;
  };
  for (const event of events) {
    const record = recordOf(event);
    if (!record) continue;
    if (recordOf(record.usage)) usage = record.usage;
    const type = typeof record.type === "string" ? record.type : "";
    if (type.startsWith("response.") && type.endsWith(".delta") && typeof record.delta === "string") {
      const row = ensure(numericIndex(record.output_index));
      if (RESPONSE_ARGUMENTS.has(type)) {
        const call = tool(row, numericIndex(record.content_index));
        call.arguments += record.delta;
        if (typeof record.item_id === "string" && !call.id) call.id = record.item_id;
      } else {
        const field = RESPONSE_TEXT[type] ?? "other";
        responsePart(row, numericIndex(record.content_index))[field] += record.delta;
      }
      continue;
    }
    const response = recordOf(record.response);
    if (type.startsWith("response.") && response) {
      if (recordOf(response.usage)) usage = response.usage;
      if (typeof response.id === "string") ensure(0).id ??= response.id;
    }
    if (!Array.isArray(record.choices)) continue;
    for (const choice of record.choices) {
      const item = recordOf(choice);
      if (!item) continue;
      const index = typeof item.index === "number" ? item.index : 0;
      const row = ensure(index);
      if (typeof record.id === "string") row.id = record.id;
      if (typeof item.finish_reason === "string") row.finishReason = item.finish_reason;
      const delta = recordOf(item.delta);
      if (!delta) continue;
      if (typeof delta.content === "string") row.content += delta.content;
      if (typeof delta.refusal === "string") row.refusal += delta.refusal;
      const legacy = recordOf(delta.function_call);
      if (legacy && typeof legacy.arguments === "string") {
        const call = tool(row, 0);
        call.arguments += legacy.arguments;
        if (typeof legacy.name === "string") call.name = (call.name ?? "") + legacy.name;
      }
      if (!Array.isArray(delta.tool_calls)) continue;
      for (const entry of delta.tool_calls) {
        const callRecord = recordOf(entry);
        if (!callRecord) continue;
        const call = tool(row, typeof callRecord.index === "number" ? callRecord.index : 0);
        if (typeof callRecord.id === "string" && !call.id) call.id = callRecord.id;
        const fn = recordOf(callRecord.function);
        if (!fn) continue;
        if (typeof fn.name === "string") call.name = (call.name ?? "") + fn.name;
        if (typeof fn.arguments === "string") call.arguments += fn.arguments;
      }
    }
  }
  const list = [...outputs.values()]
    .sort((left, right) => left.index - right.index)
    .map((row) => {
      const stored: Record<string, JsonValue> = { index: row.index };
      if (row.id) stored.id = row.id;
      if (row.finishReason) stored.finishReason = row.finishReason;
      const content = joinedField(row, "content");
      const refusal = joinedField(row, "refusal");
      const reasoning = joinedField(row, "reasoning");
      const other = joinedField(row, "other");
      stored.content = content;
      if (refusal) stored.refusal = refusal;
      if (reasoning) stored.reasoning = reasoning;
      if (other) stored.other = other;
      const calls = [...row.toolCalls.values()]
        .sort((left, right) => left.index - right.index)
        .map((call) => {
          const storedCall: Record<string, JsonValue> = { index: call.index };
          if (call.id) storedCall.id = call.id;
          if (call.name) storedCall.name = call.name;
          storedCall.arguments = redactArguments(call.arguments);
          return storedCall;
        });
      if (calls.length) stored.toolCalls = calls;
      return stored;
    });
  const stream: Record<string, JsonValue> = { outputs: list };
  if (usage) stream.usage = usage;
  return { stream };
}

function textOf(record: Record<string, JsonValue>): string {
  if (typeof record.textDelta === "string") return record.textDelta;
  if (typeof record.delta === "string") return record.delta;
  if (typeof record.text === "string") return record.text;
  return "";
}

/** AI SDK stream parts are not OpenAI events. */
function assembleAiSdk(events: readonly JsonValue[]): JsonValue {
  let content = "";
  let reasoning = "";
  let other = "";
  const tools = new Map<string, { id?: string; name?: string; arguments: string }>();
  const loose: { id?: string; name?: string; arguments: string }[] = [];
  for (const event of events) {
    const record = recordOf(event);
    if (!record) continue;
    const type = typeof record.type === "string" ? record.type : "";
    const text = textOf(record);
    if (type === "text-delta") {
      content += text;
      continue;
    }
    if (type === "reasoning-delta" || type === "reasoning") {
      reasoning += text;
      continue;
    }
    if (type === "tool-call" || type === "tool-input-delta" || type === "tool-call-delta") {
      const id = typeof record.toolCallId === "string" ? record.toolCallId : undefined;
      const name = typeof record.toolName === "string" ? record.toolName : undefined;
      let call = id ? tools.get(id) : undefined;
      if (!call) {
        call = { arguments: "", ...(id ? { id } : {}), ...(name ? { name } : {}) };
        if (id) tools.set(id, call);
        else loose.push(call);
      }
      if (name && !call.name) call.name = name;
      if (typeof record.input === "string") call.arguments += record.input;
      else if (typeof record.args === "string") call.arguments += record.args;
      else if (record.input && typeof record.input === "object")
        call.arguments = JSON.stringify(record.input);
      else if (record.args && typeof record.args === "object") call.arguments = JSON.stringify(record.args);
      else if (text && type !== "tool-call") call.arguments += text;
      continue;
    }
    if (text) other += text;
  }
  const stored: Record<string, JsonValue> = { index: 0, content };
  if (reasoning) stored.reasoning = reasoning;
  if (other) stored.other = other;
  const calls = [...tools.values(), ...loose].map((call) => {
    const storedCall: Record<string, JsonValue> = {};
    if (call.id) storedCall.id = call.id;
    if (call.name) storedCall.name = call.name;
    storedCall.arguments = redactArguments(call.arguments);
    return storedCall;
  });
  if (calls.length) stored.toolCalls = calls;
  return { stream: { outputs: [stored] } };
}

function omitPartial(value: JsonValue): JsonValue {
  const stream = recordOf(recordOf(value)?.stream);
  const outputs = Array.isArray(stream?.outputs) ? stream.outputs : [];
  const kept = outputs.map((item) => {
    const row = recordOf(item);
    const stored: Record<string, JsonValue> = {};
    if (row && typeof row.index === "number") stored.index = row.index;
    if (row && typeof row.id === "string") stored.id = row.id;
    if (row && typeof row.finishReason === "string") stored.finishReason = row.finishReason;
    return stored;
  });
  const next: Record<string, JsonValue> = { outputs: kept, truncated: true };
  if (stream && stream.usage) next.usage = stream.usage;
  return { stream: next };
}

export class CaptureSession {
  private finalization: Promise<void> | undefined;
  private bytes = 0;
  private truncated = false;
  private overflowNoted = false;
  private readonly events: JsonValue[] = [];
  private constructor(
    private readonly options: CaptureOptions,
    readonly execution: AiExecution,
    private readonly maximum: number,
  ) {}

  static async begin(
    options: CaptureOptions,
    context: ExecutionContext,
    request: CaptureRequest,
  ) {
    const maximum = options.maximumOutputBytes ?? 65536;
    if (!Number.isSafeInteger(maximum) || maximum < 1)
      throw new TypeError("maximumOutputBytes must be a positive integer.");
    const attemptId = randomUUID();
    const captured = options.capture ? capturePayload(request.input, options.capture) : undefined;
    const execution = await options.loop.recordExecution({
      ...(context.id === undefined ? {} : { id: context.id }),
      ...(context.episodeId === undefined
        ? {}
        : { episodeId: context.episodeId }),
      ...(context.entityId === undefined ? {} : { entityId: context.entityId }),
      ...(context.parentExecutionId === undefined
        ? {}
        : { parentExecutionId: context.parentExecutionId }),
      kind: "inference",
      input: captured?.value ?? request.input,
      artifacts: { ...context.artifacts, model: request.model },
      metadata: {
        ...(options.capture?.mode === "metadata-only" ? {} : options.capture ? capturePayload(context.metadata ?? {}, options.capture).value as JsonObject : context.metadata),
        loopiterCapture: {
          attemptId,
          integration: request.integration,
          status: "pending",
          ...(options.capture ? { mode: options.capture.mode, truncated: captured!.truncated, replayEligible: false } : {}),
        },
      },
    });
    const identity = execution.metadata.loopiterCapture as
      | JsonObject
      | undefined;
    if (identity?.attemptId !== attemptId || identity.status !== "pending")
      throw new Error(
        "The sanitizer must preserve loopiterCapture identity and status.",
      );
    const session = new CaptureSession(options, execution, maximum);
    try {
      await options.onExecution?.(structuredClone(execution));
    } catch (error) {
      await session.finish("failed");
      throw error;
    }
    return session;
  }

  private integrationName(): string {
    const identity = recordOf(this.execution.metadata.loopiterCapture);
    const integration = identity?.integration;
    return typeof integration === "string" ? integration : "";
  }

  private streamedValue(status: CaptureStatus): JsonValue {
    if (this.options.capture?.mode !== "redacted") return { events: this.events };
    const integration = this.integrationName();
    const assembled = integration.startsWith("openai.")
      ? assembleStream(this.events)
      : integration === "ai-sdk"
        ? assembleAiSdk(this.events)
        : { events: this.events };
    if (status !== "completed" && status !== "incomplete" && integration.startsWith("openai."))
      return omitPartial(assembled);
    if (status !== "completed" && status !== "incomplete" && integration === "ai-sdk")
      return omitPartial(assembled);
    return assembled;
  }

  append(event: unknown): void {
    if (this.options.capture?.mode === "metadata-only" || this.truncated) return;
    const value = captureJson(event);
    this.bytes += Buffer.byteLength(JSON.stringify(value), "utf8");
    if (this.bytes > this.maximum && this.options.capture) {
      this.truncated = true;
      this.events.length = 0;
      this.noteOverflow();
      return;
    }
    if (this.bytes > this.maximum)
      throw new RangeError("Captured stream exceeded maximumOutputBytes.");
    this.events.push(value);
  }

  async finish(status: CaptureStatus, output?: unknown): Promise<void> {
    if (this.finalization) return this.finalization;
    let value =
      this.options.capture?.mode === "metadata-only" ? null : output === undefined ? this.streamedValue(status) : captureJson(output);
    if (this.options.capture) {
      const captured = capturePayload(value, this.options.capture);
      this.truncated ||= captured.truncated;
      value = this.truncated ? { omitted: true, truncated: true } : captured.value;
      if (this.truncated) this.noteOverflow();
    }
    if (value !== null && Buffer.byteLength(JSON.stringify(value), "utf8") > this.maximum) {
      if (this.options.capture) {
        this.truncated = true;
        value = { omitted: true, truncated: true };
        this.noteOverflow();
      } else if (status === "completed" || status === "incomplete") {
        throw new RangeError("Captured response exceeded maximumOutputBytes.");
      } else value = null;
    }
    this.finalization = this.finalize(status, value);
    return this.finalization;
  }

  private noteOverflow(): void {
    if (this.overflowNoted) return;
    this.overflowNoted = true;
    try {
      this.options.onError?.(new RangeError("Captured output exceeded maximumOutputBytes."));
    } catch {
      /* telemetry callbacks cannot fail the request */
    }
  }

  private async finalize(status: CaptureStatus, value: JsonValue) {
    const saved = await this.options.loop.completeExecution(
      this.execution.id,
      {
        output: value,
        metadata: {
          loopiterCapture: {
            ...(this.execution.metadata.loopiterCapture as JsonObject),
            status,
            ...(this.options.capture ? { truncated: this.truncated || (this.execution.metadata.loopiterCapture as JsonObject).truncated, replayEligible: false } : {}),
          },
        },
      },
      this.execution.revision,
    );
    const identity = saved.metadata.loopiterCapture as JsonObject | undefined;
    if (
      identity?.status !== status ||
      identity.attemptId !==
        (this.execution.metadata.loopiterCapture as JsonObject).attemptId
    )
      throw new Error(
        "The sanitizer must preserve loopiterCapture identity and status.",
      );
    await this.options.onExecution?.(structuredClone(saved));
  }
}

/** Adapted from Supermemory OpenAI middleware's descriptor-preserving clone. */
export function cloneWithOverrides<T extends object>(
  source: T,
  overrides: object,
): T {
  const descriptors = Object.getOwnPropertyDescriptors(source);
  for (const key of Reflect.ownKeys(overrides))
    Object.defineProperty(descriptors, key, {
      value: {
        configurable: true,
        enumerable: true,
        writable: true,
        value: Reflect.get(overrides, key),
      },
      configurable: true,
      enumerable: true,
      writable: true,
    });
  return Object.create(Object.getPrototypeOf(source), descriptors) as T;
}
