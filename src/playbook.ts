/**
 * Structured playbook bullets and a deterministic curator merge.
 * The model proposes ADD, EDIT, and REMOVE. This module applies them.
 * Dedup compares normalized text. There is no embedding model in the SDK.
 */

import { fail } from "./utils.js";

export const PLAYBOOK_VERSION = 1;
export const DEFAULT_MAX_REMOVAL_FRACTION = 0.5;
export const SECTION_MAX_CODE_POINTS = 80;
const DEFAULT_MAX_OPERATIONS = 128;
const DEFAULT_MAX_TEXT_LENGTH = 4_000;
const MAX_JSON_DEPTH = 32;
/** Shared with Python. Includes U+0085, U+FEFF, and U+001C through U+001F. */
const PLAYBOOK_SPACE = new Set(
  "\t\n\v\f\r \u001c\u001d\u001e\u001f\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff",
);

export const CURATOR_SYSTEM_PROMPT =
  "You are the curator. Return only a JSON object with an operations array. " +
  "Do not return the playbook. " +
  "Each operation is ADD, EDIT, or REMOVE. " +
  'ADD is {"type":"ADD","section":"...","text":"..."}. ' +
  'EDIT is {"type":"EDIT","id":"...","text":"..."} and may also include section. ' +
  'REMOVE is {"type":"REMOVE","id":"..."}. ' +
  "Use an existing bullet's id. Add a lesson only when the playbook does not already state it.";

export interface PlaybookBullet {
  id: string;
  section: string;
  text: string;
  helpful: number;
  harmful: number;
  seeded: boolean;
}

export interface Playbook {
  version: typeof PLAYBOOK_VERSION;
  nextId: number;
  bullets: PlaybookBullet[];
}

export interface LoadPlaybookOptions {
  /** Section assigned when a plain string list is migrated. Default `general`. */
  section?: string;
  /** Marks migrated string bullets as seeds. Structured bullets keep their own flag. */
  seeded?: boolean;
}

export interface CuratorIgnore {
  index: number;
  reason: string;
}

export interface CuratorMerge {
  playbook: Playbook;
  applied: number;
  removed: number;
  rejected: boolean;
  rejectReason: string | null;
  ignored: CuratorIgnore[];
}

export interface MergePlaybookOptions {
  /** A result that removes more than this share of the incumbent is discarded. */
  maxRemovalFraction?: number;
  /** Operations after this count are ignored. Default 128. */
  maxOperations?: number;
  /** Bullet text longer than this, in code points, is ignored. Default 4000. */
  maxTextLength?: number;
}

export interface BulletFeedback {
  id: string;
  helpful?: number;
  harmful?: number;
}

interface AddOp {
  type: "ADD";
  section: string;
  text: string;
}
interface EditOp {
  type: "EDIT";
  id: string;
  text: string;
  section?: string;
}
interface RemoveOp {
  type: "REMOVE";
  id: string;
}
type CuratorOp = AddOp | EditOp | RemoveOp;

export function emptyPlaybook(): Playbook {
  return { version: PLAYBOOK_VERSION, nextId: 1, bullets: [] };
}

function trimPlaybookText(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && PLAYBOOK_SPACE.has(text[start]!)) start += 1;
  while (end > start && PLAYBOOK_SPACE.has(text[end - 1]!)) end -= 1;
  return text.slice(start, end);
}

export function normalizeBulletText(text: string): string {
  let out = "";
  let gap = false;
  let started = false;
  for (const character of text.normalize("NFC")) {
    if (PLAYBOOK_SPACE.has(character)) {
      if (started) gap = true;
      continue;
    }
    if (gap) out += " ";
    gap = false;
    out += character;
    started = true;
  }
  return out.toLowerCase();
}

export function bulletTexts(bullets: readonly PlaybookBullet[]): string[] {
  return bullets.map((bullet) => bullet.text);
}

export function curatorUserPrompt(playbook: Playbook, lessons: string): string {
  const shown = playbook.bullets.map((bullet) => ({
    id: bullet.id,
    section: bullet.section,
    text: bullet.text,
    helpful: bullet.helpful,
    harmful: bullet.harmful,
  }));
  return `Current playbook:\n${JSON.stringify(shown)}\n\nLessons:\n${lessons}`;
}

