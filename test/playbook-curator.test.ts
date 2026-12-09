import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CURATOR_SYSTEM_PROMPT,
  applyCuratorText,
  bulletTexts,
  codePointLength,
  curatorUserPrompt,
  fitPlaybook,
  loadPlaybook,
  mergePlaybook,
  recordBulletFeedback,
  serializePlaybook,
  type LoadPlaybookOptions,
  type Playbook,
} from "../src/playbook.js";
import { LoopiterError } from "../src/utils.js";

interface Expectation {
  rejected?: boolean;
  rejectReason?: string | null;
  applied?: number;
  removed?: number;
  ignored?: { index: number; reason: string }[];
  nextId: number;
  bullets: Playbook["bullets"];
  canonical?: string;
}

interface FixtureCase {
  name: string;
  kind?: "feedback" | "fit" | "fit-noop" | "fit-keep" | "repeat-add" | "deep-nest";
  input: unknown;
  loadOptions?: LoadPlaybookOptions;
  operations?: unknown[];
  response?: string;
  feedback?: unknown[];
  maxRemovalFraction?: number;
  maxOperations?: number;
  maxTextLength?: number;
  keep?: number;
  repeatAdd?: number;
  nest?: number;
  unchanged?: boolean;
  changed?: boolean;
  error?: string;
  expect?: Expectation;
}

const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../test/fixtures/playbook-curator.json", import.meta.url)), "utf8"),
) as {
  prompt: { system: string; lessons: string; playbook: Playbook; user: string };
  cases: FixtureCase[];
};

function load(spec: FixtureCase): Playbook {
  return spec.loadOptions ? loadPlaybook(spec.input, spec.loadOptions) : loadPlaybook(spec.input);
}

function limits(spec: FixtureCase) {
  return {
    ...(spec.maxRemovalFraction === undefined ? {} : { maxRemovalFraction: spec.maxRemovalFraction }),
    ...(spec.maxOperations === undefined ? {} : { maxOperations: spec.maxOperations }),
    ...(spec.maxTextLength === undefined ? {} : { maxTextLength: spec.maxTextLength }),
  };
}

function run(spec: FixtureCase): void {
  if (spec.error) {
    assert.throws(
      () => {
        const playbook = load(spec);
        if (spec.maxRemovalFraction !== undefined || spec.operations)
          mergePlaybook(playbook, spec.operations ?? [], {
            ...(spec.maxRemovalFraction === undefined ? {} : { maxRemovalFraction: spec.maxRemovalFraction }),
          });
      },
      (error: unknown) => error instanceof LoopiterError && error.code === spec.error,
    );
    return;
  }
  const playbook = load(spec);
  const before = serializePlaybook(playbook);
  if (spec.kind === "fit") {
    const keep = spec.keep ?? 0;
    const prefix: Playbook = {
      version: 1,
      nextId: playbook.nextId,
      bullets: playbook.bullets.slice(0, keep),
    };
    const width = codePointLength(serializePlaybook(prefix));
    const fitted = fitPlaybook(playbook, width);
    assert.deepEqual(bulletTexts(fitted.bullets), bulletTexts(prefix.bullets));
    assert.equal(fitted.nextId, playbook.nextId);
    const shorter = fitPlaybook(playbook, width - 1);
    assert.equal(shorter.bullets.length, Math.max(0, keep - 1));
    const emptied = fitPlaybook(playbook, 0);
    assert.deepEqual(emptied.bullets, []);
    assert.equal(emptied.nextId, playbook.nextId);
    assert.equal(serializePlaybook(playbook), before);
    return;
  }
  if (spec.kind === "fit-noop") {
    const merged = mergePlaybook(playbook, spec.operations ?? [], limits(spec));
    const fitted = fitPlaybook(merged.playbook, codePointLength(before), playbook);
    assert.ok(merged.applied > 0);
    assert.equal(serializePlaybook(fitted), before);
    assert.equal(serializePlaybook(playbook), before);
    return;
  }
  if (spec.kind === "fit-keep") {
    const merged = mergePlaybook(playbook, spec.operations ?? [], limits(spec));
    const kept = {
      version: 1 as const,
      nextId: merged.playbook.nextId,
      bullets: merged.playbook.bullets.slice(0, -1),
    };
    const fitted = fitPlaybook(merged.playbook, codePointLength(serializePlaybook(kept)), playbook);
    assert.deepEqual(bulletTexts(fitted.bullets), bulletTexts(kept.bullets));
    assert.equal(fitted.nextId, merged.playbook.nextId);
    assert.notEqual(serializePlaybook(fitted), serializePlaybook(playbook));
    assert.equal(serializePlaybook(playbook), before);
    return;
  }
  if (spec.kind === "repeat-add") {
    const count = spec.repeatAdd ?? 0;
    const operations = Array.from({ length: count }, (_, index) => ({
      type: "ADD",
      section: "lessons",
      text: `Lesson ${index}`,
    }));
    const merged = mergePlaybook(playbook, operations, limits(spec));
    assert.equal(merged.applied, 128);
    assert.equal(merged.playbook.bullets.length, 128);
    assert.deepEqual(merged.ignored, [{ index: 128, reason: "too_many" }]);
    assert.equal(serializePlaybook(playbook), before);
    return;
  }
  if (spec.kind === "deep-nest") {
    const nest = spec.nest ?? 0;
    const response = `{"operations":${"[".repeat(nest)}${"]".repeat(nest)}}`;
    const merged = applyCuratorText(playbook, response, limits(spec));
    assert.equal(merged.applied, 0);
    assert.deepEqual(merged.ignored, [{ index: -1, reason: "malformed_response" }]);
    assert.equal(serializePlaybook(merged.playbook), before);
    assert.equal(serializePlaybook(playbook), before);
    return;
  }
  const expect = spec.expect;
  if (!expect) throw new Error(`Missing expect for ${spec.name}.`);
  if (spec.kind === "feedback") {
    const recorded = recordBulletFeedback(playbook, spec.feedback ?? []);
    assert.deepEqual(recorded.ignored, expect.ignored);
    assert.equal(recorded.playbook.nextId, expect.nextId);
    assert.deepEqual(recorded.playbook.bullets, expect.bullets);
    assert.equal(serializePlaybook(playbook), before);
    return;
  }
  const merged =
    spec.response === undefined
      ? mergePlaybook(playbook, spec.operations ?? [], limits(spec))
      : applyCuratorText(playbook, spec.response, limits(spec));
  assert.equal(merged.rejected, expect.rejected);
  assert.equal(merged.rejectReason, expect.rejectReason);
  assert.equal(merged.applied, expect.applied);
  assert.equal(merged.removed, expect.removed);
  assert.deepEqual(merged.ignored, expect.ignored);
  assert.equal(merged.playbook.nextId, expect.nextId);
  assert.deepEqual(merged.playbook.bullets, expect.bullets);
  if (expect.canonical) assert.equal(serializePlaybook(merged.playbook), expect.canonical);
  if (spec.unchanged) assert.equal(serializePlaybook(merged.playbook), before);
  if (spec.changed) assert.notEqual(serializePlaybook(merged.playbook), before);
  assert.equal(serializePlaybook(playbook), before);
}

