/**
 * Structured playbook bullets and a deterministic curator merge.
 * The curator prompt asks for ADD only. The merge still applies EDIT and
 * REMOVE when a caller sends them. Dedup compares normalized text.
 * There is no embedding model in the SDK.
 */

import { fail } from "./utils.js";

export const PLAYBOOK_VERSION = 1;
export const DEFAULT_MAX_REMOVAL_FRACTION = 0.5;
export const SECTION_MAX_CODE_POINTS = 80;
/** Bullets one curator update may add. Further ADD operations are ignored. */
export const DEFAULT_MAX_ADDS = 8;
/** A lesson longer than this is dropped by the curator lint. */
export const DEFAULT_BULLET_WORDS = 40;
/**
 * Drop a bullet when harmful - helpful is at least this value.
 * The default drops a bullet only when harmful exceeds helpful.
 */
export const DEFAULT_PRUNE_MARGIN = 1;
const DEFAULT_MAX_OPERATIONS = 128;
const DEFAULT_MAX_TEXT_LENGTH = 4_000;
const MAX_JSON_DEPTH = 32;
/** Shared with Python. Includes U+0085, U+FEFF, and U+001C through U+001F. */
const PLAYBOOK_SPACE = new Set(
  "\t\n\v\f\r \u001c\u001d\u001e\u001f\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff",
);

export const CURATOR_SYSTEM_PROMPT =
  "You are the curator. Return only a JSON object with an operations array. " +
  "Do not return the playbook and do not rewrite it. " +
  'Each operation is ADD: {"type":"ADD","section":"...","text":"..."}. ' +
  "Add a lesson only when the playbook does not already state it. " +
  "Each lesson is a general, behavioral, reusable rule of at most 40 words. " +
  "Name the section by the app, API, or skill area, never by a task id. " +
  "Ground truth, private data, and test details will not exist when the playbook is used, " +
  "so a lesson must be something the agent can follow from what it sees. " +
  "Do not copy ids or amounts from a trace. " +
  "Do not tell the agent to add or write tests. " +
  "Do not tell the agent to withhold or skip a final answer. " +
  "Examples: " +
  '{"type":"ADD","section":"lists","text":"Page through list endpoints until a page comes back empty."} ' +
  '{"type":"ADD","section":"auth","text":"Read account credentials from the supervisor app before calling other apps."} ' +
  '{"type":"ADD","section":"finish","text":"Call complete_task after the requested change is done."}';

export const CURATOR_ANCHORED_SYSTEM_PROMPT =
  "You are the curator. Return only a JSON object with an operations array. Each addition has type ADD and string fields section and text. Zero additions are fine. Use at most 40 words per lesson. Name a public app.api from the supplied list in the text. Describe an observable trigger and an action grounded in the trajectory. Omit evaluator vocabulary, literal task data, generic advice and instructions to withhold an answer.";

/** Mirrors the packaged Python evaluator_tokens.json. SDK parity is checked in CI. */
export const EVALUATOR_TOKENS = [
  "private_data",
  "ground[ _-]+truth",
  "groundtruth",
  "expected\\s+(?:value|output|answer)",
  "changed_model_names",
  "\\btest\\.case\\b",
  "\\bassert\\s",
  "\\bwith\\s+test\\s*\\(",
  "\\b(?:test_|assert_)\\w+",
] as const;

