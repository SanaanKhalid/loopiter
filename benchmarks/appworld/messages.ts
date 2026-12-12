import { createHash } from "node:crypto";
import { bulletsFor, formatScopedNotes, normalizeBulletText, type Playbook, type PlaybookBullet } from "../../src/playbook.js";
import type { DocLookup } from "./env.js";
import { projectedInputTokens } from "../kb-qa/live.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface TaskView {
  taskId: string;
  instruction: string;
  supervisor: {
    first_name: string;
    last_name: string;
    email: string;
    phone_number: string;
  };
  appDescriptions: Record<string, string>;
  scenarioId: string;
  /**
   * Account passwords and tokens the task already exposes.
   * Stored traces use these. The model prompt does not.
   */
  credentials?: readonly string[];
  apiNames?: readonly string[];
}

/**
 * Shared with bridge.py. Includes U+0085, U+001C–U+001F, and U+FEFF.
 */
const CREDENTIAL_WHITESPACE = new Set<number>([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x001c, 0x001d, 0x001e, 0x001f, 0x0020, 0x0085, 0x00a0,
  0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);

function stripCredential(value: string): string {
  const points = [...value];
  let start = 0;
  let end = points.length;
  const space = (point: string) => {
    const code = point.codePointAt(0);
    return code !== undefined && CREDENTIAL_WHITESPACE.has(code);
  };
  while (start < end && space(points[start]!)) start += 1;
  while (end > start && space(points[end - 1]!)) end -= 1;
  return points.slice(start, end).join("");
}

/**
 * A declared task credential long enough to redact.
 * Length is Unicode code points after the shared whitespace trim.
 * Values shorter than 4 code points are left alone, matching the harness secret list.
 * A value that is an ordinary word is still removed everywhere it appears in a stored trace.
 */
export function taskCredentialValue(value: string): string | null {
  const text = stripCredential(value);
  return [...text].length >= 4 ? text : null;
}

export interface DemoExample {
  taskId: string;
  instruction: string;
  code: string;
}

export function extractPython(text: string): string {
  const fenced = /```python[^\n]*\n([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]?.trim()) return fenced[1].trim();
  const partial = /```python[^\n]*\n([\s\S]*)$/i.exec(text);
  if (partial?.[1]?.trim()) return partial[1].trim();
  const generic = /```[^\n]*\n([\s\S]*?)```/.exec(text);
  if (generic?.[1] && /\bapis\.|\bprint\(/.test(generic[1])) return generic[1].trim();
  return "";
}

export function observationMessage(output: string): string {
  const body = output.endsWith("\n") ? output : `${output}\n`;
  return `Output:\n\`\`\`\n${body}\`\`\`\n\n`;
}

export function taskUserMessage(task: TaskView): string {
  const apps = Object.entries(task.appDescriptions)
    .map(([name, description]) => `- ${name}: ${description}`)
    .join("\n");
  return [
    `Task: ${task.instruction}`,
    `Supervisor: ${task.supervisor.first_name} ${task.supervisor.last_name} <${task.supervisor.email}>`,
    "Apps:",
    apps || "- supervisor: account and task completion",
    "Reply with one python code block.",
  ].join("\n");
}

export function plainMessages(system: string, task: TaskView, extraSystem = ""): ChatMessage[] {
  const body = extraSystem.trim() ? `${system}\n\n${extraSystem.trim()}` : system;
  return [
    { role: "system", content: body },
    { role: "user", content: taskUserMessage(task) },
  ];
}

export function appendSystem(messages: readonly ChatMessage[], extra: string): ChatMessage[] {
  const copy = messages.map((message) => ({ ...message }));
  const addition = extra.trim();
  if (!addition) return copy;
  const system = copy.find((message) => message.role === "system");
  if (system) system.content = `${system.content}\n\n${addition}`;
  else copy.unshift({ role: "system", content: addition });
  return copy;
}

export function demoBlock(demos: readonly DemoExample[]): string {
  if (demos.length === 0) return "";
  return demos
    .map(
      (demo) =>
        `Demonstration ${demo.taskId}\nTask: ${demo.instruction}\nSolution:\n\`\`\`python\n${demo.code}\n\`\`\``,
    )
    .join("\n\n");
}

export type PlaybookPlacement = "system" | "user";

/** Shown in both placements so the agent reads the playbook before acting. */
export const PLAYBOOK_USAGE_LINE =
  "Read the playbook first and apply the sections that match this task.";

export function playbookBlock(bullets: readonly string[]): string {
  if (bullets.length === 0) return "";
  return `${PLAYBOOK_USAGE_LINE}\nPlaybook:\n${bullets.map((bullet) => `- ${bullet}`).join("\n")}`;
}

/**
 * `system` appends the playbook to the system turn.
 * `user` inserts the same block as a user-turn notes message before the task.
 */
export function placePlaybook(
  messages: readonly ChatMessage[],
  bullets: readonly string[],
  placement: PlaybookPlacement = "system",
): ChatMessage[] {
  const block = playbookBlock(bullets);
  if (!block) return messages.map((message) => ({ ...message }));
  if (placement === "user") {
    const copy = messages.map((message) => ({ ...message }));
    const index = copy.findIndex((message) => message.role === "user");
    const note: ChatMessage = { role: "user", content: block };
    if (index === -1) copy.push(note);
    else copy.splice(index, 0, note);
    return copy;
  }
  return appendSystem(messages, block);
}

/**
 * Greedy pack in the given order. A demo that does not fit is skipped.
 * `exclude` drops that task so a train row never demonstrates itself.
 */
export function packDemos(
  candidates: readonly DemoExample[],
  budgetTokens: number,
  exclude?: string,
): DemoExample[] {
  if (!Number.isInteger(budgetTokens) || budgetTokens < 1)
    throw new Error("Demo token budget must be a positive integer.");
  const packed: DemoExample[] = [];
  for (const demo of candidates) {
    if (demo.taskId === exclude) continue;
    if (!demo.code.trim() || !demo.instruction.trim()) continue;
    const next = [...packed, demo];
    if (projectedInputTokens(demoBlock(next)) > budgetTokens) continue;
    packed.push(demo);
  }
  return packed;
}

/** Only the initial instruction and app list are observable to retrieval. */
export function retrieveBullets(
  book: Playbook,
  task: Pick<TaskView, "instruction" | "appDescriptions">,
  { max = 2 } = {},
) {
  const apps = new Set(Object.keys(task.appDescriptions).map((app) => app.toLowerCase()));
  const candidates = book.bullets.map((bullet) => {
    const tags = new Set<string>();
    const text = normalizeBulletText(bullet.text);
    for (const [, app] of text.matchAll(/(?<![\w.])(?:apis\.)?([a-z_]\w*)\.[a-z_]\w*(?!\w|\.\w)/g)) {
      if (apps.has(app!) && app !== "supervisor" && app !== "api_docs") tags.add(app!);
    }
    return { bullet, tags };
  });
  const tagApps = new Set(candidates.flatMap(({ tags }) => [...tags]));
  const named = new Set([...tagApps].filter((app) => {
    const pattern = app.replaceAll("_", "(?:_|\\s+)?");
    return new RegExp(`\\b${pattern}\\b`, "i").test(task.instruction);
  }));
  const ranked = candidates.map(({ bullet, tags }) => {
    for (const word of normalizeBulletText(bullet.section).match(/\b[a-z_]\w*/g) ?? []) {
      if (tagApps.has(word)) tags.add(word);
    }
    const score = [...tags].filter((tag) => named.has(tag)).length;
    return { bullet, score };
  });
  return ranked.filter(({ score }) => score > 0)
    .sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      if (a.bullet.id === b.bullet.id) return 0;
      return a.bullet.id < b.bullet.id ? -1 : 1;
    })
    .slice(0, Math.min(2, Math.max(0, max))).map(({ bullet }) => bullet);
}

