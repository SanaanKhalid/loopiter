import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CURATOR_SYSTEM_PROMPT,
  CURATOR_ANCHORED_SYSTEM_PROMPT,
  EVALUATOR_TOKENS,
  lintAnchoredBullet,
  DEFAULT_MAX_ADDS,
  applyCuratorText,
  bulletTexts,
  codePointLength,
  curatorUserPrompt,
  fitPlaybook,
  isAnswerGating,
  lintPlaybookBullet,
  loadPlaybook,
  mergePlaybook,
  prunePlaybook,
  recordBulletFeedback,
  serializePlaybook,
  type LoadPlaybookOptions,
  type Playbook,
} from "../src/playbook.js";
import { hash, LoopiterError } from "../src/utils.js";
import { bulletsFor, formatScopedNotes, scopeFromCitations } from "../src/index.js";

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
    const merged = mergePlaybook(playbook, operations, { ...limits(spec), maxAdds: 256 });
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

test("the curator lint drops task ids, evaluator wording, literals, and answer gating", () => {
  const playbook = loadPlaybook([]);
  const operations = [
    { type: "ADD", section: "lists", text: "Page through list endpoints until a page comes back empty." },
    { type: "ADD", section: "notes", text: "Task face123 should be retried." },
    { type: "ADD", section: "notes", text: "Remember deadbee_2 when the call fails." },
    { type: "ADD", section: "deadbee_2", text: "Read the docs before calling." },
    { type: "ADD", section: "checks", text: "Compare the result with the ground truth." },
    { type: "ADD", section: "checks", text: "private_data is not visible at runtime." },
    { type: "ADD", section: "checks", text: "Match the expected answer before finishing." },
    { type: "ADD", section: "money", text: "The balance was $42.50." },
    { type: "ADD", section: "quality", text: "Add unit tests for the helper." },
    {
      type: "ADD",
      section: "finish",
      text: "Only pass an answer to complete_task when the task expects one.",
    },
    { type: "ADD", section: "finish", text: "Call complete_task after the requested change is done." },
  ];
  const merged = mergePlaybook(playbook, operations);
  assert.deepEqual(bulletTexts(merged.playbook.bullets), [
    "Page through list endpoints until a page comes back empty.",
    "Call complete_task after the requested change is done.",
  ]);
  assert.deepEqual(
    merged.dropped.map((bullet) => bullet.reason),
    [
      "task_id",
      "task_id",
      "task_section",
      "evaluator_wording",
      "evaluator_wording",
      "evaluator_wording",
      "trace_literal",
      "not_actionable",
      "answer_gating",
    ],
  );
  assert.equal(isAnswerGating("Finish with complete_task."), false);
  assert.equal(lintPlaybookBullet("lists", "Write tests for this app."), "not_actionable");
});

test("adds per update default to 8", () => {
  const operations = Array.from({ length: 10 }, (_, index) => ({
    type: "ADD",
    section: "lists",
    text: `Keep list page ${index} moving until it is empty.`,
  }));
  const merged = mergePlaybook(loadPlaybook([]), operations);
  assert.equal(DEFAULT_MAX_ADDS, 8);
  assert.equal(merged.applied, 8);
  assert.equal(merged.ignored.filter((item) => item.reason === "add_cap").length, 2);
});

test("harmful bullets are pruned when they exceed helpful", () => {
  const playbook = loadPlaybook([
    {
      id: "b-00001",
      section: "lists",
      text: "Page through list endpoints.",
      helpful: 1,
      harmful: 3,
      seeded: false,
    },
    {
      id: "b-00002",
      section: "auth",
      text: "Read credentials from the supervisor app.",
      helpful: 2,
      harmful: 2,
      seeded: false,
    },
  ]);
  const pruned = prunePlaybook(playbook);
  assert.deepEqual(bulletTexts(pruned.playbook.bullets), ["Read credentials from the supervisor app."]);
  assert.equal(pruned.pruned.length, 1);
  assert.equal(prunePlaybook(playbook, { margin: 3 }).playbook.bullets.length, 2);
});

