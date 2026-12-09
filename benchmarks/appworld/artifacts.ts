const RAW_LOG_NAMES = new Set(["environment_io.md", "api_calls.jsonl"]);

/**
 * Raw AppWorld logs under experiments/outputs. The same names elsewhere are
 * ordinary files. Reports do not copy this directory.
 */
export function isRawAppWorldLog(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const marker = "experiments/outputs/";
  const at = normalized.indexOf(marker);
  if (at === -1) return false;
  const rest = normalized.slice(at + marker.length);
  const base = rest.slice(rest.lastIndexOf("/") + 1);
  if (RAW_LOG_NAMES.has(base)) return true;
  return rest.split("/").includes("logs");
}
