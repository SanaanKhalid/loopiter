import {
  LIVE_ENV,
  LiveGateError,
  LiveLedger,
  OMIT_REASONING,
  REASONING_EFFORTS,
  RequestMinuteWindow,
  TokenMinuteWindow,
  inputTokenCeiling,
  liveCostMicroUsd,
  pacedTokenLimit,
  readMaxRpm,
  readMaxTpm,
  redactSecrets,
  type LivePrices,
  type RateCard,
  type TokenUse,
} from "../kb-qa/live.js";
import { rateLimitDelayMs, readUsage } from "../../examples/prompt-improvement/provider.js";
import { Agent } from "undici";
import { DEFAULT_MAX_OUTPUT_TOKENS, DROPPED_ATTEMPT_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS } from "./constants.js";
import type { ChatMessage } from "./messages.js";

export type { ChatMessage } from "./messages.js";

export interface ChatResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
}

export interface ModelCallContext {
  meter?: <T>(
    maximumTokens: number,
    call: () => Promise<{ value: T; tokens: number | null }>,
  ) => Promise<T>;
  signal?: AbortSignal;
  /** The next attempt opens a new socket instead of taking one from the pool. */
  freshConnection?: boolean;
}

export interface ChatModel {
  complete(messages: readonly ChatMessage[], context?: ModelCallContext): Promise<ChatResult>;
}

export class CapStop extends Error {
  constructor(readonly reason: "total_cap" | "invocation_cap" | "warn") {
    super(`Spend cap reached (${reason}).`);
    this.name = "CapStop";
  }
}

export class AuthStop extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthStop";
  }
}

/** Live and estimate runs both require the three price variables. There is no built-in price table. */
export function pricesFromEnv(env: NodeJS.ProcessEnv): LivePrices {
  return {
    inputUsdPerMillion: priceOf(env, LIVE_ENV.priceInput, false),
    cachedInputUsdPerMillion: priceOf(env, LIVE_ENV.priceCached, true),
    outputUsdPerMillion: priceOf(env, LIVE_ENV.priceOutput, false),
  };
}

export function playbookPricesFromEnv(env: NodeJS.ProcessEnv): LivePrices | undefined {
  const prefix = "LOOPITER_BENCH_PLAYBOOK_PRICE_";
  const keys = ["INPUT_PER_1M", "CACHED_INPUT_PER_1M", "OUTPUT_PER_1M"] as const;
  if (keys.every((key) => env[prefix + key] === undefined)) return undefined;
  return {
    inputUsdPerMillion: priceOf(env, prefix + keys[0], false),
    cachedInputUsdPerMillion: priceOf(env, prefix + keys[1], true),
    outputUsdPerMillion: priceOf(env, prefix + keys[2], false),
  };
}

function priceOf(env: NodeJS.ProcessEnv, name: string, allowZero: boolean): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "")
    throw new LiveGateError(`Missing ${name}. Refusing to start.`);
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw.trim()))
    throw new LiveGateError(
      allowZero
        ? `${name} must be a finite number greater than or equal to zero.`
        : `${name} must be a finite number greater than zero.`,
    );
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < 0 || (!allowZero && !(value > 0)))
    throw new LiveGateError(
      allowZero
        ? `${name} must be a finite number greater than or equal to zero.`
        : `${name} must be a finite number greater than zero.`,
    );
  return value;
}

export function usdToMicro(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) throw new LiveGateError("Spend cap must be greater than zero.");
  const micro = Math.round(usd * 1_000_000);
  if (!Number.isSafeInteger(micro) || micro <= 0) throw new LiveGateError("Spend cap is out of range.");
  return micro;
}

export function reasoningEffortOf(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env[LIVE_ENV.reasoning]?.trim() || "low";
  if (raw === OMIT_REASONING || raw === "none") return undefined;
  if (!(REASONING_EFFORTS as readonly string[]).includes(raw))
    throw new LiveGateError(`Invalid ${LIVE_ENV.reasoning}.`);
  return raw;
}