export function serializePlaybook(playbook: Playbook): string {
  return JSON.stringify({
    version: PLAYBOOK_VERSION,
    nextId: playbook.nextId,
    bullets: playbook.bullets.map((bullet) => ({
      id: bullet.id,
      section: bullet.section,
      text: bullet.text,
      helpful: bullet.helpful,
      harmful: bullet.harmful,
      seeded: bullet.seeded,
    })),
  });
}

export function codePointLength(value: string): number {
  return [...value].length;
}

/**
 * Drop bullets from the end until the serialized form fits.
 * When `baseline` is set and the bullets that remain are that baseline, the
 * returned playbook is the baseline, including its next id.
 */
export function fitPlaybook(playbook: Playbook, maxCodePoints: number, baseline?: Playbook): Playbook {
  if (!Number.isSafeInteger(maxCodePoints) || maxCodePoints < 0)
    fail("invalid_input", "Invalid playbook length.");
  let current = clonePlaybook(playbook);
  while (codePointLength(serializePlaybook(current)) > maxCodePoints && current.bullets.length > 0)
    current = { ...current, bullets: current.bullets.slice(0, -1) };
  if (codePointLength(serializePlaybook(current)) > maxCodePoints)
    current = { version: PLAYBOOK_VERSION, nextId: playbook.nextId, bullets: [] };
  if (baseline && sameBullets(current.bullets, baseline.bullets)) return clonePlaybook(baseline);
  return current;
}

export function loadPlaybook(value: unknown, options?: LoadPlaybookOptions): Playbook {
  const parsed = typeof value === "string" ? parseJsonText(value) : value;
  return interpretPlaybook(parsed, options);
}

export function mergePlaybook(
  playbook: Playbook,
  operations: readonly unknown[],
  options?: MergePlaybookOptions,
): CuratorMerge {
  const fraction = options?.maxRemovalFraction ?? DEFAULT_MAX_REMOVAL_FRACTION;
  const maxOperations = options?.maxOperations ?? DEFAULT_MAX_OPERATIONS;
  const maxTextLength = options?.maxTextLength ?? DEFAULT_MAX_TEXT_LENGTH;
  assertFraction(fraction);
  assertLimit(maxOperations, "max operations");
  assertLimit(maxTextLength, "max text length");
  const source = clonePlaybook(playbook);
  const bullets = source.bullets.map((bullet) => ({ ...bullet }));
  let nextId = source.nextId;
  const ignored: CuratorIgnore[] = [];
  let applied = 0;
  const incumbentIds = new Set(source.bullets.map((bullet) => bullet.id));
  const removedIds = new Set<string>();

  for (let index = 0; index < operations.length; index += 1) {
    if (index >= maxOperations) {
      ignored.push({ index, reason: "too_many" });
      break;
    }
    const parsed = parseOperation(operations[index]);
    if (!parsed.ok) {
      ignored.push({ index, reason: parsed.reason });
      continue;
    }
    const operation = parsed.operation;
    if ((operation.type === "ADD" || operation.type === "EDIT") && codePointLength(operation.text) > maxTextLength) {
      ignored.push({ index, reason: "too_long" });
      continue;
    }
    if (operation.type === "ADD") {
      const key = normalizeBulletText(operation.text);
      if (textOwners(bullets).has(key)) {
        ignored.push({ index, reason: "duplicate" });
        continue;
      }
      const allocated = allocateId(nextId, bullets);
      nextId = allocated.nextId;
      bullets.push({
        id: allocated.id,
        section: operation.section,
        text: operation.text,
        helpful: 0,
        harmful: 0,
        seeded: false,
      });
      applied += 1;
      continue;
    }
    if (operation.type === "EDIT") {
      const bullet = bullets.find((item) => item.id === operation.id);
      if (!bullet) {
        ignored.push({ index, reason: "unknown_id" });
        continue;
      }
      const key = normalizeBulletText(operation.text);
      const owner = textOwners(bullets).get(key);
      if (owner !== undefined && owner !== bullet.id) {
        ignored.push({ index, reason: "duplicate" });
        continue;
      }
      bullet.text = operation.text;
      if (operation.section !== undefined) bullet.section = operation.section;
      applied += 1;
      continue;
    }
    const at = bullets.findIndex((item) => item.id === operation.id);
    if (at < 0) {
      ignored.push({ index, reason: "unknown_id" });
      continue;
    }
    const removed = bullets.splice(at, 1)[0];
    if (removed && incumbentIds.has(removed.id)) removedIds.add(removed.id);
    applied += 1;
  }

  const removed = removedIds.size;
  const share = source.bullets.length === 0 ? 0 : removed / source.bullets.length;
  if (share > fraction) {
    return {
      playbook: source,
      applied: 0,
      removed,
      rejected: true,
      rejectReason: "max_removal",
      ignored,
    };
  }
  return {
    playbook: { version: PLAYBOOK_VERSION, nextId, bullets },
    applied,
    removed,
    rejected: false,
    rejectReason: null,
    ignored,
  };
}

