import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { DEFAULT_BRIDGE_TIMEOUT_MS, assertAllowedSplit, type AllowedSplit, type TaskSource } from "./constants.js";
import { taskCredentialValue, type ChatMessage, type DemoExample, type TaskView } from "./messages.js";
import type { ReflectorCheck } from "./reflector.js";

export type RequirementCheck = ReflectorCheck;

export interface DocLookup {
  app: string;
  api: string;
}

export interface ExecResult {
  docLookups?: DocLookup[];
  docLookupCalls?: number;
  completeTaskCalled?: boolean;
  output: string;
  completed: boolean;
  /** Credentials learned while the task was open. Used if close cannot reply. */
  credentials?: readonly string[];
}

export interface TaskScore {
  success: boolean;
  passCount: number;
  failCount: number;
  numTests: number;
  difficulty: number | null;
  scenarioId: string;
  /** Set when evaluation finished and closing the task still reported an error. */
  closeWarning?: string;
  /** Present when the bridge returned per-requirement checks. */
  checks?: RequirementCheck[];
  /**
   * Declared credentials on the task at close. They can differ from the list
   * returned when the task was opened. Not stored on the episode row.
   */
  credentials?: readonly string[];
}

export interface EnvClient {
  split(name: string): Promise<string[]>;
  open(taskId: string, experimentName?: string, includeApiNames?: boolean): Promise<TaskView & { sessionId: string }>;
  exec(sessionId: string, code: string, recordCalls?: boolean): Promise<ExecResult>;
  close(sessionId: string): Promise<TaskScore>;
  /** Known task credentials. Does not start or score an episode. */
  credentials(taskId: string): Promise<readonly string[]>;
  solution(taskId: string): Promise<DemoExample>;
  render(sessionId: string, promptPath: string): Promise<ChatMessage[]>;
  closeAll(): Promise<void>;
}

interface BridgeResult {
  id: number | null;
  ok: boolean;
  result?: unknown;
  error?: string;
  credentials?: unknown;
}

const BRIDGE_ENV_ALLOW = [
  "PATH",
  "HOME",
  "APPWORLD_ROOT",
  "APPWORLD_CACHE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "USER",
  "LOGNAME",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONUNBUFFERED",
  "PYTHONDONTWRITEBYTECODE",
  "VIRTUAL_ENV",
  "PYTHONNOUSERSITE",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
] as const;

/** Child environment for the bridge. Model credentials are never copied. */
export function bridgeChildEnv(
  parent: NodeJS.ProcessEnv,
  appworldRoot: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    APPWORLD_ROOT: appworldRoot,
  };
  for (const key of BRIDGE_ENV_ALLOW) {
    if (key === "APPWORLD_ROOT") continue;
    const value = parent[key];
    if (typeof value === "string") env[key] = value;
  }
  env.PYTHONUNBUFFERED = "1";
  env.PYTHONDONTWRITEBYTECODE = "1";
  env.PYTHONNOUSERSITE = "1";
  return env;
}

export class BridgeProcess {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private chain: Promise<unknown> = Promise.resolve();
  private stderr = "";
  closed = false;
  readonly prefix: string;
  readonly localId = randomBytes(8).toString("hex");

