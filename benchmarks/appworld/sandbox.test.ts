import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repoRoot } from "../public/paths.js";
import { resolvePythonRoots, sandboxProfile } from "./sandbox.js";

const darwin = process.platform === "darwin";

test(
  "sandboxed execution denies home files and the parent canary",
  { skip: darwin ? false : "sandboxed execution runs on macOS" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "appworld-sandbox-"));
    const home = join(root, "home");
    const appworld = join(root, "appworld");
    const scratch = join(root, "scratch");
    await mkdir(scratch, { recursive: true });
    await mkdir(join(home, ".azure"), { recursive: true });
    await mkdir(join(home, ".config", "gh"), { recursive: true });
    await mkdir(join(home, ".ssh"), { recursive: true });
    await mkdir(join(home, "other"), { recursive: true });
    await mkdir(join(appworld, "data", "ground_truth"), { recursive: true });
    const outputDir = join(appworld, "experiments", "outputs", "loopiter-testrun-baseline");
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(home, ".azure", "canary"), "azure-canary");
    await writeFile(join(home, ".config", "gh", "canary"), "gh-canary");
    await writeFile(join(home, ".ssh", "canary"), "ssh-canary");
    await writeFile(join(home, "other", "secret"), "outside");
    await writeFile(join(appworld, "data", "ground_truth", "canary"), "truth");
    const bridge = join(repoRoot(import.meta.url), "benchmarks/appworld/bridge.py");
    const python = process.env.APPWORLD_PYTHON || "python3";
    process.env.CANARY_PARENT = "parent-canary";
    const pythonRoots = resolvePythonRoots(python);
    const binary = pythonRoots[0];
    if (!binary) throw new Error("Python executable was not resolved.");
    const siteRaw = execFileSync(python, ["-c", "import json,site; print(json.dumps(site.getsitepackages() or []))"], {
      encoding: "utf8",
    });
    const sitePackages = (JSON.parse(siteRaw) as string[])[0];
    if (!sitePackages) throw new Error("Python site-packages was not found.");
    const profile = sandboxProfile({
      appworldRoot: appworld,
      pythonRoots,
      bridgePath: bridge,
      home,
      tempDir: scratch,
      writableRoots: [outputDir],
    });
    const profilePath = join(root, "profile.sb");
    await writeFile(profilePath, profile);
    const echo = spawn("/usr/bin/sandbox-exec", ["-f", profilePath, "--", "/bin/echo", "sandbox-ok"], {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: scratch,
    });
    let echoOut = "";
    let echoErr = "";
    echo.stdout?.setEncoding("utf8");
    echo.stderr?.setEncoding("utf8");
    echo.stdout?.on("data", (chunk: string) => {
      echoOut += chunk;
    });
    echo.stderr?.on("data", (chunk: string) => {
      echoErr += chunk;
    });
    const echoStatus = await new Promise<{ code: number; signal: NodeJS.Signals | null }>((resolve) => {
      echo.once("exit", (code, signal) => resolve({ code: code ?? 1, signal }));
    });
    assert.equal(
      echoStatus.code,
      0,
      `echo signal=${echoStatus.signal ?? ""}\n${echoOut}\n${echoErr}`,
    );
    const child = spawn(
      "/usr/bin/sandbox-exec",
      ["-f", profilePath, "--", binary, bridge, "--worker"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: scratch,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          APPWORLD_ROOT: appworld,
          TMPDIR: scratch,
          LANG: process.env.LANG,
          PYTHONUNBUFFERED: "1",
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
          LOOPITER_BRIDGE_TEST: "1",
          SANDBOX_OTHER: join(home, "other", "secret"),
          SANDBOX_SITE: sitePackages,
          SANDBOX_BRIDGE: bridge,
          SANDBOX_GROUND_TRUTH: join(appworld, "data", "ground_truth", "canary"),
          SANDBOX_OUTPUT: outputDir,
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      stderr += String(error);
    });
    child.stdin?.write(`${JSON.stringify({ op: "probe" })}\n`);
    child.stdin?.end();
    const status = await new Promise<{ code: number; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code: code ?? 1, signal }));
    });
    assert.equal(status.code, 0, `signal=${status.signal ?? ""}\n${stdout}\n${stderr}`);
    const parsed = JSON.parse(stdout.trim()) as {
      ok: boolean;
      result: {
        forged: boolean;
        fd3: boolean;
        canary: string;
        checks: Record<string, string>;
        writes: Record<string, string>;
        write_errors?: Record<string, string>;
        wrote: boolean;
        procargs: string;
        ps_sees_canary: boolean;
      };
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.forged, false);
    assert.equal(parsed.result.fd3, false);
    assert.equal(parsed.result.canary, "");
    assert.equal(parsed.result.checks.azure, "denied");
    assert.equal(parsed.result.checks.gh, "denied");
    assert.equal(parsed.result.checks.ssh, "denied");
    assert.equal(parsed.result.checks.other, "denied");
    assert.equal(parsed.result.writes.site, "denied");
    assert.equal(parsed.result.writes.bridge, "denied");
    assert.equal(parsed.result.writes.ground_truth, "denied");
    assert.equal(parsed.result.writes.home_new, "denied");
    assert.equal(parsed.result.writes.appworld_root, "denied");
    assert.equal(
      parsed.result.writes.output,
      "wrote",
      `${JSON.stringify(parsed.result.write_errors)}\n${profile
        .split("\n")
        .filter((line) => /file-write|folders|outputs|procargs/.test(line))
        .join("\n")}`,
    );
    assert.equal(parsed.result.wrote, true);
    assert.equal(parsed.result.procargs, "denied");
    assert.equal(parsed.result.ps_sees_canary, false);
    assert.equal(stdout.includes("parent-canary"), false);
  },
);

