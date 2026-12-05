import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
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