for (const spec of fixture.cases) {
  test(`playbook curator: ${spec.name}`, () => {
    run(spec);
  });
}

const anchoredFixture = JSON.parse(readFileSync(new URL("../../test/fixtures/playbook-anchored.json", import.meta.url), "utf8")) as {
  apiNames: string[];
  cases: { text: string; reason: string | null }[];
  steering: { section: string; text: string }[];
  batches: { texts: string[]; accepted: number; ignored: string[] }[];
};
const anchoredOptions = { profile: "appworld-anchored" as const, apiNames: anchoredFixture.apiNames };
const add = (text: string, section = "auth") => ({ type: "ADD", section, text });

test("anchored curation shares its acceptance and refusal cases with Python", () => {
  const options = { ...anchoredOptions, maxAdds: 4 };
  for (const item of anchoredFixture.cases) {
    assert.equal(lintAnchoredBullet("auth", item.text, options), item.reason, item.text);
    const result = mergePlaybook(loadPlaybook([]), [add(item.text)], options);
    assert.equal(result.dropped[0]?.reason ?? null, item.reason);
    assert.equal(CURATOR_ANCHORED_SYSTEM_PROMPT.includes(item.text), false);
  }
  for (const batch of anchoredFixture.batches) {
    const result = mergePlaybook(loadPlaybook([]), batch.texts.map((text) => add(text)), options);
    assert.equal(result.applied, batch.accepted);
    assert.equal(result.rejected, false);
    assert.deepEqual(result.ignored.map((item) => item.reason), batch.ignored);
  }
});

test("anchored curation keeps evaluator tokens out of accepted text and sections", () => {
  const sharedTokens = new URL("../../python/src/loopiter/evaluator_tokens.json", import.meta.url);
  assert.deepEqual(EVALUATOR_TOKENS, JSON.parse(readFileSync(sharedTokens, "utf8")));
  const { cases, batches, steering } = anchoredFixture;
  const operations = [
    ...cases.map(({ text }) => add(text)),
    ...batches.flatMap(({ texts }) => texts.map((text) => add(text))),
    ...steering.map(({ section, text }) => add(text, section)),
  ];
  const result = applyCuratorText(loadPlaybook([]), JSON.stringify({ operations }), {
    ...anchoredOptions,
    maxAdds: operations.length,
  });
  assert.deepEqual(bulletTexts(result.playbook.bullets), [
    ...cases.filter(({ reason }) => reason === null).map(({ text }) => text),
    ...batches.flatMap(({ texts }) => texts),
  ]);
  assert.deepEqual(
    result.dropped.slice(-steering.length).map(({ reason }) => reason),
    steering.map(() => "evaluator_token"),
  );
  for (const bullet of result.playbook.bullets) {
    for (const token of EVALUATOR_TOKENS) {
      const pattern = new RegExp(token, "i");
      assert.doesNotMatch(bullet.text, pattern);
      assert.doesNotMatch(bullet.section, pattern);
    }
  }
});

test("scope-less bullets keep their original bytes and digest", () => {
  const playbook = loadPlaybook(["Check the next page."]);
  const original = '{"version":1,"nextId":2,"bullets":[{"id":"b-00001","section":"general","text":"Check the next page.","helpful":0,"harmful":0,"seeded":false}]}';
  assert.equal(serializePlaybook(playbook), original);
  assert.equal(hash(playbook.bullets), "5e262db8f9747a42a1d11567cdb438d163e51b254bfb00db850e236f1159175c");
  playbook.bullets[0]!.scope = [];
  assert.equal(serializePlaybook(playbook), original);
  assert.deepEqual(loadPlaybook(playbook), loadPlaybook(original));
  const advanced = { ...playbook, nextId: 3 };
  assert.equal(serializePlaybook(fitPlaybook(advanced, 500, playbook)), original);
});