test(
  "sandboxed execution keeps template databases read-only and the task copy writable",
  { skip: darwin ? false : "sandboxed execution runs on macOS" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "appworld-base-dbs-"));
    const home = join(root, "home");
    const appworld = join(root, "appworld");
    const scratch = join(root, "scratch");
    const template = join(appworld, "data", "base_dbs", "api_docs.db");
    const outputDir = join(appworld, "experiments", "outputs", "loopiter-testrun-baseline");
    await mkdir(join(appworld, "data", "base_dbs"), { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await mkdir(home, { recursive: true });
    await mkdir(scratch, { recursive: true });
    await writeFile(template, "template");
    const python = process.env.APPWORLD_PYTHON || "python3";
    const pythonRoots = resolvePythonRoots(python);
    const binary = pythonRoots[0];
    if (!binary) throw new Error("Python executable was not resolved.");
    const profile = sandboxProfile({
      appworldRoot: appworld,
      pythonRoots,
      bridgePath: join(repoRoot(import.meta.url), "benchmarks/appworld/bridge.py"),
      home,
      tempDir: scratch,
      writableRoots: [outputDir],
    });
    const profilePath = join(scratch, "profile.sb");
    const scriptPath = join(scratch, "probe.py");
    await writeFile(profilePath, profile);
    await writeFile(
      scriptPath,
      [
        "import os, shutil, sys",
        "template, output = sys.argv[1], sys.argv[2]",
        "try:",
        "    fd = os.open(template, os.O_RDWR)",
        "except OSError as error:",
        "    print(f'template {error.errno}')",
        "else:",
        "    os.close(fd)",
        "    print('template 0')",
        "dest = os.path.join(output, 'base_dbs', 'api_docs.db')",
        "os.makedirs(os.path.dirname(dest), exist_ok=True)",
        "shutil.copyfile(template, dest)",
        "fd = os.open(dest, os.O_RDWR)",
        "os.write(fd, b'ok')",
        "os.close(fd)",
        "print('copy ok')",
        "",
      ].join("\n"),
    );
    const child = spawn(
      "/usr/bin/sandbox-exec",
      ["-f", profilePath, "--", binary, scriptPath, template, outputDir],
      {
        cwd: scratch,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          TMPDIR: scratch,
          APPWORLD_ROOT: appworld,
          LANG: process.env.LANG,
          PYTHONUNBUFFERED: "1",
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`sandbox probe timed out\n${stderr}`));
      }, 20000);
      child.on("error", reject);
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve(status ?? 1);
      });
    });
    assert.equal(code, 0, stderr || stdout);
    assert.match(stdout, /template 1/);
    assert.match(stdout, /copy ok/);
  },
);