  constructor(
    private readonly child: ChildProcess,
    private readonly stdin: Writable,
    proto: Readable,
    stderr: Readable,
    readonly nonce: string,
    private readonly timeoutMs: number,
  ) {
    this.prefix = `LOOPITER ${nonce} `;
    const lines = createInterface({ input: proto });
    lines.on("line", (line) => this.onLine(line));
    stderr.setEncoding("utf8");
    stderr.on("data", (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-4_000);
    });
    child.on("exit", (code) => {
      this.closed = true;
      const error = new Error(
        `AppWorld bridge exited (${code ?? "signal"}). ${this.stderr.trim()}`.trim(),
      );
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    });
  }

  request(body: Record<string, unknown>): Promise<unknown> {
    const run = this.chain.then(() => this.send(body));
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 2_000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private send(body: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("AppWorld bridge is closed."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.closed = true;
        this.child.kill("SIGKILL");
        reject(new Error("AppWorld bridge request timed out."));
      }, this.timeoutMs);
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        fn();
      };
      this.pending.set(id, {
        resolve: (value) => finish(() => resolve(value)),
        reject: (error) => finish(() => reject(error)),
      });
      this.stdin.write(`${JSON.stringify({ ...body, id })}\n`, (error) => {
        if (error) {
          this.pending.delete(id);
          finish(() => reject(error));
        }
      });
    });
  }

  private onLine(line: string): void {
    if (!line.startsWith(this.prefix)) return;
    let parsed: BridgeResult;
    try {
      parsed = JSON.parse(line.slice(this.prefix.length)) as BridgeResult;
    } catch {
      return;
    }
    if (parsed.id === null || parsed.id === undefined) return;
    const pending = this.pending.get(parsed.id);
    if (!pending) return;
    this.pending.delete(parsed.id);
    if (!parsed.ok) {
      const error = new Error(parsed.error || "AppWorld bridge request failed.");
      const credentials = Array.isArray(parsed.credentials)
        ? parsed.credentials.filter((item): item is string => typeof item === "string")
        : [];
      if (credentials.length > 0) Object.assign(error, { credentials });
      pending.reject(error);
    } else pending.resolve(parsed.result);
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} was not an object.`);
  return value as Record<string, unknown>;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} was not text.`);
  return value;
}

export class PythonEnv implements EnvClient {
  private readonly all: BridgeProcess[] = [];
  private readonly idle: BridgeProcess[] = [];
  private readonly waiters: ((process: BridgeProcess) => void)[] = [];
  private readonly sessions = new Map<
    string,
    { process: BridgeProcess; bridgeSession: string; scenarioId: string }
  >();

  readonly nonce = randomBytes(16).toString("hex");

  constructor(
    private readonly python: string,
    private readonly bridgePath: string,
    private readonly appworldRoot: string,
    private readonly size: number,
    private readonly parentEnv: NodeJS.ProcessEnv,
    private readonly timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS,
    private readonly sandbox?: { execPath: string; profilePath: string },
    private readonly source: TaskSource = "official",
  ) {}

  async split(name: string): Promise<string[]> {
    assertAllowedSplit(name, this.source);
    return this.withProcess(async (process) => {
      const result = asRecord(
        await process.request({ op: "split", name, source: this.source }),
        "split",
      );
      const ids = result.ids;
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
        throw new Error("Split response did not contain task ids.");
      return ids as string[];
    });
  }

  async open(taskId: string, experimentName = "loopiter", includeApiNames = false): Promise<TaskView & { sessionId: string }> {
    const process = await this.acquire();
    try {
      const result = asRecord(
        await process.request({
          op: "open",
          task_id: taskId,
          experiment_name: experimentName,
          include_api_names: includeApiNames,
          source: this.source,
        }),
        "open",
      );
      const bridgeSession = asString(result.session, "session");
      const scenarioId = asString(result.scenario_id, "scenario");
      const sessionId = `${process.localId}:${bridgeSession}`;
      if (this.sessions.has(sessionId)) throw new Error("Environment session id collided.");
      this.sessions.set(sessionId, { process, bridgeSession, scenarioId });
      return {
        sessionId,
        taskId: asString(result.task_id, "task"),
        instruction: asString(result.instruction, "instruction"),
        supervisor: supervisorOf(result.supervisor),
        ...(Array.isArray(result.api_names) ? { apiNames: result.api_names.filter((n): n is string => typeof n === "string") } : {}),
        appDescriptions: appsOf(result.app_descriptions),
        scenarioId,
        ...credentialFields(result.credentials),
      };
    } catch (error) {
      this.release(process);
      throw error;
    }
  }

