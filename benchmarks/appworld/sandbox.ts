import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

export interface SandboxRoots {
  appworldRoot: string;
  pythonRoots: readonly string[];
  bridgePath: string;
  home: string;
  tempDir: string;
}

/** Quote a path for an SBPL string. */
export function sbplString(path: string): string {
  return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Seatbelt profile for the bridge process and the workers it spawns.
 * Reads and writes are limited to the AppWorld root, the Python prefix,
 * and the system locations a local interpreter needs.
 */
export function sandboxProfile(roots: SandboxRoots): string {
  const allow = [...new Set(roots.pythonRoots.filter((root) => root.length > 0)), roots.appworldRoot, roots.tempDir];
  const lines = [
    "(version 1)",
    "(deny default)",
    "(allow file-read*",
    '    (subpath "/usr")',
    '    (subpath "/bin")',
    '    (subpath "/System")',
    '    (subpath "/Library")',
    '    (subpath "/private/etc")',
    '    (subpath "/opt/homebrew")',
    '    (subpath "/usr/local")',
    '    (literal "/dev/null")',
    '    (literal "/dev/zero")',
    '    (literal "/dev/urandom")',
    '    (literal "/dev/dtracehelper")',
    ")",
    "(allow file-read-metadata)",
    "(allow file-ioctl (literal \"/dev/null\"))",
    "(allow file-write* (literal \"/dev/null\"))",
    `(deny file-read* file-write* (subpath ${sbplString(roots.home)}))`,
    `(deny file-read* file-write* (subpath ${sbplString(`${roots.home}/.azure`)}))`,
    `(deny file-read* file-write* (subpath ${sbplString(`${roots.home}/.config`)}))`,
    `(deny file-read* file-write* (subpath ${sbplString(`${roots.home}/.ssh`)}))`,
    `(deny file-read* file-write* (subpath ${sbplString(`${roots.home}/.aws`)}))`,
    `(deny file-read* file-write* (subpath ${sbplString(`${roots.home}/.docker`)}))`,
  ];
  for (const root of allow) {
    lines.push(`(allow file-read* file-write* (subpath ${sbplString(root)}))`);
  }
  if (roots.bridgePath) lines.push(`(allow file-read* (literal ${sbplString(roots.bridgePath)}))`);
  lines.push(
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target self))",
    "(deny process-info*)",
    "(deny signal)",
    '(deny sysctl-read (sysctl-name "kern.procargs2"))',
    "(deny network*)",
    "(allow sysctl-read)",
  );
  return `${lines.join("\n")}\n`;
}

export function resolvePythonRoots(python: string): string[] {
  const script =
    "import json,os,sys; print(json.dumps([os.path.realpath(sys.executable), sys.prefix, sys.base_prefix]))";
  const raw = execFileSync(python, ["-c", script], { encoding: "utf8" });
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error("Python prefix probe failed.");
  const roots = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== "string" || item.length === 0) continue;
    const real = existsSync(item) ? realpathSync(item) : item;
    roots.add(real);
    const cellar = real.match(/^(.*\/Cellar\/python@[^/]+\/[^/]+)/);
    if (cellar?.[1]) roots.add(cellar[1]);
    const framework = real.match(/^(.*\/Frameworks\/Python\.framework\/Versions\/[^/]+)/);
    if (framework?.[1]) roots.add(framework[1]);
  }
  const binary = roots.values().next().value;
  if (typeof binary === "string") roots.add(dirname(binary));
  return [...roots];
}

export function resolveSandbox(input: {
  platform: string;
  noSandbox: boolean;
  sandboxExec: boolean;
}): { enabled: boolean; warning: string | null } {
  if (input.platform === "darwin") {
    if (input.noSandbox) return { enabled: false, warning: "Sandboxed execution is off." };
    if (!input.sandboxExec)
      throw new Error(
        "sandbox-exec is unavailable. Pass --no-sandbox to run without sandboxed execution.",
      );
    return { enabled: true, warning: null };
  }
  if (!input.noSandbox)
    throw new Error(
      "Sandboxed execution is unavailable on this platform. Pass --no-sandbox to run without it.",
    );
  return { enabled: false, warning: "Sandboxed execution is off." };
}