test("fitPlaybook refuses a length outside the safe integer range", () => {
  const playbook = loadPlaybook(["a"]);
  for (const limit of [
    Number.MAX_SAFE_INTEGER + 1,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    true as unknown as number,
  ]) {
    assert.throws(
      () => fitPlaybook(playbook, limit),
      (error: unknown) => error instanceof LoopiterError && error.code === "invalid_input",
    );
  }
  assert.equal(fitPlaybook(playbook, Number.MAX_SAFE_INTEGER).bullets.length, 1);
});

test("loadPlaybook reports non-finite JSON as invalid_playbook", () => {
  for (const text of [
    '{"version":1,"nextId":NaN,"bullets":[]}',
    '{"version":1,"nextId":Infinity,"bullets":[]}',
    '{"version":1,"nextId":-Infinity,"bullets":[]}',
  ]) {
    assert.throws(
      () => loadPlaybook(text),
      (error: unknown) =>
        error instanceof LoopiterError &&
        error.code === "invalid_playbook" &&
        !(error instanceof SyntaxError),
    );
  }
});

test("merge limits stay inside the safe integer range", () => {
  const playbook = loadPlaybook({ version: 1, nextId: 1, bullets: [] });
  const tooBig = Number.MAX_SAFE_INTEGER + 1;
  for (const options of [
    { maxOperations: tooBig },
    { maxTextLength: tooBig },
    { maxOperations: -1 },
    { maxOperations: 1.5 },
  ]) {
    assert.throws(
      () => mergePlaybook(playbook, [], options),
      (error: unknown) => error instanceof LoopiterError && error.code === "invalid_input",
    );
  }
  const merged = mergePlaybook(playbook, [], {
    maxOperations: Number.MAX_SAFE_INTEGER,
    maxTextLength: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(merged.applied, 0);
});

test("curator prompt matches the shared fixture", () => {
  assert.equal(CURATOR_SYSTEM_PROMPT, fixture.prompt.system);
  assert.equal(
    curatorUserPrompt(fixture.prompt.playbook, fixture.prompt.lessons),
    fixture.prompt.user,
  );
});

for (const spec of fixture.cases) {
  test(`playbook curator: ${spec.name}`, () => {
    run(spec);
  });
}
