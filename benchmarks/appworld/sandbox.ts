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

/** Both the symlink path and the path the kernel opens. */
function pathAliases(path: string): string[] {
  const canonical = canonicalPath(path);
  const aliases = new Set<string>();
  for (const value of [path, canonical]) {
    if (!value) continue;
    aliases.add(value);
    if (value.startsWith("/private/")) aliases.add(value.slice("/private".length));
    else if (/^\/(var|tmp|etc)(\/|$)/.test(value)) aliases.add(`/private${value}`);
    if (value.startsWith("/private/var/") || value.startsWith("/var/")) {
      if (value.startsWith("/private/")) aliases.add(`/System/Volumes/Data${value}`);
      if (value.startsWith("/var/")) aliases.add(`/System/Volumes/Data/private${value}`);
    }
  }
  return [...aliases];
}

/** Escape a path for a Seatbelt regular expression. */
export function sbplRegex(path: string): string {
  const escaped = path.replace(/[\\.^$*+?()[\]{}|]/g, "\\$&");
  return `(regex #"^${escaped}/.*")`;
}

function ancestors(path: string): string[] {
  const parts = path.split("/").filter((part) => part.length > 0);
  const chain: string[] = [];
  let current = "";
  for (const part of parts) {
    current += `/${part}`;
    chain.push(current);
  }
  return chain;
}

/**
 * Seatbelt profile for the bridge process and the workers it spawns.
 * Non-file operations stay available so the interpreter can start.
 * File reads are denied, then opened only for the interpreter, the bridge
 * script, AppWorld data, and the system paths needed to start. The root
 * directory itself is one of those paths. File writes are denied, then
 * opened only for a temporary directory and that run's output directory.
 * Directory lookup stays available along that path. Python prefixes, the
 * bridge script, and AppWorld task data stay read-only. A later rule wins.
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
  const writableAliases = [...new Set(writableRoots.flatMap((root) => pathAliases(root)))];
  const tempAliases = tempDir ? pathAliases(tempDir) : [];
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(deny file-read* (subpath "/"))',
    '(allow file-read* file-map-executable (literal "/"))',
    '(allow file-read-metadata file-test-existence (subpath "/"))',
    "(allow file-write* (vnode-type SOCKET))",
    "(allow file-write* (vnode-type TTY))",
    "(allow file-write* (vnode-type FIFO))",
  ];
  const read = (path: string, literal = false) => {
    const filter = literal ? "literal" : "subpath";
    for (const alias of literal ? [canonicalPath(path)] : pathAliases(path)) {
      lines.push(`(allow file-read* file-map-executable (${filter} ${sbplString(alias)}))`);
    }
  };
  for (const path of [
    "/usr",
    "/bin",
    "/sbin",
    "/System",
    "/Library",
    "/private",
    "/etc",
    "/opt",
    "/usr/local",
    "/dev",
    "/Applications",
  ]) {
    read(path);
  }
  lines.push(
    '(allow file-ioctl (literal "/dev/null"))',
    '(allow file-ioctl (literal "/dev/dtracehelper"))',
    '(allow file-write-data (literal "/dev/null") (literal "/dev/dtracehelper"))',
    '(allow file-test-existence (literal "/AppleInternal/XBS/.isChrooted"))',
  );
  for (const path of [home, `${home}/.azure`, `${home}/.config`, `${home}/.ssh`, `${home}/.aws`, `${home}/.docker`]) {
    if (!path) continue;
    for (const alias of pathAliases(path)) {
      lines.push(`(deny file-read* file-map-executable (subpath ${sbplString(alias)}))`);
    }
  }
  for (const root of pythonRoots) read(root);
  if (bridgePath) read(bridgePath, true);
  if (appworldRoot) read(appworldRoot);
  const lookupPaths = new Set<string>();
  for (const path of [...tempAliases, ...writableAliases]) {
    for (const ancestor of ancestors(path)) lookupPaths.add(ancestor);
  }
  for (const path of lookupPaths) {
    lines.push(`(allow file-read-metadata file-test-existence (literal ${sbplString(path)}))`);
  }
  for (const root of [...tempAliases, ...writableAliases]) {
    lines.push(`(allow file-write* ${sbplRegex(root)})`);
    lines.push(`(allow file-read* file-write* (subpath ${sbplString(root)}))`);
  }
  for (const root of pythonRoots) {
    for (const alias of pathAliases(root)) {
      lines.push(`(deny file-write* (subpath ${sbplString(alias)}))`);
    }
  }
  if (bridgePath) {
    lines.push(`(deny file-write* (literal ${sbplString(canonicalPath(bridgePath))}))`);
  }
  if (appworldRoot) {
    for (const alias of pathAliases(`${appworldRoot}/data`)) {
      lines.push(`(deny file-write* (subpath ${sbplString(alias)}))`);
    }
  }
  lines.push(
    "(deny process-info*)",
    "(allow process-info* (target self))",
    "(deny signal)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    "(deny sysctl-read",
    '    (sysctl-name "kern.procargs")',
    '    (sysctl-name "kern.procargs2")',
    '    (sysctl-name-prefix "kern.procargs"))',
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
