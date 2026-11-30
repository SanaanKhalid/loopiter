import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
    await mkdir(join(home, ".azure"), { recursive: true });
    await mkdir(join(home, ".config", "gh"), { recursive: true });
    await mkdir(join(home, ".ssh"), { recursive: true });
    await mkdir(appworld, { recursive: true });
    await writeFile(join(home, ".azure", "canary"), "azure-canary");
    await writeFile(join(home, ".config", "gh", "canary"), "gh-canary");
    await writeFile(join(home, ".ssh", "canary"), "ssh-canary");
    const bridge = join(repoRoot(import.meta.url), "benchmarks/appworld/bridge.py");
    const python = process.env.APPWORLD_PYTHON || "python3";
    process.env.CANARY_PARENT = "parent-canary";
    const pythonRoots = resolvePythonRoots(python);
    const binary = pythonRoots[0];
    if (!binary) throw new Error("Python executable was not resolved.");
    const profile = sandboxProfile({
      appworldRoot: appworld,
      pythonRoots,
      bridgePath: bridge,
      home,
      tempDir: tmpdir(),
      checkoutRoot: repoRoot(import.meta.url),
    });
    const profilePath = join(root, "profile.sb");
    await writeFile(profilePath, profile);
    const child = spawn(
      "/usr/bin/sandbox-exec",
      ["-f", profilePath, "--", binary, bridge, "--worker"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: home,
          APPWORLD_ROOT: appworld,
          TMPDIR: tmpdir(),
          LANG: process.env.LANG,
          PYTHONUNBUFFERED: "1",
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
          LOOPITER_BRIDGE_TEST: "1",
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
        wrote: boolean;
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
    assert.equal(parsed.result.wrote, true);
    assert.equal(parsed.result.ps_sees_canary, false);
    assert.equal(stdout.includes("parent-canary"), false);
  },
);