const FILLER = "Quartz is a mineral. Clouds contain water droplets. The moon has craters. ";

export interface JitNotes {
  bullets: readonly PlaybookBullet[];
  placebo: boolean;
}

/** The caller owns the set for one episode, including multi-API lookups in one action. */
export function observationNotes(jit: JitNotes, lookups: readonly DocLookup[], shown: Set<string>): string {
  const fresh: PlaybookBullet[] = [];
  for (const { app, api } of lookups) {
    for (const bullet of bulletsFor(jit.bullets, `${app}.${api}`)) {
      if (shown.has(bullet.id)) continue;
      shown.add(bullet.id);
      fresh.push(bullet);
    }
  }
  const notes = formatScopedNotes(fresh);
  if (!jit.placebo) return notes;
  // Keep both code point and UTF-16 lengths, even for supplementary characters.
  return Array.from(notes, (char, i) => char.length === 2 ? "𝟢" : FILLER[i % FILLER.length]).join("");
}

/** Match each bullet's UTF-8 byte length so the rendered token estimates agree. */
export function placeboBullets(bullets: readonly string[]): string[] {
  return bullets.map((bullet) => {
    const size = Buffer.byteLength(bullet);
    const filler = FILLER.repeat(Math.ceil(size / FILLER.length)).slice(0, size);
    return filler.endsWith(" ") ? filler.slice(0, -1) + "." : filler;
  });
}

export function blockRecord(bullets: readonly string[]) {
  const block = playbookBlock(bullets);
  return {
    sha256: createHash("sha256").update(block).digest("hex"),
    chars: [...block].length,
    tokens: block ? projectedInputTokens(block) : 0,
  };
}