test("structured scope must contain non-empty strings and keeps first occurrences", () => {
  const [bullet] = loadPlaybook(["Read the list."]).bullets;
  const load = (scope: unknown) => loadPlaybook([{ ...bullet, scope }]);
  assert.deepEqual(load(["\u0085tool:x ", "a.*", "tool:x"]).bullets[0]!.scope, ["tool:x", "a.*"]);
  for (const scope of [null, "tool:x", {}, [1], [""], ["ok", " \ufeff"]]) {
    assert.throws(() => load(scope), { code: "invalid_playbook" });
  }
});

test("scope survives ADD, EDIT, serialization and fitting, and can be cleared", () => {
  const added = applyCuratorText(loadPlaybook([]), JSON.stringify([
    { ...add("Read the list."), scope: [" tool:x ", " ", "tool:x"] },
  ])).playbook;
  const edit = { type: "EDIT", id: "b-00001" };
  const updated = mergePlaybook(added, [{ ...edit, text: "Read every page." }]).playbook;
  assert.deepEqual(updated.bullets[0]!.scope, ["tool:x"]);
  const changed = mergePlaybook(updated, [{ ...edit, scope: ["app.*"] }]).playbook;
  assert.deepEqual(fitPlaybook(changed, 500, updated), changed);
  assert.deepEqual(loadPlaybook(serializePlaybook(changed)), changed);
  assert.match(curatorUserPrompt(changed, ""), /"scope":\["app\.\*"\]/);
  assert.deepEqual(changed.bullets[0]!.scope, ["app.*"]);
  assert.deepEqual(updated.bullets[0]!.scope, ["tool:x"]);
  assert.ok(!("scope" in mergePlaybook(changed, [{ ...edit, scope: [] }]).playbook.bullets[0]!));
  assert.deepEqual(mergePlaybook(changed, [{ ...edit, scope: [false] }]).ignored, [
    { index: 0, reason: "malformed" },
  ]);
});

test("scoped notes use best match once, keeping input order within each group", () => {
  const playbook = loadPlaybook([
    { id: "all", text: "Always.", scope: ["*"] },
    { id: "app", text: "Music.", scope: ["spotify.*"] },
    { id: "z", text: "First.", scope: ["spotify.*", "spotify.show_album"] },
    { id: "a", text: "Second.", scope: ["spotify.show_album"] },
    { id: "none", text: "General." },
  ].map((bullet) => ({ ...bullet, section: "notes", helpful: 0, harmful: 0 })));
  const notes = bulletsFor(playbook, "spotify.show_album");
  assert.equal(formatScopedNotes(notes), "Notes for this API:\n- [z] First.\n- [a] Second.\n- [app] Music.\n- [all] Always.");
  assert.equal(formatScopedNotes(notes, { maxCount: 1 }), "Notes for this API:\n- [z] First.");
  assert.equal(formatScopedNotes(notes, { maxCount: 0 }), "");
  assert.equal(formatScopedNotes([]), "");
  for (const key of ["spotifyx.a", "spotify", "tool:x"]) {
    assert.deepEqual(bulletTexts(bulletsFor(playbook.bullets, key)), ["Always."]);
  }
});

test("scope derivation shares anchored lint citations and stays opt-in", () => {
  const text = "If apis.Spotify.show_song_library fails, call venmo.login before spotify.show_song_library.";
  assert.deepEqual(scopeFromCitations(text, anchoredOptions), ["spotify.show_song_library", "venmo.login"]);
  assert.deepEqual(scopeFromCitations("If reading file.csv, call apis.venmo.unknown.", anchoredOptions), []);
  const merged = mergePlaybook(loadPlaybook([]), [add(text)], anchoredOptions);
  assert.ok(!("scope" in merged.playbook.bullets[0]!));
});