export interface PlaybookBullet {
  id: string;
  section: string;
  text: string;
  helpful: number;
  harmful: number;
  seeded: boolean;
  /** Case-sensitive keys, trimmed and deduplicated in first-seen order. */
  scope?: string[];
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

export interface DroppedBullet {
  index: number;
  section: string;
  text: string;
  reason: string;
}

export interface CuratorMerge {
  playbook: Playbook;
  applied: number;
  removed: number;
  rejected: boolean;
  rejectReason: string | null;
  ignored: CuratorIgnore[];
  /** ADD bullets the lint refused, with the reason. */
  dropped: DroppedBullet[];
}

export interface MergePlaybookOptions {
  /** A result that removes more than this share of the incumbent is discarded. */
  maxRemovalFraction?: number;
  /** Operations after this count are ignored. Default 128. */
  maxOperations?: number;
  /** Bullet text longer than this, in code points, is ignored. Default 4000. */
  maxTextLength?: number;
  /** ADD operations kept after this count are ignored. Default 8. */
  maxAdds?: number;
  /** Ignore EDIT and REMOVE. The curator prompt asks for ADD only. Default false. */
  addsOnly?: boolean;
  profile?: "default" | "appworld-anchored";
  apiNames?: readonly string[];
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
  scope?: string[];
}
interface EditOp {
  type: "EDIT";
  id: string;
  text?: string;
  section?: string;
  scope?: string[];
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

function normalizeScope(keys: readonly string[]): string[] {
  return [...new Set(keys.map(trimPlaybookText).filter(Boolean))];
}

function scopeField(keys?: readonly string[]): { scope?: string[] } {
  const scope = keys && normalizeScope(keys);
  return scope?.length ? { scope } : {};
}

function cloneBullet({ scope, ...bullet }: PlaybookBullet): PlaybookBullet {
  return { ...bullet, ...scopeField(scope) };
}

/** Exact keys first, then dotted wildcards, then "*". Keep input order within a group. */
export function bulletsFor(playbook: Playbook | readonly PlaybookBullet[], key: string): PlaybookBullet[] {
  const exact: PlaybookBullet[] = [];
  const prefix: PlaybookBullet[] = [];
  const universal: PlaybookBullet[] = [];
  for (const bullet of "bullets" in playbook ? playbook.bullets : playbook) {
    if (!bullet.scope?.length) continue;
    const scope = normalizeScope(bullet.scope);
    if (scope.includes(key)) exact.push(bullet);
    else if (scope.some((pattern) => pattern.endsWith(".*") && key.startsWith(pattern.slice(0, -1))))
      prefix.push(bullet);
    else if (scope.includes("*")) universal.push(bullet);
  }
  return [...exact, ...prefix, ...universal];
}

export function formatScopedNotes(bullets: readonly PlaybookBullet[], options?: { maxCount?: number }): string {
  const limit = options?.maxCount ?? bullets.length;
  assertLimit(limit, "max count");
  const lines = bullets.slice(0, limit).map(({ id, text }) => `- [${id}] ${text}`);
  return lines.length ? ["Notes for this API:", ...lines].join("\n") : "";
}

const TASK_LABEL = /\btask\s+[0-9a-f]{5,}\b/i;
const TASK_SUFFIX = /\b[0-9a-f]{5,}_[0-9]+\b/i;
const MIXED_HEX = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{6,}\b/i;
const EVALUATOR_WORDING =
  /private_data|ground[\s-]?truth|expected\s+(?:output|answer|null|result|value)|\bevaluator\b|\boracle\b|gold\s+(?:label|answer|output)/i;
const TRACE_LITERAL = /\$\s?\d|\b\d{7,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?:usd|eur|gbp)\s*\d/i;
const NOT_ACTIONABLE = /\b(?:add|write|create)\s+(?:a\s+|the\s+|some\s+)?(?:unit\s+)?tests?\b|\bunit\s+tests?\b/i;
const ANSWER_GATING =
  /only\s+pass\s+an\s+answer|\bwithhold\b|skip\s+passing|(?:do not|don't|never)\s+(?:pass|submit|give)\s+(?:a\s+|an\s+)?(?:final\s+)?answer|(?:do not|don't|never)\s+(?:call|use)\s+complete_task|only\s+(?:pass|call|submit)[\s\S]{0,80}complete_task\s+when|complete_task\s+when\s+the\s+task\s+expects|unless\s+the\s+task\s+expects|only\s+when\s+the\s+task\s+expects|skip\s+(?:the\s+)?(?:final\s+answer|complete_task)/i;

export function taskIdLike(value: string): boolean {
  return TASK_LABEL.test(value) || TASK_SUFFIX.test(value) || MIXED_HEX.test(value);
}

/** True when the bullet tells the agent to withhold or skip a final answer. */
export function isAnswerGating(text: string): boolean {
  return ANSWER_GATING.test(text);
}

/** Reason a new bullet should be dropped, or null when it can be kept. */
export function lintPlaybookBullet(section: string, text: string): string | null {
  if (taskIdLike(section)) return "task_section";
  if (taskIdLike(text)) return "task_id";
  if (EVALUATOR_WORDING.test(text)) return "evaluator_wording";
  if (TRACE_LITERAL.test(text)) return "trace_literal";
  if (NOT_ACTIONABLE.test(text)) return "not_actionable";
  if (isAnswerGating(text)) return "answer_gating";
  const words = text.trim().split(/\s+/).filter((word) => word.length > 0);
  if (words.length > DEFAULT_BULLET_WORDS) return "word_limit";
  return null;
}

const anchoredEvaluator = new RegExp(EVALUATOR_TOKENS.join("|"), "i");
const copiedExamples = new Set(
  [...CURATOR_SYSTEM_PROMPT.split("Examples: ")[1]!.matchAll(/"text":"([^"]+)"/g)].map((m) => normalizeBulletText(m[1]!)),
);

function parseCitations(normalized: string, apiNames: readonly string[]) {
  const known = new Set(apiNames.map((name) => name.toLowerCase()));
  const apps = new Set([...known].map((name) => name.split(".", 1)[0]!));
  const anchors = [...normalized.matchAll(/(?<![\w.])(apis\.)?(([a-z_]\w*)\.[a-z_]\w*)(?!\w|\.\w)/g)]
    .filter(([, prefix, , app]) => prefix || apps.has(app!))
    .map(([, , name]) => name!);
  return { known, anchors };
}

/** Return known app.api citations in first-mention order, without the optional apis. prefix. */
export function scopeFromCitations(text: string, context: { apiNames: readonly string[] }): string[] {
  const { known, anchors } = parseCitations(normalizeBulletText(text), context.apiNames);
  return [...new Set(anchors.filter((name) => known.has(name)))];
}

export function lintAnchoredBullet(
  section: string,
  text: string,
  context: { apiNames: readonly string[] },
): string | null {
  const normalized = normalizeBulletText(text);
  const standard = lintPlaybookBullet(section, normalized);
  if (anchoredEvaluator.test(section + " " + normalized)) return "evaluator_token";
  if (standard) return standard;
  if (copiedExamples.has(normalized)) return "copied_example";
  if (/\b(?:retr(?:y|ies|ying)|back[ -]?off|jitter|timeouts?|logging|exponential(?:ly)?|sensible defaults?)\b/.test(normalized)) return "generic_advice";
  const { known, anchors } = parseCitations(normalized, context.apiNames);
  if (!anchors.length) return "no_api_anchor";
  if (anchors.some((name) => !known.has(name))) return "unknown_api";
  if (!/\b(?:when|if|after|before|until|whenever|once)\s+\w/.test(normalized)) return "no_trigger";
  return null;
}

/**
 * Drop bullets whose harmful count exceeds the helpful count by `margin`.
 * The default margin is 1, so a tie is kept.
 */
export function prunePlaybook(
  playbook: Playbook,
  options?: { margin?: number },
): { playbook: Playbook; pruned: PlaybookBullet[] } {
  const margin = options?.margin ?? DEFAULT_PRUNE_MARGIN;
  assertLimit(margin, "prune margin");
  const kept: PlaybookBullet[] = [];
  const pruned: PlaybookBullet[] = [];
  for (const bullet of playbook.bullets) {
    if (bullet.harmful - bullet.helpful >= margin) pruned.push(cloneBullet(bullet));
    else kept.push(cloneBullet(bullet));
  }
  return {
    playbook: { version: PLAYBOOK_VERSION, nextId: playbook.nextId, bullets: kept },
    pruned,
  };
}

export function curatorUserPrompt(playbook: Playbook, lessons: string): string {
  const shown = playbook.bullets.map((bullet) => ({
    id: bullet.id,
    section: bullet.section,
    text: bullet.text,
    helpful: bullet.helpful,
    harmful: bullet.harmful,
    ...scopeField(bullet.scope),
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
      ...scopeField(bullet.scope),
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
  const maxAdds = options?.maxAdds ?? DEFAULT_MAX_ADDS;
  const addsOnly = options?.addsOnly === true;
  assertFraction(fraction);
  assertLimit(maxOperations, "max operations");
  assertLimit(maxTextLength, "max text length");
  assertLimit(maxAdds, "max adds");
  const source = clonePlaybook(playbook);
  const bullets = source.bullets.map((bullet) => ({ ...bullet }));
  let nextId = source.nextId;
  const ignored: CuratorIgnore[] = [];
  const dropped: DroppedBullet[] = [];
  let applied = 0;
  let added = 0;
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
    if (addsOnly && operation.type !== "ADD") {
      ignored.push({ index, reason: "not_add" });
      continue;
    }
    if ("text" in operation && codePointLength(operation.text) > maxTextLength) {
      ignored.push({ index, reason: "too_long" });
      continue;
    }
    if (operation.type === "ADD") {
      if (added >= maxAdds) {
        ignored.push({ index, reason: "add_cap" });
        continue;
      }
      const lint = options?.profile === "appworld-anchored"
        ? lintAnchoredBullet(operation.section, operation.text, { apiNames: options.apiNames ?? [] })
        : lintPlaybookBullet(operation.section, operation.text);
      if (lint) {
        ignored.push({ index, reason: lint });
        dropped.push({ index, section: operation.section, text: operation.text, reason: lint });
        continue;
      }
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
        ...(operation.scope?.length ? { scope: operation.scope } : {}),
      });
      applied += 1;
      added += 1;
      continue;
    }
    if (operation.type === "EDIT") {
      const bullet = bullets.find((item) => item.id === operation.id);
      if (!bullet) {
        ignored.push({ index, reason: "unknown_id" });
        continue;
      }
      const text = operation.text ?? bullet.text;
      const key = normalizeBulletText(text);
      if (options?.profile === "appworld-anchored") {
        const section = operation.section ?? bullet.section;
        const reason = lintAnchoredBullet(section, text, { apiNames: options.apiNames ?? [] });
        if (reason) {
          ignored.push({ index, reason });
          dropped.push({ index, section, text, reason });
          continue;
        }
      }
      const owner = textOwners(bullets).get(key);
      if (owner !== undefined && owner !== bullet.id) {
        ignored.push({ index, reason: "duplicate" });
        continue;
      }
      bullet.text = text;
      if (operation.section !== undefined) bullet.section = operation.section;
      if (operation.scope?.length) bullet.scope = operation.scope;
      else if (operation.scope !== undefined) delete bullet.scope;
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
      dropped,
    };
  }
  return {
    playbook: { version: PLAYBOOK_VERSION, nextId, bullets },
    applied,
    removed,
    rejected: false,
    rejectReason: null,
    ignored,
    dropped,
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
      dropped: [],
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
    bullets: playbook.bullets.map(cloneBullet),
  };
}

function assertFraction(fraction: number): void {
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1)
    fail("invalid_input", "Invalid max removal fraction.");
}

function assertLimit(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) fail("invalid_input", `Invalid ${name}.`);
}

