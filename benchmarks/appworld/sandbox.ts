import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

export interface SandboxRoots {
  appworldRoot: string;
  pythonRoots: readonly string[];
  bridgePath: string;
  home: string;
  tempDir: string;
  /** Per-run experiment output directories. These are the only writable task paths. */
  writableRoots?: readonly string[];
}

/** Quote a path for an SBPL string. */
export function sbplString(path: string): string {
  return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Seatbelt matches the path the kernel opens, after symlinks such as /var. */
function canonicalPath(path: string): string {
  if (!path) return path;
  try {
    return existsSync(path) ? realpathSync(path) : path;
  } catch {
    return path;
  }
}

/**
 * Seatbelt profile for the bridge process and the workers it spawns.
 * Non-file operations stay available so the interpreter can start.
 * File reads and writes are denied, then opened only for the interpreter,
 * the bridge script, AppWorld data, system libraries, a temporary directory,
 * and the per-run output directories. Python prefixes are read-only.
 * A later rule wins.
 */
export function sandboxProfile(roots: SandboxRoots): string {
  const pythonRoots = [
    ...new Set(roots.pythonRoots.filter((root) => root.length > 0).map(canonicalPath)),
  ];
  const appworldRoot = canonicalPath(roots.appworldRoot);
  const tempDir = canonicalPath(roots.tempDir);
  const home = canonicalPath(roots.home);
  const bridgePath = canonicalPath(roots.bridgePath);
  const writableRoots = [
    ...new Set((roots.writableRoots ?? []).filter((root) => root.length > 0).map(canonicalPath)),
  ];
  const readFilters = [
    "/usr",
    "/bin",
    "/sbin",
    "/System",
    "/Library",
    "/private",
    "/opt",
    "/usr/local",
    "/dev",
    "/Applications",
    ...pythonRoots,
    appworldRoot,
    tempDir,
    ...writableRoots,
  ]
    .filter((path) => path.length > 0)
    .map((path) => `(subpath ${sbplString(path)})`);
  if (bridgePath) readFilters.push(`(literal ${sbplString(bridgePath)})`);
  readFilters.push("(vnode-type SOCKET)", "(vnode-type TTY)");
  const writeFilters = [tempDir, ...writableRoots, "/dev/null"]
    .filter((path) => path.length > 0)
    .map((path) => (path === "/dev/null" ? `(literal ${sbplString(path)})` : `(subpath ${sbplString(path)})`));
  writeFilters.push("(vnode-type SOCKET)", "(vnode-type TTY)");
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-read*",
    "    (require-not",
    "        (require-any",
    ...readFilters.map((filter) => `            ${filter}`),
    "        )))",
    "(deny file-write*",
    "    (require-not",
    "        (require-any",
    ...writeFilters.map((filter) => `            ${filter}`),
    "        )))",
  ];
  for (const path of [home, `${home}/.azure`, `${home}/.config`, `${home}/.ssh`, `${home}/.aws`, `${home}/.docker`]) {
    lines.push(`(deny file-read* file-write* (subpath ${sbplString(path)}))`);
  }
  if (appworldRoot) {
    lines.push(`(allow file-read* file-map-executable (subpath ${sbplString(appworldRoot)}))`);
  }
  for (const root of pythonRoots) {
    lines.push(`(allow file-read* file-map-executable (subpath ${sbplString(root)}))`);
  }
  if (bridgePath) {
    lines.push(`(allow file-read* file-map-executable (literal ${sbplString(bridgePath)}))`);
  }
  for (const root of writableRoots) {
    lines.push(`(allow file-read* file-write* (subpath ${sbplString(root)}))`);
  }
  lines.push(
    "(deny process-info*)",
    "(allow process-info* (target self))",
    "(deny signal)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    '(deny sysctl-read (sysctl-name "kern.procargs2"))',
  );
  return `${lines.join("\n")}\n`;
}

export function resolvePythonRoots(python: string): string[] {
  const script =
    "import json,os,site,sys; roots=[os.path.realpath(sys.executable), sys.prefix, sys.base_prefix]; roots.extend(getattr(site, 'getsitepackages', lambda: [])()); print(json.dumps(roots))";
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