  async exec(sessionId: string, code: string, recordCalls?: boolean): Promise<ExecResult> {
    const session = this.sessionFor(sessionId);
    const result = asRecord(
      await session.process.request({ op: "exec", session: session.bridgeSession, code, record_calls: recordCalls === true }),
      "exec",
    );
    return {
      output: asString(result.output, "output"),
      completed: result.completed === true,
      docLookups: Array.isArray(result.doc_lookups) ? result.doc_lookups.filter(
        (item): item is DocLookup => typeof item?.app === "string" && typeof item.api === "string",
      ) : [],
      ...(typeof result.doc_lookup_calls === "number" ? { docLookupCalls: result.doc_lookup_calls, completeTaskCalled: result.complete_task_called === true } : {}),
      ...credentialFields(result.credentials),
    };
  }

  async close(sessionId: string): Promise<TaskScore> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Unknown environment session.");
    try {
      const result = asRecord(
        await session.process.request({ op: "close", session: session.bridgeSession }),
        "close",
      );
      const closeWarning = typeof result.close_warning === "string" ? result.close_warning : "";
      const checks = checksOf(result.checks);
      return {
        success: result.success === true,
        passCount: numberField(result.pass_count),
        failCount: numberField(result.fail_count),
        numTests: numberField(result.num_tests),
        difficulty: typeof result.difficulty === "number" ? result.difficulty : null,
        scenarioId: session.scenarioId,
        ...(closeWarning ? { closeWarning } : {}),
        ...(checks ? { checks } : {}),
        ...credentialFields(result.credentials),
      };
    } finally {
      this.sessions.delete(sessionId);
      this.release(session.process);
    }
  }

  async credentials(taskId: string): Promise<readonly string[]> {
    return this.withProcess(async (process) => {
      const result = asRecord(
        await process.request({
          op: "credentials",
          task_id: taskId,
          experiment_name: "loopiter-credential-read",
          source: this.source,
        }),
        "credentials",
      );
      return credentialList(result.credentials);
    });
  }

  async solution(taskId: string): Promise<DemoExample> {
    return this.withProcess(async (process) => {
      const result = asRecord(await process.request({ op: "solution", task_id: taskId }), "solution");
      return {
        taskId: asString(result.task_id, "task"),
        instruction: asString(result.instruction, "instruction"),
        code: asString(result.code, "code"),
      };
    });
  }

  async render(sessionId: string, promptPath: string): Promise<ChatMessage[]> {
    const session = this.sessionFor(sessionId);
    const result = asRecord(
      await session.process.request({
        op: "render",
        session: session.bridgeSession,
        prompt_path: promptPath,
      }),
      "render",
    );
    return messagesOf(result.messages);
  }

  async closeAll(): Promise<void> {
    const processes = this.all.splice(0);
    this.idle.splice(0);
    await Promise.all(processes.map((process) => process.stop()));
    this.sessions.clear();
  }

  private sessionFor(sessionId: string): {
    process: BridgeProcess;
    bridgeSession: string;
    scenarioId: string;
  } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Unknown environment session.");
    return session;
  }

  private async withProcess<T>(fn: (process: BridgeProcess) => Promise<T>): Promise<T> {
    const process = await this.acquire();
    try {
      return await fn(process);
    } finally {
      this.release(process);
    }
  }

  private async acquire(): Promise<BridgeProcess> {
    while (this.idle.length > 0) {
      const ready = this.idle.pop();
      if (ready && !ready.closed) return ready;
      if (ready) this.remove(ready);
    }
    if (this.all.length < this.size) return this.spawnReady();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private release(process: BridgeProcess): void {
    if (process.closed) {
      this.remove(process);
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) waiter(process);
    else this.idle.push(process);
  }

  private remove(process: BridgeProcess): void {
    const all = this.all.indexOf(process);
    if (all >= 0) this.all.splice(all, 1);
    const idle = this.idle.indexOf(process);
    if (idle >= 0) this.idle.splice(idle, 1);
  }

  private async spawnReady(): Promise<BridgeProcess> {
    const sandboxed = this.sandbox
      ? {
          command: this.sandbox.execPath,
          args: ["-f", this.sandbox.profilePath, "--", this.python, this.bridgePath],
        }
      : { command: this.python, args: [this.bridgePath] };
    const child = spawn(sandboxed.command, sandboxed.args, {
      env: bridgeChildEnv(this.parentEnv, this.appworldRoot),
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const stdin = child.stdin;
    const stderr = child.stderr;
    const proto = child.stdio[3];
    if (!stdin || !stderr || !proto || !isReadable(proto))
      throw new Error("AppWorld bridge pipes were not created.");
    const process = new BridgeProcess(child, stdin, proto, stderr, this.nonce, this.timeoutMs);
    this.all.push(process);
    try {
      await process.request({ op: "auth", nonce: this.nonce });
      return process;
    } catch (error) {
      this.remove(process);
      await process.stop();
      throw error;
    }
  }
}

function isReadable(value: unknown): value is Readable {
  return Boolean(value) && typeof value === "object" && "read" in (value as object);
}

function supervisorOf(value: unknown): TaskView["supervisor"] {
  const record = asRecord(value, "supervisor");
  return {
    first_name: asString(record.first_name ?? "", "first_name"),
    last_name: asString(record.last_name ?? "", "last_name"),
    email: asString(record.email ?? "", "email"),
    phone_number: asString(record.phone_number ?? "", "phone_number"),
  };
}

function credentialList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item !== "string") return [];
    const credential = taskCredentialValue(item);
    return credential ? [credential] : [];
  });
}