function sameScope(left?: string[], right?: string[]): boolean {
  if (left === right) return true;
  const a = normalizeScope(left ?? []);
  const b = normalizeScope(right ?? []);
  return a.length === b.length && a.every((key, i) => key === b[i]);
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
      a.seeded !== b.seeded ||
      !sameScope(a.scope, b.scope)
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
  const fields: { scope?: string[] } = {};
  if (record.type !== "REMOVE" && record.scope !== undefined) {
    if (!isStringList(record.scope)) return { ok: false, reason: "malformed" };
    fields.scope = normalizeScope(record.scope);
  }
  if (record.type === "ADD") {
    const section = sectionOf(record.section);
    const text = textOf(record.text);
    if (!section || !text) return { ok: false, reason: "malformed" };
    return { ok: true, operation: { type: "ADD", section, text, ...fields } };
  }
  if (record.type === "EDIT") {
    const id = idOf(record.id);
    if (!id) return { ok: false, reason: "malformed" };
    const operation: EditOp = { type: "EDIT", id, ...fields };
    if (record.text !== undefined || operation.scope === undefined) {
      const text = textOf(record.text);
      if (!text) return { ok: false, reason: "malformed" };
      operation.text = text;
    }
    if (record.section !== undefined) {
      const section = sectionOf(record.section);
      if (!section) return { ok: false, reason: "malformed" };
      operation.section = section;
    }
    return { ok: true, operation };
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

function isStringList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const item of value) if (typeof item !== "string") return false;
  return true;
}

function structuredBullet(value: unknown): PlaybookBullet {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("invalid_playbook", "Playbook bullet is not an object.");
  const record = value as Record<string, unknown>;
  const allowed = new Set(["id", "section", "text", "helpful", "harmful", "seeded", "scope"]);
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
  const scope = record.scope;
  if (scope !== undefined && (!isStringList(scope) || scope.some((key) => !trimPlaybookText(key))))
    fail("invalid_playbook", "Playbook bullet scope is invalid.");
  return {
    id,
    section,
    text,
    helpful,
    harmful,
    seeded: record.seeded === true,
    ...scopeField(scope),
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
