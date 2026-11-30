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
  const pythonRoots = [...new Set(roots.pythonRoots.filter((root) => root.length > 0))];
  const lines = [
    "(version 1)",
    "(deny default)",
    "; Inherited pipes have no path. Without this, the interpreter cannot read or write stdio.",
    "(allow file-read* file-write* file-ioctl",
    "    (vnode-type PIPE)",
    "    (vnode-type SOCKET)",
    "    (vnode-type CHARACTER-DEVICE)",
    ")",
    "(allow system-fcntl)",
    "(allow file-read* file-map-executable",
    '    (subpath "/usr")',
    '    (subpath "/bin")',
    '    (subpath "/sbin")',
    '    (subpath "/System")',
    '    (subpath "/Library")',
    '    (subpath "/private/etc")',
    '    (subpath "/opt/homebrew")',
    '    (subpath "/usr/local")',
    '    (subpath "/dev/fd")',
    '    (literal "/dev/null")',
    '    (literal "/dev/zero")',
    '    (literal "/dev/urandom")',
    '    (literal "/dev/dtracehelper")',
    '    (literal "/dev/autofs_nowait")',
    ")",
    '(allow file-ioctl (literal "/dev/null"))',
    '(allow file-ioctl (literal "/dev/dtracehelper"))',
    '(allow file-write* (literal "/dev/null"))',
    '(allow file-read* file-write* file-ioctl (subpath "/dev/fd"))',
    "(allow mach-lookup",
    '    (global-name "com.apple.system.logger")',
    '    (global-name "com.apple.logd")',
    '    (global-name "com.apple.system.notification_center")',
    '    (global-name "com.apple.CoreServices.coreservicesd")',
    '    (global-name "com.apple.distributed_notifications@Uv3")',
    ")",
    "(allow ipc-posix-shm*)",
    "(allow system-socket)",
  ];
  const writable = [...pythonRoots, roots.appworldRoot, roots.tempDir].filter((root) => root.length > 0);
  for (const root of writable) {
    lines.push(`(allow file-read* file-write* file-map-executable (subpath ${sbplString(root)}))`);
  }
  if (roots.bridgePath) {
    lines.push(`(allow file-read* file-map-executable (literal ${sbplString(roots.bridgePath)}))`);
  }
  // Later rules win. Deny the home directory after the temp allow, then open
  // the AppWorld root and the interpreter again when they live under home.
  for (const path of [
    roots.home,
    `${roots.home}/.azure`,
    `${roots.home}/.config`,
    `${roots.home}/.ssh`,
    `${roots.home}/.aws`,
    `${roots.home}/.docker`,
  ]) {
    lines.push(`(deny file-read* file-write* file-map-executable (subpath ${sbplString(path)}))`);
  }
  for (const root of [...pythonRoots, roots.appworldRoot].filter((root) => root.length > 0)) {
    lines.push(`(allow file-read* file-write* file-map-executable (subpath ${sbplString(root)}))`);
  }
  if (roots.bridgePath) {
    lines.push(`(allow file-read* file-map-executable (literal ${sbplString(roots.bridgePath)}))`);
  }
  lines.push(
    "(allow process-exec)",
    "(allow process-fork)",
    "(deny process-info*)",
    "(allow process-info* (target self))",
    "(allow signal (target self))",
    "(deny network-inbound)",
    "(deny network-outbound)",
    "(deny network-bind)",
    "(allow sysctl-read)",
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
