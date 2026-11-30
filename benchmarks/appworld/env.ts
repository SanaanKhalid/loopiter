import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { assertAllowedSplit, type AllowedSplit } from "./constants.js";
import type { ChatMessage, DemoExample, TaskView } from "./messages.js";

export interface ExecResult {
  output: string;
  completed: boolean;
}

export interface TaskScore {
  success: boolean;
  passCount: number;
  failCount: number;
  numTests: number;
  difficulty: number | null;
  scenarioId: string;
}

export interface EnvClient {
  split(name: AllowedSplit): Promise<string[]>;
  open(taskId: string): Promise<TaskView & { sessionId: string }>;
  exec(sessionId: string, code: string): Promise<ExecResult>;
  close(sessionId: string): Promise<TaskScore>;
  solution(taskId: string): Promise<DemoExample>;
  render(sessionId: string, promptPath: string): Promise<ChatMessage[]>;
  closeAll(): Promise<void>;
}

interface BridgeResult {
  id: number | null;
  ok: boolean;
  result?: unknown;
  error?: string;
}

class BridgeProcess {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private chain: Promise<unknown> = Promise.resolve();
  private stderr = "";
  private closed = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => this.onLine(line));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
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
    this.child.stdin.end();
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
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ ...body, id })}\n`, (error) => {
        if (error) {
          this.pending.delete(id);
          reject(error);
        }
      });
    });
  }

  private onLine(line: string): void {
    if (!line.startsWith("LOOPITER ")) return;
    let parsed: BridgeResult;
    try {
      parsed = JSON.parse(line.slice("LOOPITER ".length)) as BridgeResult;
    } catch {
      return;
    }
    if (parsed.id === null || parsed.id === undefined) return;
    const pending = this.pending.get(parsed.id);
    if (!pending) return;
    this.pending.delete(parsed.id);
    if (!parsed.ok) pending.reject(new Error(parsed.error || "AppWorld bridge request failed."));
    else pending.resolve(parsed.result);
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
  private readonly bound = new Map<string, BridgeProcess>();
  private readonly scenarios = new Map<string, string>();

  constructor(
    private readonly python: string,
    private readonly bridgePath: string,
    private readonly appworldRoot: string,
    private readonly size: number,
    private readonly parentEnv: NodeJS.ProcessEnv,
  ) {}

  async split(name: AllowedSplit): Promise<string[]> {
    assertAllowedSplit(name);
    return this.withProcess(async (process) => {
      const result = asRecord(await process.request({ op: "split", name }), "split");
      const ids = result.ids;
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
        throw new Error("Split response did not contain task ids.");
      return ids as string[];
    });
  }

  async open(taskId: string): Promise<TaskView & { sessionId: string }> {
    const process = await this.acquire();
    try {
      const result = asRecord(await process.request({ op: "open", task_id: taskId }), "open");
      const sessionId = asString(result.session, "session");
      const scenarioId = asString(result.scenario_id, "scenario");
      this.bound.set(sessionId, process);
      this.scenarios.set(sessionId, scenarioId);
      return {
        sessionId,
        taskId: asString(result.task_id, "task"),
        instruction: asString(result.instruction, "instruction"),
        supervisor: supervisorOf(result.supervisor),
        appDescriptions: appsOf(result.app_descriptions),
        scenarioId,
      };
    } catch (error) {
      this.release(process);
      throw error;
    }
  }

  async exec(sessionId: string, code: string): Promise<ExecResult> {
    const process = this.processFor(sessionId);
    const result = asRecord(
      await process.request({ op: "exec", session: sessionId, code }),
      "exec",
    );
    return {
      output: asString(result.output, "output"),
      completed: result.completed === true,
    };
  }

  async close(sessionId: string): Promise<TaskScore> {
    const process = this.bound.get(sessionId);
    if (!process) throw new Error("Unknown environment session.");
    const scenarioId = this.scenarios.get(sessionId) ?? "";
    try {
      const result = asRecord(await process.request({ op: "close", session: sessionId }), "close");
      return {
        success: result.success === true,
        passCount: numberField(result.pass_count),
        failCount: numberField(result.fail_count),
        numTests: numberField(result.num_tests),
        difficulty: typeof result.difficulty === "number" ? result.difficulty : null,
        scenarioId,
      };
    } finally {
      this.bound.delete(sessionId);
      this.scenarios.delete(sessionId);
      this.release(process);
    }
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
    const process = this.processFor(sessionId);
    const result = asRecord(
      await process.request({ op: "render", session: sessionId, prompt_path: promptPath }),
      "render",
    );
    return messagesOf(result.messages);
  }

  async closeAll(): Promise<void> {
    const processes = this.all.splice(0);
    this.idle.splice(0);
    await Promise.all(processes.map((process) => process.stop()));
    this.bound.clear();
  }

  private processFor(sessionId: string): BridgeProcess {
    const process = this.bound.get(sessionId);
    if (!process) throw new Error("Unknown environment session.");
    return process;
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
    const ready = this.idle.pop();
    if (ready) return ready;
    if (this.all.length < this.size) {
      const created = this.spawn();
      this.all.push(created);
      return created;
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private release(process: BridgeProcess): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(process);
    else this.idle.push(process);
  }

  private spawn(): BridgeProcess {
    const env = { ...this.parentEnv };
    delete env.AZURE_OPENAI_API_KEY;
    delete env.OPENAI_API_KEY;
    env.APPWORLD_ROOT = this.appworldRoot;
    env.PYTHONUNBUFFERED = "1";
    const child = spawn(this.python, [this.bridgePath], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new BridgeProcess(child);
  }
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

export interface FakeTask {
  instruction: string;
  successOnComplete: boolean;
}

export class FakeEnv implements EnvClient {
  readonly solutionCalls: string[] = [];
  readonly splitCalls: string[] = [];
  private sessions = new Map<
    string,
    { taskId: string; completed: boolean; next: number }
  >();
  private nextSession = 1;

  constructor(
    private readonly splits: Record<AllowedSplit, readonly string[]>,
    private readonly tasks: (taskId: string) => FakeTask = () => ({
      instruction: "Complete the task.",
      successOnComplete: true,
    }),
    private readonly solutions: (taskId: string) => DemoExample = (taskId) => ({
      taskId,
      instruction: `Solve ${taskId}`,
      code: "apis.supervisor.complete_task()",
    }),
  ) {}

  async split(name: AllowedSplit): Promise<string[]> {
    assertAllowedSplit(name);
    this.splitCalls.push(name);
    return [...this.splits[name]];
  }

  async open(taskId: string): Promise<TaskView & { sessionId: string }> {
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
      },
      scenarioId: taskId.slice(0, Math.max(0, taskId.lastIndexOf("_"))) || taskId,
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
    this.sessions.delete(sessionId);
    const task = this.tasks(session.taskId);
    const success = session.completed && task.successOnComplete;
    return {
      success,
      passCount: success ? 1 : 0,
      failCount: success ? 0 : 1,
      numTests: 1,
      difficulty: 1,
      scenarioId: session.taskId.slice(0, Math.max(0, session.taskId.lastIndexOf("_"))) || session.taskId,
    };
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