export function outputTokenCap(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_MAX_OUTPUT_TOKENS;
  if (!/^[1-9]\d*$/.test(raw.trim()))
    throw new LiveGateError("--max-output-tokens must be a positive integer.");
  const value = Number(raw.trim());
  if (value > MAX_OUTPUT_TOKENS)
    throw new LiveGateError(`--max-output-tokens must be at most ${MAX_OUTPUT_TOKENS}.`);
  return value;
}

export function worstCaseUse(messages: readonly ChatMessage[], maxOutputTokens: number): TokenUse {
  const body = JSON.stringify(messages);
  return { input: inputTokenCeiling(body), output: maxOutputTokens, cached: 0 };
}

/** Input ceiling plus the dropped-attempt output allowance, capped by this request. */
export function droppedAttemptUse(
  reserved: TokenUse,
  maxOutputTokens: number,
  allowance: number = DROPPED_ATTEMPT_OUTPUT_TOKENS,
): TokenUse {
  const output = Math.min(Math.max(0, maxOutputTokens), Math.max(0, allowance));
  return { input: reserved.input, output, cached: 0 };
}

function mutex() {
  let chain: Promise<unknown> = Promise.resolve();
  return function lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

const ledgerLocks = new WeakMap<LiveLedger, ReturnType<typeof mutex>>();

export class BudgetedModel implements ChatModel {
  private readonly lock: ReturnType<typeof mutex>;
  readonly rateCard: RateCard;
  private readonly tokens: TokenMinuteWindow;
  private readonly requests: RequestMinuteWindow;
  readonly secrets: readonly string[];
  private readonly sleeper: (ms: number) => Promise<void>;

  constructor(
    private readonly inner: ChatModel,
    readonly ledger: LiveLedger,
    options: {
      maxOutputTokens: number;
      maxTokensPerMinute: number;
      maxRequestsPerMinute: number;
      stopAtWarn: boolean;
      secrets: readonly string[];
      rateCard?: RateCard;
      droppedOutputTokens?: number;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {
    this.lock = ledgerLocks.get(ledger) ?? mutex();
    ledgerLocks.set(ledger, this.lock);
    this.rateCard = options.rateCard ?? { id: "agent", prices: ledger.prices };
    this.maxOutputTokens = options.maxOutputTokens;
    this.droppedOutputTokens = options.droppedOutputTokens ?? DROPPED_ATTEMPT_OUTPUT_TOKENS;
    this.stopAtWarn = options.stopAtWarn;
    this.secrets = options.secrets;
    const now = options.now ?? Date.now;
    const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.sleeper = sleep;
    this.tokens = new TokenMinuteWindow(pacedTokenLimit(options.maxTokensPerMinute), now, sleep);
    this.requests = new RequestMinuteWindow(
      pacedTokenLimit(options.maxRequestsPerMinute),
      now,
      sleep,
    );
  }

  readonly maxOutputTokens: number;
  readonly droppedOutputTokens: number;
  readonly stopAtWarn: boolean;

  async complete(messages: readonly ChatMessage[], context?: ModelCallContext): Promise<ChatResult> {
    const maxAttempts = 4;
    let last: Error | null = null;
    let freshConnection = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const callContext = freshConnection ? freshCall(context) : context;
      freshConnection = false;
      callContext?.signal?.throwIfAborted();
      const worst = worstCaseUse(messages, this.maxOutputTokens);
      const held = await this.lock(async () => {
        if (!this.ledger.allow(worst, this.stopAtWarn, this.rateCard.prices))
          throw new CapStop(this.ledger.stopReason ?? "total_cap");
        return this.ledger.beginAttempt(worst, callContext?.signal, this.rateCard);
      });
      let sent = false;
      let settled = false;
      let paceId: number | null = null;
      try {
        await this.requests.acquire(undefined, callContext?.signal);
        const paced = await this.tokens.acquire(worst.input + worst.output, undefined, callContext?.signal);
        paceId = paced.id;
        const run = async () => {
          sent = true;
          return this.inner.complete(messages, callContext);
        };
        const result = context?.meter
          ? await context.meter(worst.input + worst.output, async () => {
              const value = await run();
              const tokens = value.inputTokens + value.outputTokens;
              return { value, tokens };
            })
          : await run();
        const actual: TokenUse = {
          input: result.inputTokens,
          output: result.outputTokens,
          cached: Math.min(result.cachedInputTokens, result.inputTokens),
        };
        this.tokens.settle(paced.id, actual.input + actual.output);
        await this.lock(() => this.ledger.finishAttempt(held, actual, true, callContext?.signal));
        settled = true;
        return result;
      } catch (error) {
        if (!settled) {
          const usage = sent ? usageFrom(error) : null;
          const unbilled = sent && usage === null && unbilledProviderRejection(error);
          const responded = hasResponse(error);
          const preSend = sent && usage === null && !responded && isPreSendFailure(error);
          const estimate =
            sent && usage === null && !responded && isMidRequestDrop(error)
              ? droppedAttemptUse(worst, this.maxOutputTokens, this.droppedOutputTokens)
              : null;
          const pacedTokens = !sent || unbilled || preSend
            ? 0
            : estimate
              ? estimate.input + estimate.output
              : usage
                ? usage.input + usage.output
                : worst.input + worst.output;
          if (paceId !== null) this.tokens.settle(paceId, pacedTokens);
          if (!sent)
            await this.lock(() => this.ledger.releaseAttempt(held, callContext?.signal));
          else if (unbilled || preSend)
            await this.lock(() => this.ledger.releaseUnbilled(held, callContext?.signal));
          else
            await this.lock(() =>
              this.ledger.finishAttempt(held, estimate ?? usage ?? worst, false, callContext?.signal),
            );
          if (preSend && error instanceof RetryableNetwork)
            console.error(redactSecrets(releaseLine(error), this.secrets));
        }
        if (error instanceof CapStop || error instanceof AuthStop) throw error;
        const redacted = new Error(redactSecrets(errorText(error), this.secrets));
        if ((error instanceof RetryableStatus || error instanceof RetryableNetwork) && attempt < maxAttempts) {
          freshConnection =
            error instanceof RetryableNetwork ||
            (error instanceof RetryableStatus && error.status === 408);
          last = redacted;
          console.error(retryLine(error, attempt, maxAttempts));
          const wait = rateLimitDelayMs({
            headers: error instanceof RetryableStatus ? error.headers : new Headers(),
            retryIndex: attempt,
            maxWaitMs: 60_000,
            random: Math.random,
          });
          await this.sleep(wait);
          continue;
        }
        throw redacted;
      }
    }
    throw last ?? new Error("Model request failed.");
  }

  private sleep(ms: number): Promise<void> {
    return this.sleeper(ms);
  }
}

export class FakeChatModel implements ChatModel {
  readonly calls: ChatMessage[][] = [];
  constructor(
    private readonly reply: (messages: readonly ChatMessage[]) => string,
    private readonly usage: Omit<ChatResult, "text"> = {
      inputTokens: 20,
      outputTokens: 10,
      cachedInputTokens: 4,
      reasoningTokens: 3,
    },
  ) {}

  async complete(messages: readonly ChatMessage[]): Promise<ChatResult> {
    this.calls.push(messages.map((message) => ({ ...message })));
    return { text: this.reply(messages), ...this.usage };
  }
}

const KEEP_ALIVE_MS = 1_000;

type ModelFetch = (
  input: string | URL,
  init?: RequestInit & { dispatcher?: Agent },
) => Promise<Response>;

export interface AzureChatOptions {
  endpoint: string;
  apiKey: string;
  deployment: string;
  apiVersion: string;
  maxOutputTokens: number;
  reasoningEffort?: string;
  timeoutMs: number;
  fetch?: ModelFetch;
}

function createDispatcher(timeoutMs: number): Agent {
  return new Agent({
    keepAliveTimeout: KEEP_ALIVE_MS,
    keepAliveMaxTimeout: KEEP_ALIVE_MS,
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  });
}

export class AzureChatModel implements ChatModel {
  private dispatcher: Agent;

  constructor(private readonly options: AzureChatOptions) {
    this.dispatcher = createDispatcher(options.timeoutMs);
  }

  async complete(messages: readonly ChatMessage[], context?: ModelCallContext): Promise<ChatResult> {
    return this.once(messages, context);
  }

  async close(): Promise<void> {
    if (this.dispatcher.closed) return;
    await this.dispatcher.close();
  }

  private async once(messages: readonly ChatMessage[], context?: ModelCallContext): Promise<ChatResult> {
    const dedicated = context?.freshConnection === true ? createDispatcher(this.options.timeoutMs) : null;
    try {
      return await this.send(messages, context, dedicated ?? this.dispatcher);
    } finally {
      if (dedicated) await dedicated.close();
    }
  }

  private async send(
    messages: readonly ChatMessage[],
    context: ModelCallContext | undefined,
    dispatcher: Agent,
  ): Promise<ChatResult> {
    const signal = AbortSignal.any([
      ...(context?.signal ? [context.signal] : []),
      AbortSignal.timeout(this.options.timeoutMs),
    ]);
    const url = azureResponsesUrl(this.options.endpoint, this.options.apiVersion);
    let response: Response;
    try {
      const init = {
        method: "POST" as const,
        headers: {
          "api-key": this.options.apiKey,
          "Content-Type": "application/json",
        },
        redirect: "error" as const,
        signal,
        body: JSON.stringify(requestBody(messages, this.options)),
        dispatcher,
      };
      response = await (this.options.fetch ?? fetch)(url, init);
    } catch (error) {
      if (context?.signal?.aborted) throw error;
      const name = error && typeof error === "object" ? (error as { name?: string }).name : "";
      if (name === "TimeoutError" || name === "AbortError" || signal.aborted)
        throw new RetryableStatus(408, new Headers());
      const cause = transientNetworkCause(error);
      if (cause) throw new RetryableNetwork(cause);
      throw error;
    }
    if (!response.ok) {
      const status = response.status;
      if (status === 401 || status === 403)
        throw new AuthStop(`Model request was rejected (HTTP ${status}).`);
      if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504)
        throw new RetryableStatus(status, response.headers);
      throw new Error(`Model request failed (HTTP ${status}).`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : "Model response could not be read.";
      throw new ModelResponseError(message, response);
    }
    const parsed = tokenUse(readUsage(body));
    let text = "";
    try {
      text = outputText(body);
    } catch (error) {
      throw responseUsageError(errorText(error), parsed);
    }
    if (!parsed) throw responseUsageError("Model response did not report token usage.", null);
    return {
      text,
      inputTokens: parsed.input,
      outputTokens: parsed.output,
      cachedInputTokens: parsed.cached,
      reasoningTokens: reasoningTokens(body),
    };
  }
}

function freshCall(context: ModelCallContext | undefined): ModelCallContext {
  return { ...context, freshConnection: true };
}

function tokenUse(usage: {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
}): TokenUse | null {
  const input = usage.inputTokens;
  const output = usage.outputTokens;
  if (input === null || output === null) return null;
  if (!Number.isInteger(input) || !Number.isInteger(output) || input < 0 || output < 0) return null;
  let cached = usage.cachedInputTokens ?? 0;
  if (!Number.isInteger(cached) || cached < 0) return null;
  if (cached > input) cached = input;
  return { input, output, cached };
}

function responseUsageError(message: string, usage: TokenUse | null): Error {
  const error = new Error(message);
  if (usage) (error as Error & { usage: TokenUse }).usage = usage;
  return error;
}

/** A provider 4xx other than this client's timeout mapping. Those rejections are not billed. */
function unbilledProviderRejection(error: unknown): boolean {
  const status = httpStatus(error);
  return status !== null && status >= 400 && status < 500 && status !== 408;
}

function httpStatus(error: unknown): number | null {
  if (error instanceof RetryableStatus) return error.status;
  const message = error instanceof Error ? error.message : "";
  const match = /HTTP (\d{3})/.exec(message);
  return match ? Number(match[1]) : null;
}

function usageFrom(error: unknown): TokenUse | null {
  if (!error || typeof error !== "object" || !("usage" in error)) return null;
  const usage = (error as { usage?: Partial<TokenUse> }).usage;
  if (!usage) return null;
  const input = usage.input;
  const output = usage.output;
  const cached = usage.cached ?? 0;
  if (typeof input !== "number" || typeof output !== "number") return null;
  if (!Number.isInteger(input) || !Number.isInteger(output) || !Number.isInteger(cached)) return null;
  if (input < 0 || output < 0 || cached < 0 || cached > input) return null;
  return { input, output, cached };
}

const PRE_WRITE_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** A fetch failure worth retrying. The label is codes or a name, never a request or key. */
function transientNetworkCause(error: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  let fetchFailed = false;
  let hangup = false;
  const codes: string[] = [];
  for (let depth = 0; current && typeof current === "object" && depth < 6 && !seen.has(current); depth += 1) {
    seen.add(current);
    const item = current as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
    const name = typeof item.name === "string" ? item.name : "";
    const message = typeof item.message === "string" ? item.message : "";
    const itemCode = typeof item.code === "string" ? item.code : "";
    if (/^[A-Z0-9_]+$/.test(itemCode) && !codes.includes(itemCode)) codes.push(itemCode);
    if (name === "TypeError" && message === "fetch failed") fetchFailed = true;
    if (message === "socket hang up") hangup = true;
    current = item.cause;
  }
  const known = codes.some((item) => TRANSIENT_NETWORK_CODES.has(item));
  if (!known && !hangup && !fetchFailed) return null;
  if (codes.length > 0) return codes.join(" ");
  if (hangup) return "socket hang up";
  return "TypeError";
}

const MID_REQUEST_CODES = new Set(["ECONNRESET", "UND_ERR_SOCKET", "EPIPE"]);

const CLIENT_TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

function hasResponse(error: unknown): boolean {
  return error instanceof ModelResponseError && error.response.status > 0;
}

function labelCodes(error: RetryableNetwork): string[] {
  return error.causeLabel.split(" ").filter(Boolean);
}

/** A refused connect or a failed lookup, with no sign the request was written. */
function isPreSendFailure(error: unknown): boolean {
  if (!(error instanceof RetryableNetwork) || usageFrom(error)) return false;
  const codes = labelCodes(error);
  if (codes.some((code) => MID_REQUEST_CODES.has(code) || CLIENT_TIMEOUT_CODES.has(code))) return false;
  return codes.some((code) => PRE_WRITE_CODES.has(code));
}

/** The socket failed after the request was sent and before a response arrived. */
function isMidRequestDrop(error: unknown): error is RetryableNetwork {
  if (!(error instanceof RetryableNetwork) || usageFrom(error)) return false;
  if (isPreSendFailure(error)) return false;
  const codes = labelCodes(error);
  if (codes.some((code) => CLIENT_TIMEOUT_CODES.has(code))) return false;
  if (codes.some((code) => MID_REQUEST_CODES.has(code))) return true;
  return error.causeLabel === "socket hang up" || error.causeLabel === "TypeError";
}

function releaseLine(error: RetryableNetwork): string {
  return `released hold after ${error.causeLabel}`;
}

function retryLine(error: unknown, attempt: number, maxAttempts: number): string {
  if (error instanceof RetryableNetwork) return `retrying after ${error.causeLabel} ${attempt}/${maxAttempts}`;
  if (error instanceof RetryableStatus) return `retrying after HTTP ${error.status} ${attempt}/${maxAttempts}`;
  const name = error instanceof Error && error.name ? error.name : "Error";
  return `retrying after ${name} ${attempt}/${maxAttempts}`;
}

/** Fetch failed before any HTTP response. A later body error is ModelResponseError. */
class RetryableNetwork extends Error {
  constructor(readonly causeLabel: string) {
    super(`Model request failed (${causeLabel}).`);
    this.name = "RetryableNetwork";
  }
}

class ModelResponseError extends Error {
  constructor(
    message: string,
    readonly response: Response,
  ) {
    super(message);
    this.name = "ModelResponseError";
  }
}

class RetryableStatus extends Error {
  constructor(
    readonly status: number,
    readonly headers: Headers,
  ) {
    super(`Model request failed (HTTP ${status}).`);
    this.name = "RetryableStatus";
  }
}

export function azureResponsesUrl(endpoint: string, apiVersion: string): string {
  const url = new URL(endpoint);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error("Azure endpoint must be an HTTPS origin without a path or credentials.");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(apiVersion))
    throw new Error("Invalid Azure API version.");
  const target = new URL("openai/v1/responses", url);
  target.searchParams.set("api-version", apiVersion);
  return target.href;
}

function requestBody(messages: readonly ChatMessage[], options: AzureChatOptions) {
  const systems = messages.filter((message) => message.role === "system").map((message) => message.content);
  const input = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({ role: message.role, content: message.content }));
  return {
    model: options.deployment,
    store: false as const,
    instructions: systems.join("\n\n"),
    input,
    max_output_tokens: options.maxOutputTokens,
    ...(options.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}),
  };
}