/** Parse a curator response and merge it. A whole-playbook payload is not applied. */
export function applyCuratorText(
  playbook: Playbook,
  text: string,
  options?: MergePlaybookOptions,
): CuratorMerge {
  const operations = operationsFromText(text);
  if (!operations.ok) {
    return {
      playbook: clonePlaybook(playbook),
      applied: 0,
      removed: 0,
      rejected: false,
      rejectReason: null,
      ignored: [{ index: -1, reason: "malformed_response" }],
    };
  }
  return mergePlaybook(playbook, operations.operations, options);
}

export function recordBulletFeedback(
  playbook: Playbook,
  marks: readonly unknown[],
): { playbook: Playbook; ignored: CuratorIgnore[] } {
  const next = clonePlaybook(playbook);
  const ignored: CuratorIgnore[] = [];
  for (let index = 0; index < marks.length; index += 1) {
    const mark = parseFeedback(marks[index]);
    if (!mark.ok) {
      ignored.push({ index, reason: "malformed" });
      continue;
    }
    const bullet = next.bullets.find((item) => item.id === mark.mark.id);
    if (!bullet) {
      ignored.push({ index, reason: "unknown_id" });
      continue;
    }
    const helpful = mark.mark.helpful === undefined ? bullet.helpful : bullet.helpful + mark.mark.helpful;
    const harmful = mark.mark.harmful === undefined ? bullet.harmful : bullet.harmful + mark.mark.harmful;
    if (!Number.isSafeInteger(helpful) || !Number.isSafeInteger(harmful)) {
      ignored.push({ index, reason: "malformed" });
      continue;
    }
    bullet.helpful = helpful;
    bullet.harmful = harmful;
  }
  return { playbook: next, ignored };
}

function clonePlaybook(playbook: Playbook): Playbook {
  return {
    version: PLAYBOOK_VERSION,
    nextId: playbook.nextId,
    bullets: playbook.bullets.map((bullet) => ({ ...bullet })),
  };
}

function assertFraction(fraction: number): void {
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1)
    fail("invalid_input", "Invalid max removal fraction.");
}

function assertLimit(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) fail("invalid_input", `Invalid ${name}.`);
}

function sameBullets(left: readonly PlaybookBullet[], right: readonly PlaybookBullet[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (!a || !b) return false;
    if (
      a.id !== b.id ||
      a.section !== b.section ||
      a.text !== b.text ||
      a.helpful !== b.helpful ||
      a.harmful !== b.harmful ||
      a.seeded !== b.seeded
    )
      return false;
  }
  return true;
}

function textOwners(bullets: readonly PlaybookBullet[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const bullet of bullets) owners.set(normalizeBulletText(bullet.text), bullet.id);
  return owners;
}

function formatId(value: number): string {
  return `b-${String(value).padStart(5, "0")}`;
}

function allocateId(nextId: number, bullets: readonly PlaybookBullet[]): { id: string; nextId: number } {
  const taken = new Set(bullets.map((bullet) => bullet.id));
  let cursor = Number.isSafeInteger(nextId) && nextId >= 1 ? nextId : 1;
  let id = formatId(cursor);
  while (taken.has(id)) {
    cursor += 1;
    id = formatId(cursor);
  }
  return { id, nextId: cursor + 1 };
}