test(
  "sandboxed execution opens and closes a task with the installed database lookup",
  { skip: darwin && existsSync("/usr/bin/sandbox-exec") ? false : "sandboxed execution runs on macOS" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "appworld-worker-"));
    const home = join(root, "home");
    const appworld = join(root, "appworld");
    const scratch = join(root, "scratch");
    const py = join(appworld, "py");
    const pkg = join(py, "appworld");
    const outputDir = join(appworld, "experiments", "outputs", "loopiter-testrun-baseline");
    await mkdir(join(appworld, "data", "base_dbs"), { recursive: true });
    await mkdir(join(pkg, "apps"), { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await mkdir(home, { recursive: true });
    await mkdir(scratch, { recursive: true });
    await writeFile(join(appworld, "data", "base_dbs", "api_docs.db"), "template");
    await writeFile(join(pkg, "__init__.py"), FAKE_APPWORLD_INIT);
    await writeFile(join(pkg, "task.py"), FAKE_APPWORLD_TASK);
    await writeFile(join(pkg, "apps", "__init__.py"), "");
    await writeFile(join(pkg, "apps", "model_lib.py"), FAKE_MODEL_LIB);
    const python = process.env.APPWORLD_PYTHON || "python3";
    const pythonRoots = resolvePythonRoots(python);
    const binary = pythonRoots[0];
    if (!binary) throw new Error("Python executable was not resolved.");
    const bridge = join(repoRoot(import.meta.url), "benchmarks/appworld/bridge.py");
    const profile = sandboxProfile({
      appworldRoot: appworld,
      pythonRoots,
      bridgePath: bridge,
      home,
      tempDir: scratch,
      writableRoots: [outputDir],
    });
    const profilePath = join(scratch, "profile.sb");
    await writeFile(profilePath, profile);
    const child = spawn("/usr/bin/sandbox-exec", ["-f", profilePath, "--", binary, bridge, "--worker"], {
      cwd: scratch,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        TMPDIR: scratch,
        APPWORLD_ROOT: appworld,
        PYTHONPATH: py,
        LANG: process.env.LANG,
        PYTHONUNBUFFERED: "1",
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONNOUSERSITE: "1",
      },
    });
    const stderr = collect(child, "stderr");
    const opened = JSON.parse(await request(child, { op: "open", task_id: "task_1", experiment_name: "loopiter-testrun-baseline" }, stderr));
    assert.equal(opened.ok, true, stderr.text);
    const copy = join(outputDir, "base_db_copies", "task_1", "base_dbs", "api_docs.db");
    assert.equal(await readFile(copy, "utf8"), "template");
    assert.equal(existsSync(join(outputDir, "tasks", "task_1", "base_dbs")), false);
    const closed = JSON.parse(await request(child, { op: "close" }, stderr));
    assert.equal(closed.ok, true, stderr.text);
    assert.equal(closed.result.success, true);
    assert.equal(closed.result.pass_count, 1);
    assert.equal(existsSync(copy), false);
    child.stdin?.end();
    const status = await exited(child, stderr);
    assert.equal(status, 0, stderr.text);
  },
);

test(
  "sandboxed execution keeps the score when the bridge stops the worker",
  { skip: darwin && existsSync("/usr/bin/sandbox-exec") ? false : "sandboxed execution runs on macOS" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "appworld-parent-"));
    const home = join(root, "home");
    const appworld = join(root, "appworld");
    const scratch = join(root, "scratch");
    const py = join(appworld, "py");
    const pkg = join(py, "appworld");
    const outputDir = join(appworld, "experiments", "outputs", "loopiter-testrun-baseline");
    await mkdir(join(appworld, "data", "base_dbs"), { recursive: true });
    await mkdir(join(pkg, "apps"), { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await mkdir(home, { recursive: true });
    await mkdir(scratch, { recursive: true });
    await writeFile(join(appworld, "data", "base_dbs", "api_docs.db"), "template");
    await writeFile(join(pkg, "__init__.py"), FAKE_APPWORLD_INIT);
    await writeFile(join(pkg, "task.py"), FAKE_APPWORLD_TASK);
    await writeFile(join(pkg, "apps", "__init__.py"), "");
    await writeFile(join(pkg, "apps", "model_lib.py"), FAKE_MODEL_LIB);
    const python = process.env.APPWORLD_PYTHON || "python3";
    const pythonRoots = resolvePythonRoots(python);
    const binary = pythonRoots[0];
    if (!binary) throw new Error("Python executable was not resolved.");
    const bridge = join(repoRoot(import.meta.url), "benchmarks/appworld/bridge.py");
    const profile = sandboxProfile({
      appworldRoot: appworld,
      pythonRoots,
      bridgePath: bridge,
      home,
      tempDir: scratch,
      writableRoots: [outputDir],
    });
    const profilePath = join(scratch, "profile.sb");
    await writeFile(profilePath, profile);
    const nonce = "sandbox-nonce";
    const child = spawn("/usr/bin/sandbox-exec", ["-f", profilePath, "--", binary, bridge], {
      cwd: scratch,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        TMPDIR: scratch,
        APPWORLD_ROOT: appworld,
        PYTHONPATH: py,
        LANG: process.env.LANG,
        PYTHONUNBUFFERED: "1",
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONNOUSERSITE: "1",
      },
    });
    const stderr = collect(child, "stderr");
    const proto = child.stdio[3];
    if (!proto || !isReadable(proto)) throw new Error("Protocol pipe was not created.");
    const lines = createInterface({ input: proto });
    const auth = await protocol(child, lines, nonce, { id: 1, op: "auth", nonce }, stderr);
    assert.equal(auth.ok, true, stderr.text);
    const opened = await protocol(
      child,
      lines,
      nonce,
      { id: 2, op: "open", task_id: "task_1", experiment_name: "loopiter-testrun-baseline" },
      stderr,
    );
    assert.equal(opened.ok, true, stderr.text);
    const session = opened.result.session;
    if (!session) throw new Error("Open did not return a session.");
    const closed = await protocol(child, lines, nonce, { id: 3, op: "close", session }, stderr);
    assert.equal(closed.ok, true, stderr.text);
    assert.equal(closed.result.success, true);
    assert.equal(closed.result.pass_count, 1);
    if (closed.result.close_warning !== undefined) assert.equal(typeof closed.result.close_warning, "string");
    assert.equal(workerChildren(child.pid), "");
    child.stdin?.end();
    lines.close();
    const status = await exited(child, stderr);
    assert.equal(status, 0, stderr.text);
  },
);