function outputText(body: unknown): string {
  if (!body || typeof body !== "object") throw new Error("Model response was empty.");
  const output = (body as { output?: unknown }).output;
  if (!Array.isArray(output)) throw new Error("Model response was empty.");
  const texts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const record = item as { type?: unknown; content?: unknown };
    if (record.type !== "message" || !Array.isArray(record.content)) continue;
    for (const part of record.content) {
      if (!part || typeof part !== "object") continue;
      const piece = part as { type?: unknown; text?: unknown };
      if (piece.type === "refusal") throw new Error("Model response refused the request.");
      if (piece.type === "output_text" && typeof piece.text === "string") texts.push(piece.text);
    }
  }
  if (!texts.length) throw new Error("Model response did not contain text.");
  return texts.join("");
}

function reasoningTokens(body: unknown): number {
  if (!body || typeof body !== "object") return 0;
  const usage = (body as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return 0;
  const details = (usage as { output_tokens_details?: unknown }).output_tokens_details;
  if (!details || typeof details !== "object") return 0;
  const value = (details as { reasoning_tokens?: unknown }).reasoning_tokens;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

export function secretValues(env: NodeJS.ProcessEnv): string[] {
  const values = [env.AZURE_OPENAI_API_KEY, env.OPENAI_API_KEY];
  return values.filter((value): value is string => typeof value === "string" && value.length >= 4);
}

/** Printed when the caller passes `secrets: []` and turns harness-secret redaction off. */
export const HARNESS_SECRET_OPT_OUT_WARNING =
  "An empty secrets list disables harness-secret redaction. Declared task credentials are still redacted.";

let harnessOptOutWarned = false;

/** A process warns at most once until this is called at the start of a run. */
export function resetHarnessSecretOptOutWarning(): void {
  harnessOptOutWarned = false;
}

/**
 * Omitted uses the harness secret list. An explicit list replaces that default.
 * An empty list disables harness-secret redaction and warns. Task credentials
 * are collected separately and are still redacted.
 */
export function resolveHarnessSecrets(
  explicit: readonly string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (explicit === undefined) return secretValues(env);
  if (explicit.length === 0) {
    if (!harnessOptOutWarned) {
      harnessOptOutWarned = true;
      console.warn(HARNESS_SECRET_OPT_OUT_WARNING);
    }
    return [];
  }
  return [...explicit];
}

export function paceFromEnv(env: NodeJS.ProcessEnv): {
  maxTokensPerMinute: number;
  maxRequestsPerMinute: number;
} {
  return { maxTokensPerMinute: readMaxTpm(env), maxRequestsPerMinute: readMaxRpm(env) };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function measuredCost(result: ChatResult, prices: LivePrices): number {
  return liveCostMicroUsd(
    {
      input: result.inputTokens,
      output: result.outputTokens,
      cached: Math.min(result.cachedInputTokens, result.inputTokens),
    },
    prices,
  );
}