function credentialFields(value: unknown): { credentials: string[] } | Record<string, never> {
  const credentials = credentialList(value);
  return credentials.length > 0 ? { credentials } : {};
}

function appsOf(value: unknown): Record<string, string> {
  const record = asRecord(value ?? {}, "apps");
  const apps: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === "string") apps[key] = item;
  }
  return apps;
}

function messagesOf(value: unknown): ChatMessage[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error("Rendered prompt did not contain messages.");
  return value.map((item) => {
    const record = asRecord(item, "message");
    const role = record.role;
    if (role !== "system" && role !== "user" && role !== "assistant")
      throw new Error("Rendered prompt has an unknown role.");
    return { role, content: asString(record.content, "content") };
  });
}

function numberField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function checksOf(value: unknown): RequirementCheck[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("Requirement checks were not a list.");
  return value.map((item) => {
    const record = asRecord(item, "check");
    const requirement = asString(record.requirement, "requirement");
    if (typeof record.passed !== "boolean") throw new Error("Check passed was not a boolean.");
    const message = typeof record.message === "string" ? record.message : "";
    const label = typeof record.label === "string" && record.label ? record.label : undefined;
    return {
      requirement,
      passed: record.passed,
      message,
      ...(label ? { label } : {}),
    };
  });
}

export interface FakeTask {
  instruction: string;
  successOnComplete: boolean;
  appDescriptions?: TaskView["appDescriptions"];
  apiNames?: readonly string[];
  /** Synthetic account passwords or tokens. The model prompt does not include these. */
  credentials?: readonly string[];
}

export class FakeEnv implements EnvClient {
  readonly solutionCalls: string[] = [];
  readonly splitCalls: string[] = [];
  readonly closeAttempts: string[] = [];
  failAllCloses = false;
  /**
   * Credentials returned at close. When unset, close returns the task's
   * declared list. A test can return values that appeared during the episode.
   */
  credentialsAtClose: ((taskId: string) => readonly string[]) | null = null;
  private sessions = new Map<
    string,
    { taskId: string; completed: boolean; next: number }
  >();
  private nextSession = 1;

  constructor(
    private readonly splits: Record<"train" | "dev" | "test_normal", readonly string[]>,
    private readonly tasks: (taskId: string) => FakeTask = () => ({
      instruction: "Complete the task.",
      successOnComplete: true,
    }),
    private readonly solutions: (taskId: string) => DemoExample = (taskId) => ({
      taskId,
      instruction: `Solve ${taskId}`,
      code: "apis.supervisor.complete_task()",
    }),
    private readonly mode: TaskSource = "official",
    private readonly challengeIds: readonly string[] = [],
  ) {}