function parseOperation(value: unknown): { ok: true; operation: CuratorOp } | { ok: false; reason: "malformed" } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "malformed" };
  const record = value as Record<string, unknown>;
  if (record.type === "ADD") {
    const section = sectionOf(record.section);
    const text = textOf(record.text);
    if (!section || !text) return { ok: false, reason: "malformed" };
    return { ok: true, operation: { type: "ADD", section, text } };
  }
  if (record.type === "EDIT") {
    const id = idOf(record.id);
    const text = textOf(record.text);
    if (!id || !text) return { ok: false, reason: "malformed" };
    if (record.section === undefined) return { ok: true, operation: { type: "EDIT", id, text } };
    const section = sectionOf(record.section);
    if (!section) return { ok: false, reason: "malformed" };
    return { ok: true, operation: { type: "EDIT", id, text, section } };
  }
  if (record.type === "REMOVE") {
    const id = idOf(record.id);
    if (!id) return { ok: false, reason: "malformed" };
    return { ok: true, operation: { type: "REMOVE", id } };
  }
  return { ok: false, reason: "malformed" };
}

function parseFeedback(
  value: unknown,
): { ok: true; mark: BulletFeedback } | { ok: false } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false };
  const record = value as Record<string, unknown>;
  const id = idOf(record.id);
  if (!id) return { ok: false };
  const helpful = record.helpful === undefined ? undefined : counterDelta(record.helpful);
  const harmful = record.harmful === undefined ? undefined : counterDelta(record.harmful);
  if (record.helpful !== undefined && helpful === null) return { ok: false };
  if (record.harmful !== undefined && harmful === null) return { ok: false };
  if (helpful === undefined && harmful === undefined) return { ok: false };
  const mark: BulletFeedback = { id };
  if (helpful !== undefined && helpful !== null) mark.helpful = helpful;
  if (harmful !== undefined && harmful !== null) mark.harmful = harmful;
  return { ok: true, mark };
}

function sectionOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const section = trimPlaybookText(value);
  if (!section || section.includes("\0") || [...section].length > SECTION_MAX_CODE_POINTS) return null;
  return section;
}

function textOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = trimPlaybookText(value);
  if (!text || text.includes("\0")) return null;
  return text;
}

function idOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = trimPlaybookText(value);
  if (!id || id.includes("\0")) return null;
  return id;
}

function counterDelta(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function operationsFromText(
  text: string,
): { ok: true; operations: unknown[] } | { ok: false } {
  let parsed: unknown;
  try {
    parsed = parseJsonText(text);
  } catch {
    return { ok: false };
  }
  if (Array.isArray(parsed)) return { ok: true, operations: parsed };
  if (!parsed || typeof parsed !== "object") return { ok: false };
  const record = parsed as Record<string, unknown>;
  if (!Object.hasOwn(record, "operations") || !Array.isArray(record.operations)) return { ok: false };
  return { ok: true, operations: record.operations };
}

function parseJsonText(text: string): unknown {
  const startObject = text.indexOf("{");
  const startArray = text.indexOf("[");
  let start = -1;
  let end = -1;
  if (startObject >= 0 && (startArray < 0 || startObject < startArray)) {
    start = startObject;
    end = text.lastIndexOf("}");
  } else if (startArray >= 0) {
    start = startArray;
    end = text.lastIndexOf("]");
  }
  if (start < 0 || end < start) fail("invalid_playbook", "Playbook text is not JSON.");
  const slice = text.slice(start, end + 1);
  if (jsonDepth(slice) > MAX_JSON_DEPTH) fail("invalid_playbook", "Playbook JSON is too deep.");
  try {
    return JSON.parse(slice) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) fail("invalid_playbook", "Playbook text is not JSON.");
    throw error;
  }
}

function jsonDepth(text: string): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  let escape = false;
  for (const character of text) {
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (character === "\\") {
        escape = true;
        continue;
      }
      if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === "{" || character === "[") {
      depth += 1;
      if (depth > max) max = depth;
      if (max > MAX_JSON_DEPTH) return max;
    } else if ((character === "}" || character === "]") && depth > 0) depth -= 1;
  }
  return max;
}

