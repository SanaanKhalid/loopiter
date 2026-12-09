import { readdir } from "node:fs/promises";
import { join } from "node:path";

const RAW_LOG_NAMES = new Set(["environment_io.md", "api_calls.jsonl"]);

/**
 * Raw AppWorld logs under experiments/outputs. These files are not harness
 * artifacts and are not copied into reports or uploads.
 */
export function isRawAppWorldLog(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (RAW_LOG_NAMES.has(base)) return true;
  const marker = "experiments/outputs/";
  const at = normalized.indexOf(marker);
  if (at === -1) return false;
  const rest = normalized.slice(at + marker.length);
  return rest.split("/").includes("logs");
}

/** Files that may be copied into a report directory or an upload. */
export async function collectHarnessArtifacts(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (entry.isFile() && !isRawAppWorldLog(path)) found.push(path);
    }
  }
  await walk(root);
  return found;
}