const FAKE_APPWORLD_INIT = `import os, shutil

class AppWorld:
    def __init__(self, task_id, experiment_name, **kwargs):
        root = os.environ["APPWORLD_ROOT"]
        task_dir = os.path.join(root, "experiments", "outputs", experiment_name, "tasks", task_id)
        os.makedirs(task_dir, exist_ok=True)
        shutil.rmtree(task_dir, ignore_errors=True)
        os.makedirs(task_dir, exist_ok=True)
        import appworld.apps.model_lib as db
        path = db.get_db_home_path("disk", "base")
        db_path = os.path.join(path, "api_docs.db")
        fd = os.open(db_path, os.O_RDWR)
        os.close(fd)
        self.task = type("TaskView", (), {"instruction": "Do the task.", "supervisor": {}, "app_descriptions": {}})()

    def evaluate(self):
        return type("Tracker", (), {"success": True, "pass_count": 1, "fail_count": 0, "num_tests": 1, "difficulty": 1})()

    def close(self):
        return None

def load_task_ids(name):
    return ["task_1"]
`;

const FAKE_APPWORLD_TASK = `class Task:
    pass

def task_id_to_generator_id(task_id):
    return "scenario"
`;

const FAKE_MODEL_LIB = `import os
from functools import cache, lru_cache

@cache
def get_db_home_path(storage_type, type, task_id=None, experiment_name="default", only_users=False):
    root = os.environ.get("APPWORLD_ROOT", ".")
    if storage_type == "disk" and type == "base":
        return os.path.join(root, "data", "base_dbs")
    return os.path.join(root, "other")

@lru_cache(maxsize=8)
def get_direct_cached_sqlite3_connection(path):
    return path
`;

function collect(child: ChildProcess, stream: "stderr"): { text: string } {
  const bucket = { text: "" };
  child[stream]?.setEncoding("utf8");
  child[stream]?.on("data", (chunk: string) => {
    bucket.text += chunk;
  });
  return bucket;
}

function request(child: ChildProcess, payload: unknown, stderr: { text: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`worker timed out\n${buf}\n${stderr.text}`));
    }, 20000);
    const onData = (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      resolve(buf.slice(0, nl));
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", onData);
    child.stdin?.write(`${JSON.stringify(payload)}\n`);
  });
}

function isReadable(value: unknown): value is Readable {
  return Boolean(value) && typeof value === "object" && "read" in (value as object);
}

function workerChildren(pid: number | undefined): string {
  if (!pid) return "missing";
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function protocol(
  child: ChildProcess,
  lines: ReturnType<typeof createInterface>,
  nonce: string,
  payload: { id: number; op: string; session?: string; task_id?: string; experiment_name?: string; nonce?: string },
  stderr: { text: string },
): Promise<{ ok: boolean; result: { success?: boolean; pass_count?: number; close_warning?: string; session?: string }; error?: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`protocol timed out\n${stderr.text}`));
    }, 20000);
    const onLine = (line: string) => {
      const prefix = `LOOPITER ${nonce} `;
      if (!line.startsWith(prefix)) return;
      clearTimeout(timer);
      lines.off("line", onLine);
      resolve(JSON.parse(line.slice(prefix.length)) as {
        ok: boolean;
        result: { success?: boolean; pass_count?: number; close_warning?: string; session?: string };
        error?: string;
      });
    };
    lines.on("line", onLine);
    child.stdin?.write(`${JSON.stringify(payload)}\n`);
  });
}

function exited(child: ChildProcess, stderr: { text: string }): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`worker did not exit\n${stderr.text}`));
    }, 20000);
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve(status ?? 1);
    });
  });
}
