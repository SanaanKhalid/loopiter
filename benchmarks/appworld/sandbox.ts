import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

export interface SandboxRoots {
  appworldRoot: string;
  pythonRoots: readonly string[];
  bridgePath: string;
  home: string;
  tempDir: string;
  /** Checkout to keep closed, aside from the bridge script itself. */
  checkoutRoot?: string;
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
 * Reads and writes are limited to the AppWorld root, the Python prefix,
 * and the system locations a local interpreter needs.
 */
export function sandboxProfile(roots: SandboxRoots): string {
  const pythonRoots = [
    ...new Set(roots.pythonRoots.filter((root) => root.length > 0).map(canonicalPath)),
  ];
  const appworldRoot = canonicalPath(roots.appworldRoot);
  const tempDir = canonicalPath(roots.tempDir);
  const home = canonicalPath(roots.home);
  const bridgePath = canonicalPath(roots.bridgePath);
  const checkoutRoot = roots.checkoutRoot ? canonicalPath(roots.checkoutRoot) : "";
  const lines = ["(version 1)", "(allow default)"];
  const allow = (path: string, literal = false) => {
    const filter = literal ? "literal" : "subpath";
    lines.push(
      `(allow file-read* file-write* file-map-executable (${filter} ${sbplString(path)}))`,
    );
  };
  for (const root of [...pythonRoots, appworldRoot, tempDir].filter((root) => root.length > 0)) {
    allow(root);
  }
  if (bridgePath) allow(bridgePath, true);
  // A later rule wins. Close home after the temp allow, because the temp
  // directory can contain it, then open the interpreter and AppWorld root again.
  for (const path of [
    home,
    `${home}/.azure`,
    `${home}/.config`,
    `${home}/.ssh`,
    `${home}/.aws`,
    `${home}/.docker`,
  ]) {
    lines.push(`(deny file-read* file-write* file-map-executable (subpath ${sbplString(path)}))`);
  }
  if (checkoutRoot) {
    lines.push(
      `(deny file-read* file-write* file-map-executable (subpath ${sbplString(checkoutRoot)}))`,
    );
  }
  for (const root of [...pythonRoots, appworldRoot].filter((root) => root.length > 0)) {
    allow(root);
  }
  if (bridgePath) {
    lines.push(`(allow file-read* file-map-executable (literal ${sbplString(bridgePath)}))`);
  }
  lines.push(
    "(deny process-info*)",
    "(allow process-info* (target self))",
    "(deny signal)",
    "(allow signal (target self))",
    "(deny network-inbound)",
    "(deny network-outbound)",
    "(deny network-bind)",
    '(deny sysctl-read (sysctl-name "kern.procargs2"))',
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