function interpretPlaybook(value: unknown, options: LoadPlaybookOptions | undefined): Playbook {
  if (Array.isArray(value)) return playbookFromList(value, options);
  if (!value || typeof value !== "object") fail("invalid_playbook", "Playbook is not an object.");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === "bullets") return interpretBulletsField(record.bullets, options);
  const allowed = new Set(["version", "nextId", "bullets"]);
  if (keys.some((key) => !allowed.has(key)) || !Object.hasOwn(record, "bullets"))
    fail("invalid_playbook", "Playbook has an unknown field.");
  if (record.version !== undefined && record.version !== PLAYBOOK_VERSION)
    fail("invalid_playbook", "Unsupported playbook version.");
  if (!Array.isArray(record.bullets)) fail("invalid_playbook", "Playbook bullets are not a list.");
  return playbookFromList(record.bullets, options, record.nextId);
}

function interpretBulletsField(value: unknown, options: LoadPlaybookOptions | undefined): Playbook {
  if (typeof value === "string") return interpretPlaybook(parseJsonText(value), options);
  if (!Array.isArray(value)) fail("invalid_playbook", "Playbook bullets are not a list.");
  return playbookFromList(value, options);
}

function playbookFromList(items: readonly unknown[], options: LoadPlaybookOptions | undefined, nextId?: unknown): Playbook {
  if (items.every((item) => typeof item === "string"))
    return migrateStrings(items as string[], options, nextId);
  if (items.some((item) => typeof item === "string"))
    fail("invalid_playbook", "Playbook mixes strings and bullets.");
  const bullets = items.map((item) => structuredBullet(item));
  const ids = new Set<string>();
  for (const bullet of bullets) {
    if (ids.has(bullet.id)) fail("invalid_playbook", "Playbook bullet id is duplicated.");
    ids.add(bullet.id);
  }
  return {
    version: PLAYBOOK_VERSION,
    nextId: reconcileNextId(bullets, nextId),
    bullets,
  };
}

function migrateStrings(items: readonly string[], options: LoadPlaybookOptions | undefined, nextId?: unknown): Playbook {
  const section = options?.section === undefined ? "general" : sectionOf(options.section);
  if (!section) fail("invalid_input", "Invalid playbook section.");
  const seeded = options?.seeded === true;
  const bullets: PlaybookBullet[] = [];
  for (const item of items) {
    const text = textOf(item);
    if (!text) continue;
    bullets.push({
      id: formatId(bullets.length + 1),
      section,
      text,
      helpful: 0,
      harmful: 0,
      seeded,
    });
  }
  return {
    version: PLAYBOOK_VERSION,
    nextId: reconcileNextId(bullets, nextId),
    bullets,
  };
}

function structuredBullet(value: unknown): PlaybookBullet {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("invalid_playbook", "Playbook bullet is not an object.");
  const record = value as Record<string, unknown>;
  const allowed = new Set(["id", "section", "text", "helpful", "harmful", "seeded"]);
  if (Object.keys(record).some((key) => !allowed.has(key)))
    fail("invalid_playbook", "Playbook bullet has an unknown field.");
  const id = idOf(record.id);
  const section = sectionOf(record.section);
  const text = textOf(record.text);
  const helpful = counterOf(record.helpful);
  const harmful = counterOf(record.harmful);
  if (!id || !section || !text || helpful === null || harmful === null)
    fail("invalid_playbook", "Playbook bullet is incomplete.");
  if (record.seeded !== undefined && typeof record.seeded !== "boolean")
    fail("invalid_playbook", "Playbook bullet seed flag is invalid.");
  return {
    id,
    section,
    text,
    helpful,
    harmful,
    seeded: record.seeded === true,
  };
}

function counterOf(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value))
    return null;
  return value;
}

function reconcileNextId(bullets: readonly PlaybookBullet[], nextId: unknown): number {
  let cursor = 1;
  if (nextId !== undefined) {
    if (typeof nextId !== "number" || !Number.isSafeInteger(nextId) || nextId < 1)
      fail("invalid_playbook", "Invalid playbook next id.");
    cursor = nextId;
  }
  for (const bullet of bullets) {
    const match = /^b-(\d+)$/.exec(bullet.id);
    if (!match || !match[1]) continue;
    const parsed = Number(match[1]);
    if (Number.isSafeInteger(parsed)) cursor = Math.max(cursor, parsed + 1);
  }
  const taken = new Set(bullets.map((bullet) => bullet.id));
  while (taken.has(formatId(cursor))) cursor += 1;
  return cursor;
}