  async split(name: string): Promise<string[]> {
    assertAllowedSplit(name, this.mode);
    this.splitCalls.push(name);
    if (name === "test_challenge") return [...this.challengeIds];
    const split = name as AllowedSplit;
    return [...this.splits[split]];
  }

  async open(taskId: string, _experimentName = "loopiter", includeApiNames = false): Promise<TaskView & { sessionId: string }> {
    const admitted =
      this.mode === "test_challenge"
        ? this.challengeIds
        : [...this.splits.train, ...this.splits.dev, ...this.splits.test_normal];
    if (!admitted.includes(taskId)) {
      throw new Error(
        this.mode === "test_challenge"
          ? "Task is not in test_challenge."
          : "Task is not in train, dev, or test_normal.",
      );
    }
    const sessionId = `fake-${this.nextSession++}`;
    this.sessions.set(sessionId, { taskId, completed: false, next: 0 });
    const task = this.tasks(taskId);
    return {
      sessionId,
      taskId,
      instruction: task.instruction,
      supervisor: {
        first_name: "Ada",
        last_name: "Lovelace",
        email: "ada@example.com",
        phone_number: "555-0100",
      },
      appDescriptions: {
        supervisor: "Credentials and task completion.",
        api_docs: "Documentation for the other apps.",
        ...task.appDescriptions,
      },
      ...(includeApiNames ? { apiNames: task.apiNames ?? ["supervisor.complete_task"] } : {}),
      scenarioId: taskId.slice(0, Math.max(0, taskId.lastIndexOf("_"))) || taskId,
      ...credentialFields(task.credentials),
    };
  }

  async exec(sessionId: string, code: string): Promise<ExecResult> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Unknown environment session.");
    session.next += 1;
    const completed = code.includes("complete_task");
    session.completed = session.completed || completed;
    return {
      output: completed ? "Task marked complete." : `step ${session.next}`,
      completed: session.completed,
    };
  }

  async close(sessionId: string): Promise<TaskScore> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Unknown environment session.");
    this.closeAttempts.push(session.taskId);
    this.sessions.delete(sessionId);
    const task = this.tasks(session.taskId);
    const success = session.completed && task.successOnComplete;
    const credentials = this.credentialsAtClose
      ? this.credentialsAtClose(session.taskId)
      : task.credentials;
    if (this.failAllCloses) {
      const error = new Error("close failed");
      // Only credentials that appear at close travel with the error. Open-time
      // values are already on the task and must not hide a missing close re-read.
      if (this.credentialsAtClose) Object.assign(error, credentialFields(credentials));
      throw error;
    }
    return {
      success,
      passCount: success ? 1 : 0,
      failCount: success ? 0 : 1,
      numTests: 1,
      difficulty: 1,
      scenarioId: session.taskId.slice(0, Math.max(0, session.taskId.lastIndexOf("_"))) || session.taskId,
      checks: success
        ? [{ requirement: "task completed", passed: true, message: "" }]
        : [{ requirement: "task completed", passed: false, message: "agent did not finish the task" }],
      ...credentialFields(credentials),
    };
  }

  async credentials(taskId: string): Promise<readonly string[]> {
    const admitted =
      this.mode === "test_challenge"
        ? this.challengeIds
        : [...this.splits.train, ...this.splits.dev, ...this.splits.test_normal];
    if (!admitted.includes(taskId)) {
      throw new Error(
        this.mode === "test_challenge"
          ? "Task is not in test_challenge."
          : "Task is not in train, dev, or test_normal.",
      );
    }
    return credentialList(this.tasks(taskId).credentials);
  }

  async solution(taskId: string): Promise<DemoExample> {
    this.solutionCalls.push(taskId);
    if (!this.splits.train.includes(taskId))
      throw new Error("Solutions are available for train tasks only.");
    return this.solutions(taskId);
  }

  async render(sessionId: string, promptPath: string): Promise<ChatMessage[]> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Unknown environment session.");
    return [
      { role: "system", content: `Rendered ${promptPath}` },
      { role: "user", content: `Task: ${session.taskId}` },
    ];
  }

  async closeAll(): Promise<void> {
    this.sessions.clear();
  }
}
