import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { redactKnownSecrets, trimPartialRedactionMarker } from "../src/declared-secrets.js";
import {
  decideAcceptance,
  headroomDecisiveRequirement,
  ledgerBlocks,
  loadRejectionLedger,
  minimumDecisiveFloor,
  mulberry32,
  rejectionEdit,
  rejectionProposalKey,
  rejectionSummary,
  rememberRejection,
  REJECTION_LEDGER_LIMIT,
  REJECTION_SUMMARY_LIMIT,
  type GateItem,
  type GateParameters,
  type RejectedEdit,
} from "../src/acceptance-gate.js";
import { compare } from "../src/improvement-evidence.js";
import {
  explainDecisionText,
  formatExplanation,
} from "../src/decision-explain.js";
import type { AutonomyPolicy, Comparison, DatasetRow } from "../src/improvement-contracts.js";
import {
  appendRound,
  emptySeedLog,
  noteCandidate,
  noteRolledBack,
  promptHash,
  readDecisionLog,
  replaySeed,
  settleSeed,
  writeDecisionLog,
  type SeedDecisionLog,
} from "../benchmarks/public/decisions.js";
import { candidateIdFor } from "../benchmarks/public/loop.js";

const rule: GateParameters = {
  minimumEffect: 0,
  confidence: 0.9,
  samples: 500,
  seed: 17,
  minimumItems: 0,
};

function pairs(rows: readonly [number, number][]): GateItem[] {
  return rows.map(([incumbent, candidate], index) => ({
    id: `item-${index}`,
    incumbent,
    candidate,
  }));
}

function repeated(count: number, row: [number, number]): [number, number][] {
  return Array.from({ length: count }, () => row);
}

test("paired bootstrap accepts a clear gain and rejects a tie, noise, or a loss", () => {
  const better = decideAcceptance({
    items: pairs(repeated(40, [0, 1])),
    parameters: rule,
  });
  assert.equal(better.accept, true);
  assert.equal(better.reason, "accepted");
  assert.equal(better.method, "paired-bootstrap");
  assert.ok((better.lower ?? 0) > 0);

  const tied = decideAcceptance({
    items: pairs(repeated(40, [1, 1])),
    parameters: rule,
  });
  assert.equal(tied.accept, false);
  assert.equal(tied.reason, "below_minimum_effect");
  assert.equal(tied.lower, 0);

  const worse = decideAcceptance({
    items: pairs(repeated(40, [1, 0])),
    parameters: rule,
  });
  assert.equal(worse.accept, false);
  assert.ok((worse.lower ?? 0) < 0);

  const noisy = decideAcceptance({
    items: pairs([...repeated(21, [0, 1]), ...repeated(19, [1, 0])]),
    parameters: rule,
  });
  assert.equal(noisy.accept, false);
  assert.equal(noisy.reason, "below_minimum_effect");
});

test("the paired bootstrap is deterministic for a fixed seed", () => {
  const items = pairs([...repeated(21, [0, 1]), ...repeated(19, [1, 0])]);
  const first = decideAcceptance({ items, parameters: rule });
  const second = decideAcceptance({ items, parameters: rule });
  assert.deepEqual(first, second);
  assert.equal(mulberry32(17)(), mulberry32(17)());
  assert.notEqual(mulberry32(17)(), mulberry32(99)());
});

test("Wilson-Newcombe fallback decides when pairing is missing", () => {
  const clear = decideAcceptance({
    unpaired: {
      candidateSuccesses: 90,
      candidateTrials: 100,
      incumbentSuccesses: 40,
      incumbentTrials: 100,
    },
    parameters: rule,
  });
  assert.equal(clear.method, "newcombe-wilson");
  assert.equal(clear.accept, true);
  assert.ok((clear.lower ?? 0) > 0);

  const tied = decideAcceptance({
    unpaired: {
      candidateSuccesses: 50,
      candidateTrials: 100,
      incumbentSuccesses: 50,
      incumbentTrials: 100,
    },
    parameters: rule,
  });
  assert.equal(tied.accept, false);

  const noisy = decideAcceptance({
    unpaired: {
      candidateSuccesses: 52,
      candidateTrials: 100,
      incumbentSuccesses: 48,
      incumbentTrials: 100,
    },
    parameters: rule,
  });
  assert.equal(noisy.accept, false);
  assert.ok((noisy.lower ?? 0) < 0);
});

test("minimumItems blocks a gain that is otherwise clear", () => {
  const decision = decideAcceptance({
    items: pairs(repeated(4, [0, 1])),
    parameters: { ...rule, minimumItems: 10 },
  });
  assert.equal(decision.accept, false);
  assert.equal(decision.reason, "minimum_items");
});

test("one-shot is accepted when it is better and ignored when it is worse", () => {
  const better = emptySeedLog(1, "baseline");
  appendRound(better, {
    candidateId: "one-shot",
    promptHash: "one",
    split: "validation",
    items: pairs(repeated(24, [0, 1])),
    rule,
  });
  appendRound(better, {
    candidateId: "one-shot",
    promptHash: "one",
    split: "audit",
    items: pairs(repeated(24, [0, 1])),
    rule,
  });
  assert.equal(better.served.id, "one-shot");

  const worse = emptySeedLog(2, "baseline");
  appendRound(worse, {
    candidateId: "one-shot",
    promptHash: "one",
    split: "validation",
    items: pairs(repeated(24, [1, 0])),
    rule,
  });
  assert.equal(worse.served.id, "baseline");
  assert.equal(replaySeed(better, rule).matched, true);
  assert.equal(replaySeed(worse, rule).matched, true);
});

test("a later accepted round with a smaller effect does not replace the earlier one", () => {
  const log = emptySeedLog(8, "baseline");
  const strong = pairs(repeated(20, [0, 1]));
  const weak = pairs([...repeated(4, [0, 1]), ...repeated(16, [1, 1])]);
  appendRound(log, { candidateId: "early", promptHash: "early", split: "validation", items: strong, rule });
  appendRound(log, { candidateId: "early", promptHash: "early", split: "audit", items: strong, rule });
  appendRound(log, { candidateId: "later", promptHash: "later", split: "validation", items: weak, rule });
  appendRound(log, { candidateId: "later", promptHash: "later", split: "audit", items: weak, rule });
  assert.equal(log.served.id, "early");
  assert.ok(log.rounds[1]!.decision.effect > log.rounds[3]!.decision.effect);
  assert.equal(replaySeed(log, rule).matched, true);
});

test("each comparison keeps the id of the candidate that was scored", () => {
  const known = [
    { id: "first", promptHash: "aaa" },
    { id: "second", promptHash: "bbb" },
  ];
  assert.equal(candidateIdFor("bbb", known), "second");
  assert.notEqual(candidateIdFor("bbb", known), known[0]!.id);
});

test("a later rejected round does not replace the accepted incumbent", () => {
  const log = emptySeedLog(3, "baseline");
  appendRound(log, {
    candidateId: "one-shot",
    promptHash: "one",
    split: "validation",
    items: pairs(repeated(24, [0, 1])),
    rule,
  });
  appendRound(log, {
    candidateId: "one-shot",
    promptHash: "one",
    split: "audit",
    items: pairs(repeated(24, [0, 1])),
    rule,
  });
  appendRound(log, {
    candidateId: "controller",
    promptHash: "later",
    split: "validation",
    items: pairs(repeated(24, [1, 0])),
    rule,
  });
  assert.equal(log.served.id, "one-shot");
  assert.equal(log.rounds[2]?.incumbentId, "one-shot");
  assert.equal(log.rounds[2]?.decision.accept, false);
  const replay = replaySeed(log, rule);
  assert.equal(replay.matched, true);
  assert.equal(replay.served.id, "one-shot");
  log.rounds[0]!.decision = { ...log.rounds[0]!.decision, accept: false, reason: "below_minimum_effect" };
  assert.equal(replaySeed(log, rule).matched, false);
});

test("served id is the baseline or a candidate that passed both splits", () => {
  const accepted = acceptedSeed(1);
  assert.equal(servedId(accepted), "one-shot");
  assert.equal(replaySeed(accepted, rule).matched, true);
  const unchanged = unchangedSeed(2);
  assert.equal(servedId(unchanged), "baseline");
  const auditFail = emptySeedLog(3, "baseline");
  appendRound(auditFail, {
    candidateId: "one-shot",
    promptHash: "one",
    split: "validation",
    items: pairs(repeated(8, [0, 1])),
    rule,
  });
  appendRound(auditFail, {
    candidateId: "one-shot",
    promptHash: "one",
    split: "audit",
    items: pairs(repeated(8, [1, 0])),
    rule,
  });
  assert.equal(servedId(auditFail), "baseline");
  const rolled = acceptedSeed(4);
  rolled.observation = "rolled_back";
  rolled.served = { ...rolled.baseline };
  assert.equal(rolled.rolledBackIds, undefined);
  assert.equal(settleImported(rolled), "baseline");
  assert.equal(replaySeed(rolled, rule).matched, true);
});

test("a named rollback drops that candidate and an old log still drops the latest", () => {
  const log = emptySeedLog(9, "baseline");
  const strong = pairs(repeated(24, [0, 1]));
  appendRound(log, { candidateId: "one-shot", promptHash: "one", split: "validation", items: strong, rule });
  appendRound(log, { candidateId: "one-shot", promptHash: "one", split: "audit", items: strong, rule });
  noteRolledBack(log, ["one-shot"]);
  appendRound(log, { candidateId: "follow", promptHash: "follow", split: "validation", items: strong, rule });
  appendRound(log, { candidateId: "follow", promptHash: "follow", split: "audit", items: strong, rule });
  assert.equal(log.rounds[2]?.incumbentId, "baseline");
  assert.equal(log.served.id, "follow");
  assert.deepEqual(log.rolledBackIds, ["one-shot"]);
  assert.equal(replaySeed(log, rule).matched, true);

  const legacy = acceptedSeed(10);
  legacy.observation = "rolled_back";
  delete legacy.rolledBackIds;
  legacy.served = settleSeed(legacy);
  assert.equal(legacy.served.id, "baseline");
  assert.equal(replaySeed(legacy, rule).matched, true);
});

test("the decision log records the point-estimate margin and replay checks it", () => {
  const gate = { ...rule, samples: 400 };
  const below = emptySeedLog(11, "baseline");
  appendRound(below, {
    candidateId: "small",
    promptHash: "small",
    split: "validation",
    items: pairs([...repeated(8, [0, 1]), ...repeated(192, [0, 0])]),
    rule: gate,
    minimumImprovement: 0.05,
  });
  appendRound(below, {
    candidateId: "small",
    promptHash: "small",
    split: "audit",
    items: pairs([...repeated(8, [0, 1]), ...repeated(192, [0, 0])]),
    rule: gate,
    minimumImprovement: 0.05,
  });
  assert.equal(below.rounds[0]?.decision.accept, true);
  assert.equal(below.rounds[0]?.margin?.outcome, "below_margin");
  assert.equal(below.rounds[0]?.margin?.passed, false);
  assert.equal(settleSeed(below).id, "baseline");
  assert.equal(replaySeed(below, gate).matched, true);
  below.rounds[0]!.margin = { ...below.rounds[0]!.margin!, passed: true, outcome: "passed" };
  assert.equal(replaySeed(below, gate).matched, false);

  const at = emptySeedLog(12, "baseline");
  const wins = pairs([...repeated(10, [0, 1]), ...repeated(190, [1, 1])]);
  appendRound(at, {
    candidateId: "enough",
    promptHash: "enough",
    split: "validation",
    items: wins,
    rule: gate,
    minimumImprovement: 0.05,
  });
  appendRound(at, {
    candidateId: "enough",
    promptHash: "enough",
    split: "audit",
    items: wins,
    rule: gate,
    minimumImprovement: 0.05,
  });
  assert.equal(at.rounds[1]?.margin?.outcome, "passed");
  assert.equal(at.rounds[1]?.decision.accept, true);
  assert.equal(settleSeed(at).id, "enough");
  assert.equal(replaySeed(at, gate).matched, true);
});

test("reading a decision log accepts a hash and a matching prompt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "prompt-text-"));
  try {
    const text = "answer from the notes";
    const hashed = promptHash(text);
    const path = join(directory, "log.json");
    const base = emptySeedLog(1, "baseline");
    base.candidates = [{ id: "c", promptHash: hashed }];
    writeDecisionLog(path, [base]);
    assert.equal(readDecisionLog(path).seeds[0]?.candidates?.[0]?.prompt, undefined);
    base.candidates = [{ id: "c", promptHash: hashed, prompt: text }];
    writeDecisionLog(path, [base]);
    assert.equal(readDecisionLog(path).seeds[0]?.candidates?.[0]?.prompt, text);
    base.candidates = [{ id: "c", promptHash: hashed, prompt: "other words" }];
    writeDecisionLog(path, [base]);
    assert.throws(() => readDecisionLog(path), /does not match its hash/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("explain matches Python with and without candidate prompt text", async () => {
  const fixturePath = fileURLToPath(
    new URL("../../test/fixtures/explain-candidate-prompts.json", import.meta.url),
  );
  const fixture = readFileSync(fixturePath, "utf8");
  const nodeText = formatExplanation(explainDecisionText(fixture));
  const parsed = JSON.parse(fixture) as {
    seeds: { seed: number; candidates: { prompt?: string }[] }[];
  };
  const hashOnly = structuredClone(parsed);
  const withText = structuredClone(parsed);
  delete hashOnly.seeds[0]!.candidates[0]!.prompt;
  delete hashOnly.seeds[1]!.candidates[0]!.prompt;
  withText.seeds[0]!.candidates[0]!.prompt = "notes from the user";
  withText.seeds[1]!.candidates[0]!.prompt = "notes from the user";
  assert.equal(
    formatExplanation(explainDecisionText(JSON.stringify(hashOnly))),
    formatExplanation(explainDecisionText(JSON.stringify(withText))),
  );
  const directory = await mkdtemp(join(tmpdir(), "explain-parity-"));
  const path = join(directory, "decisions.json");
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, fixture);
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const nodeJson = spawnSync(process.execPath, [cliPath(), "explain", path, "--json"], {
      encoding: "utf8",
    });
    assert.equal(nodeJson.status, 0, nodeJson.stderr);
    const pythonJson = spawnSync("python3", ["-m", "loopiter", "explain", path, "--json"], {
      cwd: root,
      env: { ...process.env, PYTHONPATH: join(root, "python/src") },
      encoding: "utf8",
    });
    assert.equal(pythonJson.status, 0, pythonJson.stderr);
    assert.deepEqual(JSON.parse(pythonJson.stdout), JSON.parse(nodeJson.stdout));
    const pythonText = spawnSync("python3", ["-m", "loopiter", "explain", path], {
      cwd: root,
      env: { ...process.env, PYTHONPATH: join(root, "python/src") },
      encoding: "utf8",
    });
    assert.equal(pythonText.status, 0, pythonText.stderr);
    assert.equal(pythonText.stdout, nodeText);
    const lines = nodeText.trim().split("\n");
    assert.deepEqual(
      lines.filter((line) => line.startsWith("seed 1 ")).map((line) => line.replace("seed 1 ", "")),
      lines.filter((line) => line.startsWith("seed 2 ")).map((line) => line.replace("seed 2 ", "")),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("decision logs store a prompt hash unless prompt text is requested", () => {
  const text = "answer from the notes";
  const hashed = promptHash(text);
  const hidden = emptySeedLog(21, "baseline");
  noteCandidate(hidden, { id: "c", promptHash: hashed, prompt: text });
  assert.equal(hidden.candidates?.[0]?.promptHash, hashed);
  assert.equal(hidden.candidates?.[0]?.prompt, undefined);
  const shown = emptySeedLog(22, "baseline");
  noteCandidate(shown, { id: "c", promptHash: hashed, prompt: text }, { recordPromptText: true });
  assert.equal(shown.candidates?.[0]?.prompt, text);

  const gate = { ...rule, samples: 400 };
  const log = emptySeedLog(23, "baseline");
  const items = pairs(repeated(24, [0, 1]));
  appendRound(log, { candidateId: "c", promptHash: hashed, split: "validation", items, rule: gate });
  appendRound(log, { candidateId: "c", promptHash: hashed, split: "audit", items, rule: gate });
  log.candidates = [{ id: "c", promptHash: hashed }];
  assert.equal(replaySeed(log, gate).matched, true);
  log.candidates = [{ id: "c", promptHash: hashed, prompt: text }];
  assert.equal(replaySeed(log, gate).matched, true);
  log.candidates = [{ id: "c", promptHash: hashed, prompt: "other words" }];
  assert.equal(replaySeed(log, gate).matched, false);
});

test("compare applies a noise floor only when the policy asks for that split", () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    id: `item-${index}`,
    episodeId: `item-${index}`,
    entityId: `item-${index}`,
    occurredAt: "2026-03-15T12:00:00.000Z",
    observedAt: "2026-03-15T13:00:00.000Z",
    source: "verified-export",
    input: null,
    label: null,
  }));
  const steady: Comparison = {
    cases: rows.map((row) => ({ id: row.id, baseline: 0, candidate: 1, baselineRepeat: 0 })),
    metrics: { accuracy: 1 },
    estimatedServingCost: 0,
  };
  const noisy: Comparison = {
    cases: rows.map((row, index) => ({
      id: row.id,
      baseline: 0.5,
      candidate: 0.55,
      baselineRepeat: index % 2 === 0 ? 0.9 : 0.1,
    })),
    metrics: { accuracy: 0.55 },
    estimatedServingCost: 0,
  };
  const confidence = policy({
    acceptance: "confidence",
    minimumEffect: 0,
    confidence: 0.9,
    bootstrapSamples: 200,
    bootstrapSeed: 17,
    minimumItems: 0,
    noiseFloor: { validation: true },
  });
  const measured = compare(steady, rows, confidence, false);
  const ignored = compare(steady, rows, policy({
    acceptance: "confidence",
    minimumEffect: 0,
    confidence: 0.9,
    bootstrapSamples: 200,
    bootstrapSeed: 17,
    minimumItems: 0,
  }), false);
  assert.equal(measured.passed, ignored.passed);
  assert.equal(measured.noiseFloor.value, 0);
  assert.equal(measured.bindingThreshold, "tie");
  assert.equal(ignored.noiseFloor.method, "not_measured");
  assert.equal(ignored.noiseFloor.value, null);
  const rejected = compare(noisy, rows, confidence, false);
  assert.equal(rejected.passed, false);
  assert.equal(rejected.bindingThreshold, "noise_floor");
  assert.equal(compare(noisy, rows, confidence, true).noiseFloor.method, "not_measured");
  assert.throws(() => compare({
    ...steady,
    cases: steady.cases.map(({ baselineRepeat: _repeat, ...row }) => row),
  }, rows, confidence, false));
  const fixed = policy();
  fixed.objective = { ...fixed.objective, noiseFloor: { validation: true } };
  const fixedResult = compare(steady, rows, fixed, false);
  assert.equal(fixedResult.noiseFloor.method, "not_measured");
  assert.equal(fixedResult.noiseFloor.value, null);
});

test("immediate confidence rejects a point estimate below the margin and keeps one at the margin", () => {
  const below = pairedCases(8, 192);
  const at = pairedCases(10, 190);
  const rowsFor = (cases: { id: string }[]) =>
    cases.map((row) => ({
      id: row.id,
      episodeId: row.id,
      entityId: row.id,
      occurredAt: "2026-03-15T12:00:00.000Z",
      observedAt: "2026-03-15T13:00:00.000Z",
      source: "verified-export",
      input: null,
      label: null,
    }));
  const fixed = policy();
  const confidence = policy({
    acceptance: "confidence",
    minimumEffect: 0,
    confidence: 0.9,
    bootstrapSamples: 400,
    bootstrapSeed: 17,
    minimumItems: 0,
  });
  const fixedValidation = compare(reportOf(below), rowsFor(below), fixed, false);
  const belowValidation = compare(reportOf(below), rowsFor(below), confidence, false);
  assert.equal(fixedValidation.passed, false);
  assert.equal(fixedValidation.outcome, "rejected");
  assert.equal(fixedValidation.margin, null);
  assert.equal(belowValidation.improvement < confidence.objective.minimumImprovement, true);
  assert.equal(belowValidation.lower !== null && belowValidation.lower > 0, true);
  assert.equal(belowValidation.passed, false);
  assert.equal(belowValidation.outcome, "rejected");
  assert.equal(belowValidation.marginBlocked, true);
  assert.equal(belowValidation.margin?.outcome, "below_margin");
  assert.equal(belowValidation.decisive, 8);
  assert.equal(compare(reportOf(below), rowsFor(below), confidence, true).passed, false);

  const atValidation = compare(reportOf(at), rowsFor(at), confidence, false);
  assert.equal(atValidation.improvement >= confidence.objective.minimumImprovement, true);
  assert.equal(atValidation.lower !== null && atValidation.lower > 0, true);
  assert.equal(atValidation.passed, true);
  assert.equal(atValidation.outcome, "accepted");
  assert.equal(atValidation.marginBlocked, false);
  assert.equal(atValidation.margin?.outcome, "passed");
  assert.equal(compare(reportOf(at), rowsFor(at), confidence, true).passed, true);
});

function pairedCases(wins: number, ties: number): { id: string; baseline: number; candidate: number }[] {
  return [
    ...Array.from({ length: wins }, (_, index) => ({ id: `up-${index}`, baseline: 0, candidate: 1 })),
    ...Array.from({ length: ties }, (_, index) => ({ id: `tie-${index}`, baseline: 0, candidate: 0 })),
  ];
}

function reportOf(cases: { id: string; baseline: number; candidate: number }[]): Comparison {
  const wins = cases.filter((row) => row.candidate > row.baseline).length;
  return {
    cases,
    metrics: { accuracy: wins / cases.length },
    estimatedServingCost: 0,
  };
}

test("fewer decisive items than the floor are insufficient, and one more can accept", () => {
  assert.equal(minimumDecisiveFloor(0.9), 5);
  assert.equal(minimumDecisiveFloor(0.95), 6);
  const strict = { ...rule, minimumDecisive: 5 };
  const short = decideAcceptance({
    items: pairs(repeated(4, [0, 1])),
    parameters: strict,
  });
  assert.equal(short.accept, false);
  assert.equal(short.outcome, "insufficient");
  assert.equal(short.reason, "insufficient_decisive");
  assert.equal(short.decisive, 4);
  assert.equal(short.required, 5);
  assert.equal(short.lower, null);
  assert.equal(short.upper, null);
  assert.equal(short.effect, 1);
  const ties = decideAcceptance({
    items: pairs(repeated(12, [1, 1])),
    parameters: strict,
  });
  assert.equal(ties.outcome, "insufficient");
  assert.equal(ties.decisive, 0);
  assert.equal(ties.required, 5);
  const enough = decideAcceptance({
    items: pairs(repeated(5, [0, 1])),
    parameters: strict,
  });
  assert.equal(enough.outcome, "accepted");
  assert.equal(enough.decisive, 5);
  assert.equal(enough.required, 5);
  assert.ok((enough.lower ?? 0) > 0);
  const unguarded = decideAcceptance({
    items: pairs(repeated(4, [0, 1])),
    parameters: rule,
  });
  assert.equal(unguarded.outcome, "accepted");
  assert.equal(unguarded.required, null);
  assert.equal(unguarded.decisive, 4);
});

const headroomRule: GateParameters = {
  ...rule,
  minimumDecisive: 5,
  decisiveFloor: "headroom",
  solvedScore: 1,
  maxRegressions: 1,
};

test("an obvious gain on 60 items is accepted and a noisy 15-versus-16 split is rejected", () => {
  assert.equal(headroomDecisiveRequirement(5, 12, 60), 5);
  assert.equal(headroomDecisiveRequirement(5, 4, 60), 4);
  assert.equal(headroomDecisiveRequirement(5, 0, 60), 5);
  const obvious = decideAcceptance({
    items: pairs([...repeated(12, [0, 1]), ...repeated(48, [1, 1])]),
    parameters: headroomRule,
  });
  assert.equal(obvious.accept, true);
  assert.equal(obvious.reason, "accepted");
  assert.equal(obvious.itemCount, 60);
  assert.equal(obvious.decisive, 12);
  assert.equal(obvious.required, 5);
  assert.equal(obvious.headroom, 12);
  assert.equal(obvious.regressions, 0);
  assert.ok((obvious.lower ?? 0) > 0);
  const capped = decideAcceptance({
    items: pairs([...repeated(4, [0, 1]), ...repeated(56, [1, 1])]),
    parameters: headroomRule,
  });
  assert.equal(capped.accept, true);
  assert.equal(capped.outcome, "accepted");
  assert.equal(capped.required, 4);
  assert.equal(capped.headroom, 4);
  assert.ok((capped.lower ?? 0) > 0);
  const absolute = decideAcceptance({
    items: pairs([...repeated(4, [0, 1]), ...repeated(56, [1, 1])]),
    parameters: { ...rule, minimumDecisive: 5 },
  });
  assert.equal(absolute.outcome, "insufficient");
  assert.equal(absolute.required, 5);
  const noisy = decideAcceptance({
    items: pairs([...repeated(16, [0, 1]), ...repeated(15, [1, 0])]),
    parameters: { ...headroomRule, maxRegressions: 15 },
  });
  assert.equal(noisy.accept, false);
  assert.equal(noisy.reason, "below_minimum_effect");
  assert.equal(noisy.regressions, 15);
  assert.ok((noisy.lower ?? 1) <= 0);
});

test("small headroom stays uncertified unless the lower bound clears", () => {
  const oneOfThree = decideAcceptance({
    items: pairs([...repeated(1, [0, 1]), ...repeated(2, [0, 0]), ...repeated(15, [1, 1])]),
    parameters: headroomRule,
  });
  assert.equal(oneOfThree.itemCount, 18);
  assert.equal(oneOfThree.headroom, 3);
  assert.equal(oneOfThree.decisive, 1);
  assert.equal(oneOfThree.required, 3);
  assert.equal(oneOfThree.outcome, "insufficient");
  assert.equal(oneOfThree.accept, false);
  assert.equal(oneOfThree.lower, null);

  const solved = decideAcceptance({
    items: pairs(repeated(18, [1, 1])),
    parameters: headroomRule,
  });
  assert.equal(solved.headroom, 0);
  assert.equal(solved.required, 5);
  assert.equal(solved.outcome, "insufficient");

  for (const fixes of [1, 2]) {
    const thin = decideAcceptance({
      items: pairs([...repeated(fixes, [0, 1]), ...repeated(18 - fixes, [1, 1])]),
      parameters: headroomRule,
    });
    assert.equal(thin.headroom, fixes);
    assert.equal(thin.decisive, fixes);
    assert.equal(thin.required, fixes);
    assert.equal(thin.outcome, "insufficient");
    assert.equal(thin.reason, "insufficient_decisive");
    assert.equal(thin.lower, null);
  }

  const certified = decideAcceptance({
    items: pairs([...repeated(3, [0, 1]), ...repeated(15, [1, 1])]),
    parameters: headroomRule,
  });
  assert.equal(certified.itemCount, 18);
  assert.equal(certified.headroom, 3);
  assert.equal(certified.outcome, "accepted");
  assert.ok((certified.lower ?? 0) > 0);
});

test("a short headroom count still rejects a net loss and ledgers it", () => {
  // 1 previously solved item broken, 3 unsolved, 6 unchanged.
  const items = pairs([
    ...repeated(1, [1, 0]),
    ...repeated(3, [0, 0]),
    ...repeated(6, [1, 1]),
  ]);
  const base = { decisiveFloor: "headroom" as const, solvedScore: 1, samples: 500, seed: 17 };
  for (const maxRegressions of [undefined, 1] as const) {
    const decision = decideAcceptance({
      items,
      parameters: maxRegressions === undefined ? base : { ...base, maxRegressions },
    });
    assert.equal(decision.decisive, 1);
    assert.equal(decision.headroom, 3);
    assert.equal(decision.required, 3);
    assert.equal(decision.itemCount, 10);
    assert.ok(decision.effect < 0);
    assert.equal(decision.upper, 0);
    assert.equal(decision.accept, false);
    assert.equal(decision.outcome, "rejected");
    assert.equal(decision.reason, "below_minimum_effect");
  }
  const blocked = decideAcceptance({
    items,
    parameters: { ...base, maxRegressions: 0 },
  });
  assert.equal(blocked.outcome, "rejected");
  assert.equal(blocked.reason, "regression_guard");
  const tied = decideAcceptance({
    items: pairs(repeated(10, [1, 1])),
    parameters: base,
  });
  assert.equal(tied.outcome, "insufficient");
  assert.equal(tied.reason, "insufficient_decisive");
  assert.equal(tied.upper, null);
});

test("headroom rejects a loss whose upper bound is below the minimum effect", () => {
  const items = pairs([...repeated(18, [1, 0]), ...repeated(2, [0, 0])]);
  const harmful = decideAcceptance({
    items,
    parameters: { decisiveFloor: "headroom", solvedScore: 1 },
  });
  const plain = decideAcceptance({ items });
  assert.equal(harmful.accept, false);
  assert.equal(harmful.outcome, "rejected");
  assert.equal(harmful.reason, "below_minimum_effect");
  assert.equal(harmful.effect, -0.9);
  assert.equal(harmful.headroom, 2);
  assert.equal(harmful.itemCount, 20);
  assert.equal(harmful.lower, plain.lower);
  assert.equal(harmful.upper, plain.upper);
  assert.ok((harmful.upper ?? 0) < 0);
  assert.equal(plain.outcome, "rejected");
  assert.equal(plain.reason, "below_minimum_effect");
});

test("a net-positive headroom miss below the minimum effect is rejected", () => {
  const decision = decideAcceptance({
    items: pairs([...repeated(2, [0, 1]), ...repeated(18, [1, 1])]),
    parameters: { decisiveFloor: "headroom", solvedScore: 1, minimumEffect: 1 },
  });
  assert.ok(decision.effect > 0);
  assert.ok((decision.upper ?? 1) < 1);
  assert.equal(decision.outcome, "rejected");
  assert.equal(decision.reason, "below_minimum_effect");
});

test("the regression guard rejects extra broken passes when the lower bound is positive", () => {
  const decision = decideAcceptance({
    items: pairs([...repeated(20, [0, 1]), ...repeated(2, [1, 0]), ...repeated(38, [1, 1])]),
    parameters: headroomRule,
  });
  assert.equal(decision.accept, false);
  assert.equal(decision.outcome, "rejected");
  assert.equal(decision.reason, "regression_guard");
  assert.equal(decision.regressions, 2);
  assert.equal(decision.regressionLimit, 1);
  assert.equal(decision.itemCount, 60);
  assert.ok((decision.lower ?? 0) > 0);
  const allowed = decideAcceptance({
    items: pairs([...repeated(20, [0, 1]), ...repeated(1, [1, 0]), ...repeated(39, [1, 1])]),
    parameters: headroomRule,
  });
  assert.equal(allowed.regressions, 1);
  assert.equal(allowed.accept, true);
  assert.ok((allowed.lower ?? 0) > 0);
});

test("compare maps solved score from the range, including minimize", () => {
  const policy = headroomPolicy("minimize");
  const gain = [
    ...Array.from({ length: 12 }, (_, index) => ({ id: `down-${index}`, baseline: 1, candidate: 0 })),
    ...Array.from({ length: 48 }, (_, index) => ({ id: `solved-${index}`, baseline: 0, candidate: 0 })),
  ];
  const gained = compare(reportOf(gain), gain.map((row) => ({ id: row.id })) as DatasetRow[], policy, false);
  assert.equal(gained.passed, true);
  assert.equal(gained.outcome, "accepted");
  assert.equal(gained.headroom, 12);
  assert.equal(gained.regressions, 0);
  assert.ok((gained.lower ?? 0) > 0);
  const mixed = [
    ...Array.from({ length: 20 }, (_, index) => ({ id: `down-${index}`, baseline: 1, candidate: 0 })),
    ...Array.from({ length: 2 }, (_, index) => ({ id: `up-${index}`, baseline: 0, candidate: 1 })),
    ...Array.from({ length: 38 }, (_, index) => ({ id: `solved-${index}`, baseline: 0, candidate: 0 })),
  ];
  const regressed = compare(
    reportOf(mixed),
    mixed.map((row) => ({ id: row.id })) as DatasetRow[],
    policy,
    false,
  );
  assert.equal(regressed.outcome, "rejected");
  assert.equal(regressed.reason, "regression_guard");
  assert.equal(regressed.regressions, 2);
  assert.equal(regressed.headroom, 20);
});

function headroomPolicy(direction: "maximize" | "minimize"): AutonomyPolicy {
  return {
    version: "headroom-test",
    target: { kind: "prompt", key: "headroom" },
    changeSchema: { type: "object" },
    objective: {
      metric: "accuracy",
      direction,
      minimumImprovement: 0,
      range: [0, 1],
      alpha: 0.05,
      acceptance: "confidence",
      minimumEffect: 0,
      confidence: 0.9,
      bootstrapSamples: 500,
      bootstrapSeed: 17,
      minimumValidationDecisive: 5,
      decisiveFloor: "headroom",
      maxRegressions: 1,
    },
    guardrails: [],
    trustedSources: ["verified-human"],
    minimumNewUnits: 1,
    minimumValidationUnits: 1,
    minimumAuditUnits: 1,
    outcomeMaturityMs: 0,
    maximumRows: 1000,
    daily: { modelRequests: 1, tokens: 1, deployments: 1 },
    callbackReservation: { modelRequests: 1, tokens: 1 },
    cooldownMs: 0,
    rollout: { mode: "immediate" },
    observation: {
      minimumDurationMs: 0,
      timeoutMs: 1,
      minimumUnits: 1,
      guardrails: [],
      onTimeout: "rollback",
      onFailure: "rollback",
    },
    onInsufficientEvidence: "wait",
    onUncertainDeployment: "reconcile",
  };
}

test("the rejection ledger keeps a refused edit and blocks that proposal", () => {
  const proposal = { bullets: "try the other order" };
  const proposalKey = "32599281f27efdda33964d5bd0afddc5c66c59df826c0b51569dd1d3fc4d5e3d";
  assert.equal(rejectionProposalKey(proposal), proposalKey);
  const hidden = rejectionEdit({
    proposal,
    reason: "regression_guard",
    effect: 0.2,
    lower: 0.1,
    upper: 0.3,
    decisive: 12,
    required: 5,
    regressions: 2,
    itemCount: 60,
  });
  assert.equal(hidden.proposal, proposalKey);
  assert.equal(hidden.summary, "");
  const edit = rejectionEdit({
    proposal,
    includeSummary: true,
    reason: "regression_guard",
    effect: 0.2,
    lower: 0.1,
    upper: 0.3,
    decisive: 12,
    required: 5,
    regressions: 2,
    itemCount: 60,
  });
  assert.equal(edit.proposal, proposalKey);
  assert.match(edit.summary, /try the other order/);
  let ledger = rememberRejection({ entries: [] }, edit);
  assert.equal(ledgerBlocks(ledger, edit.proposal), true);
  assert.equal(ledgerBlocks(ledger, rejectionProposalKey({ bullets: "other" })), false);
  const updated = rejectionEdit({
    proposal,
    includeSummary: true,
    reason: "below_minimum_effect",
    effect: 0.01,
    lower: -0.02,
    upper: 0.04,
    decisive: 31,
    required: 5,
    regressions: 15,
    itemCount: 31,
  });
  ledger = rememberRejection(ledger, updated);
  assert.equal(ledger.entries.length, 1);
  assert.equal(ledger.entries[0]!.reason, "below_minimum_effect");
  assert.deepEqual(loadRejectionLedger(JSON.parse(JSON.stringify(ledger))), ledger);
  assert.throws(() => loadRejectionLedger({ entries: [{ proposal: "nope" }] }), /proposal key/);
  const many: RejectedEdit[] = Array.from({ length: REJECTION_LEDGER_LIMIT + 3 }, (_, index) =>
    rejectionEdit({
      proposal: { id: index },
      reason: "below_minimum_effect",
      effect: 0,
      lower: 0,
      upper: 0,
      decisive: 10,
      required: 5,
      regressions: null,
      itemCount: 60,
    }),
  );
  let full = rememberRejection({ entries: [] }, many[0]!);
  for (const row of many.slice(1)) full = rememberRejection(full, row);
  assert.equal(full.entries.length, REJECTION_LEDGER_LIMIT);
  assert.equal(ledgerBlocks(full, many[0]!.proposal), false);
  assert.equal(ledgerBlocks(full, many.at(-1)!.proposal), true);
  const aliased = JSON.parse(JSON.stringify(edit)) as Record<string, unknown>;
  aliased.item_count = aliased.itemCount;
  delete aliased.itemCount;
  assert.equal(loadRejectionLedger({ entries: [aliased] }).entries[0]!.itemCount, edit.itemCount);
});

const proposalCorpus = {
  accent: "café",
  quotes: "“quoted”",
  dash: "em — dash",
  emoji: "😀",
  zero: -0,
  nested: [-0, "é"],
};

test("a lone surrogate proposal digest matches JSON.stringify", () => {
  assert.equal(
    rejectionProposalKey({ note: "\uD800" }),
    "af7f162b2ae90c8ba6787b8dec2650a37e9e87e2e562cb0f6dea276d081bd033",
  );
});

test("a rejection excerpt redacts a key that starts the next line", () => {
  const longKey = ["sk-", "abcd", "efghijklmnop"].join("");
  const projKey = ["sk-", "pro", "j-", "abcd", "efghijklmnop"].join("");
  const ordinary = [
    "risk-assessment",
    "task-runner",
    "desk-lamp",
    "risk-assessmentsummary",
    "task-scheduler-config",
    "risk-based-approach-for-review",
    "flask-restful-extension",
  ].join(" ");
  assert.equal(redactKnownSecrets(ordinary, []), ordinary);
  assert.equal(redactKnownSecrets(`key${longKey}`, []).includes(longKey), true);
  for (const key of [longKey, projKey]) {
    for (const escape of ["\\n", "\\t"]) {
      assert.equal(redactKnownSecrets(`note${escape}${key}`, []).includes(key), false);
    }
    const summary = rejectionSummary(`intro\n${key}`);
    assert.equal(summary.includes(key), false);
    assert.match(summary, /\[redacted\]/);
  }
});

test("a rejection excerpt redacts a declared password split by a newline", () => {
  const secret = "welcomepass99";
  const split = `${secret.slice(0, 4)}\n${secret.slice(4)}`;
  const parsed = JSON.parse(rejectionSummary({ note: split }, [secret])) as { note: string };
  assert.equal(parsed.note.includes(secret.slice(0, 4)), false);
  assert.equal(parsed.note.includes(secret.slice(4)), false);
  assert.match(parsed.note, /\[redacted\]/);
});

test("a rejection excerpt keeps both keys that redact to the same text", () => {
  const secret = "welcomepass";
  const parsed = JSON.parse(
    rejectionSummary({ [secret]: "one", [secret.toUpperCase()]: "two" }, [secret]),
  ) as Record<string, string>;
  assert.deepEqual(Object.keys(parsed).sort(), ["[redacted]", "[redacted]#2"].sort());
  assert.deepEqual([parsed["[redacted]"], parsed["[redacted]#2"]].sort(), ["one", "two"].sort());
});

test("an integral float proposal digest matches Python", () => {
  assert.equal(
    rejectionProposalKey({ score: 1.0 }),
    "9b9b3a1471309177261cfe65ea9c298e0dd372e4b5d087f8d35d7b732485373d",
  );
});

test("a rejection excerpt keeps a prototype-named key", () => {
  const summary = rejectionSummary({ ["__proto__"]: { note: "kept-value" } });
  assert.equal(summary, '{"__proto__":{"note":"kept-value"}}');
});

test("a rejection excerpt redacts a declared password before serialization", () => {
  const quoted = 'p"ss\\word';
  const once = JSON.stringify(quoted).slice(1, -1);
  const twice = JSON.stringify(once).slice(1, -1);
  for (const spelling of [quoted, once, twice]) {
    const parsed = JSON.parse(
      rejectionSummary({ meta: { note: `pw ${spelling}`, [spelling]: "kept" } }, [quoted]),
    ) as { meta: { note: string } };
    assert.equal(parsed.meta.note.includes(quoted), false);
    assert.equal(parsed.meta.note.includes(once), false);
    assert.equal(parsed.meta.note.includes(twice), false);
    assert.match(parsed.meta.note, /\[redacted\]/);
    assert.equal(
      Object.keys(parsed).some((key) => key.includes(quoted) || key.includes(once) || key.includes(twice)),
      false,
    );
  }
});

test("rejection summaries redact shaped tokens, case changes, and a cut marker", () => {
  const jwt = ["eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJ1c2VyIn0.", "signaturevalue"].join("");
  const aws = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
  const sk = ["sk-", "bare", "secretvalue99"].join("");
  const glued = rejectionSummary(`key${jwt} key${aws} ${sk}`);
  assert.equal(glued.includes(jwt), false);
  assert.equal(glued.includes(aws), false);
  assert.equal(glued.includes(sk), false);
  const secret = "Welcomepass99";
  const changed = rejectionSummary(`see ${secret.toLowerCase()} ${Buffer.from(secret).toString("base64")}`, [
    secret,
  ]);
  assert.equal(changed.toLowerCase().includes(secret.toLowerCase()), false);
  assert.equal(changed.includes(Buffer.from(secret).toString("base64")), false);
  assert.equal(trimPartialRedactionMarker("Bearer [re"), "Bearer ");
  assert.equal(trimPartialRedactionMarker("done [redacted]"), "done [redacted]");
  const summary = rejectionSummary(`${"a".repeat(REJECTION_SUMMARY_LIMIT - 10)}Bearer [redacted]TAIL`);
  assert.equal(summary.endsWith("[re") || summary.endsWith("[red") || summary.endsWith("[reda"), false);
  assert.equal(summary.includes("TAIL"), false);
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let longSecret = "";
  while ([...longSecret].length < 84) longSecret += alphabet;
  longSecret = [...longSecret].slice(0, 84).join("");
  for (let index = 1; index < 84; index += 1) {
    const head = [...longSecret].slice(0, index).join("");
    const tail = [...longSecret].slice(index).join("");
    assert.equal(redactKnownSecrets(`${head}\n${tail}`, [longSecret]), "[redacted]");
  }
});

test("proposal digests match for non-ASCII text and negative zero", () => {
  assert.equal(
    rejectionProposalKey(proposalCorpus),
    "f338757d02e796c3b5e7a1b5680d57e7186b13c6ee7664d4c3ed2f732c96d464",
  );
  assert.equal(rejectionProposalKey(-0), rejectionProposalKey(0));
  const summary = rejectionSummary(`${"é".repeat(100)}😀${"é".repeat(REJECTION_SUMMARY_LIMIT)}`);
  assert.equal([...summary].length, REJECTION_SUMMARY_LIMIT);
  assert.equal(summary.includes("😀"), true);
  assert.equal(
    rejectionProposalKey(summary),
    "8a0fed834d3f1ec7944b3a1ed7f1a742fb78b53b02b5a3dcbee1a9476fb792ab",
  );
});

test("a rejection summary redacts secrets before it is cut", () => {
  const password = "welcomepass";
  const harnessKey = "plainharnesskey99";
  const summary = rejectionSummary(
    { note: `keep ${password} and ${harnessKey}` },
    [password, harnessKey],
  );
  assert.equal(summary.includes(password), false);
  assert.equal(summary.includes(harnessKey), false);
  assert.match(summary, /\[redacted\]/);
  const secret = "zq-planted-secret-token";
  const lead = REJECTION_SUMMARY_LIMIT - '{"note":"'.length - 12;
  const straddling = rejectionSummary(
    { note: `${"a".repeat(lead)}${secret}tail` },
    [secret],
  );
  assert.equal(straddling.includes(secret), false);
  assert.equal(straddling.includes(secret.slice(0, 10)), false);
});

test("the python gate matches a node decision", () => {
  const items = pairs([...repeated(21, [0, 1]), ...repeated(19, [1, 0])]);
  const node = decideAcceptance({ items, parameters: rule });
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const script = `
import json
from loopiter.acceptance_gate import decide_acceptance
rule = {"minimum_effect": 0, "confidence": 0.9, "samples": 500, "seed": 17, "minimum_items": 0}
pairs = ${JSON.stringify(items.map((item) => [item.incumbent, item.candidate]))}
items = [{"id": f"item-{i}", "incumbent": a, "candidate": b} for i, (a, b) in enumerate(pairs)]
flipped = list(reversed(items))
first = decide_acceptance(items, parameters=rule)
second = decide_acceptance(flipped, parameters=rule)
print(json.dumps({"accept": first["accept"], "reason": first["reason"], "lower": first["lower"], "same": first == second}))
`;
  const result = spawnSync("python3", ["-c", script], {
    cwd: root,
    env: { ...process.env, PYTHONPATH: join(root, "python/src") },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as {
    accept: boolean;
    reason: string;
    lower: number;
    same: boolean;
  };
  assert.equal(parsed.same, true);
  assert.equal(parsed.accept, node.accept);
  assert.equal(parsed.reason, node.reason);
  assert.equal(parsed.lower, node.lower);
});

test("unknown paired item fields are rejected", () => {
  assert.throws(
    () =>
      decideAcceptance({
        items: [{ id: "a", incumbent: 0, candidate: 1, extra: 1 } as GateItem],
        parameters: rule,
      }),
    /Unknown paired item field extra/,
  );
  assert.throws(
    () =>
      decideAcceptance({
        items: [{ id: "a", incumbent: 0, candidate: 1, incumbent_repeat: 0 } as GateItem],
        parameters: rule,
      }),
    /Unknown paired item field incumbent_repeat/,
  );
});

test("paired decisions ignore input order and reject duplicate ids", () => {
  const items = pairs([...repeated(6, [0, 1]), ...repeated(4, [1, 0])]);
  const forward = decideAcceptance({ items, parameters: rule });
  const reversed = decideAcceptance({ items: [...items].reverse(), parameters: rule });
  const shuffled = decideAcceptance({
    items: [items[3]!, items[8]!, items[1]!, items[0]!, items[5]!, items[9]!, items[2]!, items[7]!, items[4]!, items[6]!],
    parameters: rule,
  });
  assert.deepEqual(reversed, forward);
  assert.deepEqual(shuffled, forward);
  assert.throws(() => decideAcceptance({ items: [items[0]!, items[0]!], parameters: rule }), /Duplicate/);
  const both = decideAcceptance({
    items,
    unpaired: { candidateSuccesses: 9, candidateTrials: 10, incumbentSuccesses: 1, incumbentTrials: 10 },
    parameters: rule,
  });
  assert.equal(both.method, "paired-bootstrap");
  assert.deepEqual(both, forward);
});

test("small samples, an empty sample, and minimize direction stay deterministic", () => {
  const one = decideAcceptance({ items: pairs([[0, 1]]), parameters: rule });
  assert.equal(one.itemCount, 1);
  const empty = decideAcceptance({ parameters: rule });
  assert.equal(empty.reason, "empty_sample");
  const ties = decideAcceptance({ items: pairs(repeated(5, [1, 1])), parameters: rule });
  assert.equal(ties.accept, false);
  const minimize = decideAcceptance({
    items: pairs(repeated(12, [1, 0])),
    direction: "minimize",
    parameters: rule,
  });
  assert.equal(minimize.accept, true);
  assert.throws(() => decideAcceptance({ items: pairs(repeated(4, [0, 1])), parameters: { ...rule, samples: 100_001 } }), /100/);
});

test("replay rejects a log whose rule is outside the documented bounds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gate-log-"));
  try {
    const log = acceptedSeed(11);
    log.complete = true;
    log.rounds[0]!.rule = { ...rule, confidence: 2, samples: 100 };
    writeDecisionLog(join(directory, "bad.json"), [log]);
    assert.throws(() => readDecisionLog(join(directory, "bad.json")), /bounds/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a tampered rule or an incomplete log does not replay as matched", () => {
  const log = acceptedSeed(9);
  log.rounds[0]!.rule = { ...rule, seed: rule.seed + 1 };
  assert.match(replaySeed(log, rule).mismatches.join(" "), /rule/);
  log.rounds[0]!.rule = { ...rule };
  log.complete = false;
  assert.match(replaySeed(log, rule).mismatches.join(" "), /incomplete/);
});

test("an insufficient validation is not served, and a missing audit is null rather than zero", async () => {
  const strict = { ...rule, minimumDecisive: 5 };
  const log = emptySeedLog(21, "baseline");
  appendRound(log, {
    candidateId: "one-shot",
    promptHash: "one",
    split: "validation",
    items: pairs(repeated(4, [0, 1])),
    rule: strict,
  });
  assert.equal(log.served.id, "baseline");
  assert.equal(log.rounds[0]?.decision.outcome, "insufficient");
  assert.equal(replaySeed(log, strict).matched, true);
  const directory = await mkdtemp(join(tmpdir(), "gate-explain-"));
  const path = join(directory, "decisions.json");
  try {
    writeDecisionLog(path, [log]);
    const explained = explainDecisionText(readFileSync(path, "utf8"));
    const candidate = explained.seeds[0]?.candidates[0];
    assert.equal(candidate?.validation?.outcome, "insufficient");
    assert.equal(candidate?.validation?.decisive, 4);
    assert.equal(candidate?.validation?.required, 5);
    assert.equal(candidate?.validation?.lower, null);
    assert.equal(candidate?.audit, null);
    const text = formatExplanation(explained);
    assert.match(text, /"one-shot" validation round 0 insufficient/);
    assert.match(text, /decisive 4 required 5/);
    assert.match(text, /"one-shot" audit null/);
    assert.equal(text.includes("audit round"), false);
    const fresh = decideAcceptance({ items: pairs(repeated(4, [0, 1])), parameters: rule });
    const legacyDecision = { ...fresh } as Record<string, unknown>;
    delete legacyDecision.outcome;
    delete legacyDecision.decisive;
    delete legacyDecision.required;
    delete legacyDecision.noiseFloor;
    delete legacyDecision.effectiveThreshold;
    delete legacyDecision.bindingThreshold;
    const legacy = {
      schemaVersion: 1,
      kind: "acceptance-decisions",
      seeds: [
        {
          seed: 4,
          baseline: { id: "baseline", promptHash: "base" },
          served: { id: "baseline", promptHash: "base" },
          rounds: [
            {
              round: 0,
              candidateId: "legacy",
              promptHash: "old",
              incumbentId: "baseline",
              incumbentPromptHash: "base",
              split: "validation",
              items: pairs(repeated(4, [0, 1])),
              rule,
              decision: legacyDecision,
            },
          ],
        },
      ],
    };
    const legacyPath = join(directory, "legacy.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(legacyPath, `${JSON.stringify(legacy, null, 2)}\n`);
    const read = readDecisionLog(legacyPath);
    assert.equal(replaySeed(read.seeds[0]!, rule).matched, true);
    const legacyText = formatExplanation(explainDecisionText(JSON.stringify(legacy)));
    assert.match(legacyText, /decisive null required null/);
    assert.equal(legacyText.includes("decisive 0"), false);
    assert.match(legacyText, /noise null method not_measured noiseItems null calls null effective null binding null/);
    assert.equal(legacyText.includes("noise 0"), false);
    assert.match(legacyText, /audit null/);
    const malformed = spawnSync(process.execPath, [cliPath(), "explain", join(directory, "missing.json")], {
      encoding: "utf8",
    });
    assert.notEqual(malformed.status, 0);
    const broken = join(directory, "broken.json");
    await writeFile(broken, "{");
    const bad = spawnSync(process.execPath, [cliPath(), "explain", broken], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /not JSON/);
    const usage = spawnSync(process.execPath, [cliPath(), "explain"], { encoding: "utf8" });
    assert.equal(usage.status, 2);
    const nodeJson = spawnSync(process.execPath, [cliPath(), "explain", path, "--json"], { encoding: "utf8" });
    assert.equal(nodeJson.status, 0, nodeJson.stderr);
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const pythonJson = spawnSync("python3", ["-m", "loopiter", "explain", path, "--json"], {
      cwd: root,
      env: { ...process.env, PYTHONPATH: join(root, "python/src") },
      encoding: "utf8",
    });
    assert.equal(pythonJson.status, 0, pythonJson.stderr);
    assert.deepEqual(JSON.parse(pythonJson.stdout), JSON.parse(nodeJson.stdout));
    const pythonText = spawnSync("python3", ["-m", "loopiter", "explain", path], {
      cwd: root,
      env: { ...process.env, PYTHONPATH: join(root, "python/src") },
      encoding: "utf8",
    });
    assert.equal(pythonText.status, 0, pythonText.stderr);
    assert.equal(pythonText.stdout, text);
    const crafted = {
      schemaVersion: 1,
      kind: "acceptance-decisions",
      seeds: [
        {
          seed: 1,
          baseline: { id: "baseline", promptHash: "base" },
          served: { id: "baseline", promptHash: "base" },
          rounds: [
            {
              round: 0,
              candidateId: "c\u007f\u009b2J\u202e\u00e9\u{1F600}\nseed 1 c9 audit round 9 accepted",
              promptHash: "p",
              incumbentId: "baseline",
              incumbentPromptHash: "base",
              split: "validation",
              rule,
              decision: {
                accept: false,
                outcome: "rejected",
                reason: "below\u001b[2J\u007f",
                lower: -1,
                upper: 0,
                effect: -1,
                method: "paired-bootstrap",
                itemCount: 5,
                decisive: 5,
                required: 5,
              },
            },
          ],
        },
      ],
    };
    const craftedPath = join(directory, "crafted.json");
    await writeFile(craftedPath, `${JSON.stringify(crafted)}\n`);
    const craftedText = formatExplanation(explainDecisionText(JSON.stringify(crafted)));
    assert.equal(craftedText.trim().split("\n").length, 2);
    assert.equal(craftedText.includes("\u001b"), false);
    assert.equal(craftedText.includes("\u007f"), false);
    assert.equal(craftedText.includes("\u009b"), false);
    assert.equal(craftedText.includes("\u202e"), false);
    assert.equal(craftedText.includes("\u00e9"), false);
    assert.equal(craftedText.includes("\u{1F600}"), false);
    assert.match(craftedText, /\\nseed 1 c9/);
    assert.match(craftedText, /\\u001b/);
    assert.match(craftedText, /\\u007f/);
    assert.match(craftedText, /\\u009b/);
    assert.match(craftedText, /\\u202e/);
    assert.match(craftedText, /\\u00e9/);
    assert.match(craftedText, /\\ud83d\\ude00/);
    const craftedPython = spawnSync("python3", ["-m", "loopiter", "explain", craftedPath], {
      cwd: root,
      env: { ...process.env, PYTHONPATH: join(root, "python/src") },
      encoding: "utf8",
    });
    assert.equal(craftedPython.status, 0, craftedPython.stderr);
    assert.equal(craftedPython.stdout, craftedText);
    const craftedJson = spawnSync(process.execPath, [cliPath(), "explain", craftedPath, "--json"], {
      encoding: "utf8",
    });
    assert.equal(craftedJson.status, 0, craftedJson.stderr);
    const craftedPythonJson = spawnSync("python3", ["-m", "loopiter", "explain", craftedPath, "--json"], {
      cwd: root,
      env: { ...process.env, PYTHONPATH: join(root, "python/src") },
      encoding: "utf8",
    });
    assert.equal(craftedPythonJson.status, 0, craftedPythonJson.stderr);
    assert.equal(craftedPythonJson.stdout, craftedJson.stdout);
    assert.equal([...craftedJson.stdout].every((character) => character.charCodeAt(0) <= 127), true);
    const craftedParsed = JSON.parse(craftedJson.stdout) as {
      seeds: { candidates: { candidateId: string; validation: { reason: string } | null }[] }[];
    };
    const originalId = "c\u007f\u009b2J\u202e\u00e9\u{1F600}\nseed 1 c9 audit round 9 accepted";
    assert.equal(craftedParsed.seeds[0]?.candidates[0]?.candidateId, originalId);
    assert.equal(craftedParsed.seeds[0]?.candidates[0]?.validation?.reason, "below\u001b[2J\u007f");
    assert.equal(
      JSON.parse(craftedPythonJson.stdout).seeds[0].candidates[0].candidateId,
      originalId,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a noise floor is zero for a deterministic scorer and rejects a gain inside the noise", () => {
  const spec = JSON.parse(
    readFileSync(fileURLToPath(new URL("../../test/fixtures/noise-floor.json", import.meta.url)), "utf8"),
  ) as NoiseSpec;
  const parameters = {
    minimumEffect: 0,
    confidence: spec.confidence,
    samples: spec.samples,
    seed: spec.seed,
    minimumItems: 0,
  };
  const deterministic = expandNoise(spec.deterministic);
  const noisy = expandNoise(spec.noisy);
  const steady = decideAcceptance({ items: deterministic, parameters });
  const plain = decideAcceptance({
    items: deterministic.map(({ incumbentRepeat: _repeat, ...item }) => item),
    parameters,
  });
  assert.equal(steady.noiseFloor.method, "paired-bootstrap");
  assert.equal(steady.noiseFloor.value, 0);
  assert.equal(steady.noiseFloor.items, deterministic.length);
  assert.equal(steady.noiseFloor.calls, deterministic.length);
  assert.equal(steady.effectiveThreshold, 0);
  assert.equal(steady.bindingThreshold, "tie");
  assert.equal(steady.accept, plain.accept);
  assert.equal(steady.reason, plain.reason);
  assert.equal(steady.lower, plain.lower);
  assert.equal(plain.noiseFloor.method, "not_measured");
  assert.equal(plain.noiseFloor.value, null);
  assert.equal(plain.effectiveThreshold, null);
  assert.equal(plain.bindingThreshold, null);
  const raised = { ...parameters, minimumEffect: 0.2 };
  const above = decideAcceptance({ items: deterministic, parameters: raised });
  const abovePlain = decideAcceptance({
    items: deterministic.map(({ incumbentRepeat: _repeat, ...item }) => item),
    parameters: raised,
  });
  assert.equal(above.noiseFloor.value, 0);
  assert.equal(above.bindingThreshold, "minimum_effect");
  assert.equal(above.effectiveThreshold, 0.2);
  assert.equal(above.accept, abovePlain.accept);
  assert.equal(above.lower, abovePlain.lower);
  const jitter = decideAcceptance({ items: noisy, parameters });
  const jitterPlain = decideAcceptance({
    items: noisy.map(({ incumbentRepeat: _repeat, ...item }) => item),
    parameters,
  });
  assert.equal(jitterPlain.accept, true);
  assert.equal(jitterPlain.noiseFloor.value, null);
  assert.ok((jitter.noiseFloor.value ?? 0) > parameters.minimumEffect);
  assert.ok((jitter.noiseFloor.value ?? 0) > (jitter.lower ?? 0));
  assert.equal(jitter.accept, false);
  assert.equal(jitter.reason, "below_minimum_effect");
  assert.equal(jitter.bindingThreshold, "noise_floor");
  assert.equal(jitter.effectiveThreshold, jitter.noiseFloor.value);
  const log = emptySeedLog(3, "baseline");
  appendRound(log, {
    candidateId: "steady",
    promptHash: "steady",
    split: "validation",
    items: deterministic,
    rule: parameters,
  });
  appendRound(log, {
    candidateId: "jitter",
    promptHash: "jitter",
    split: "validation",
    items: noisy,
    rule: parameters,
  });
  assert.equal(replaySeed(log, parameters).matched, true);
  const explained = formatExplanation(explainDecisionText(JSON.stringify({
    schemaVersion: 1,
    kind: "acceptance-decisions",
    seeds: [log],
  })));
  assert.match(explained, /noise 0 method paired-bootstrap/);
  assert.match(explained, /binding tie/);
  assert.match(explained, /binding noise_floor/);
  assert.equal(explained.includes("noise 0 method not_measured"), false);
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const script = `
import json
from pathlib import Path
from loopiter.acceptance_gate import decide_acceptance
spec = json.loads(Path(${JSON.stringify(fileURLToPath(new URL("../../test/fixtures/noise-floor.json", import.meta.url)))}).read_text())
def expand(kind):
    rows = []
    block = spec[kind]
    for index in range(block["count"]):
        repeat = block["repeat"] if "repeat" in block else (block["evenRepeat"] if index % 2 == 0 else block["oddRepeat"])
        rows.append({"id": f"item-{index}", "incumbent": block["incumbent"], "candidate": block["candidate"], "incumbentRepeat": repeat})
    return rows
rule = {"minimum_effect": 0, "confidence": spec["confidence"], "samples": spec["samples"], "seed": spec["seed"], "minimum_items": 0}
def pack(decision):
    floor = decision["noise_floor"]
    return {"accept": decision["accept"], "reason": decision["reason"], "lower": decision["lower"], "effect": decision["effect"], "noise": floor["value"], "method": floor["method"], "items": floor["items"], "calls": floor["calls"], "effective": decision["effective_threshold"], "binding": decision["binding_threshold"]}
print(json.dumps({"deterministic": pack(decide_acceptance(expand("deterministic"), parameters=rule)), "noisy": pack(decide_acceptance(expand("noisy"), parameters=rule))}))
`;
  const result = spawnSync("python3", ["-c", script], {
    cwd: root,
    env: { ...process.env, PYTHONPATH: join(root, "python/src") },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const python = JSON.parse(result.stdout) as Record<string, ReturnType<typeof packDecision>>;
  assert.deepEqual(python.deterministic, packDecision(steady));
  assert.deepEqual(python.noisy, packDecision(jitter));
});

function packDecision(decision: ReturnType<typeof decideAcceptance>) {
  return {
    accept: decision.accept,
    reason: decision.reason,
    lower: decision.lower,
    effect: decision.effect,
    noise: decision.noiseFloor.value,
    method: decision.noiseFloor.method,
    items: decision.noiseFloor.items,
    calls: decision.noiseFloor.calls,
    effective: decision.effectiveThreshold,
    binding: decision.bindingThreshold,
  };
}

interface NoiseBlock {
  count: number;
  incumbent: number;
  candidate: number;
  repeat?: number;
  evenRepeat?: number;
  oddRepeat?: number;
}

interface NoiseSpec {
  samples: number;
  seed: number;
  confidence: number;
  deterministic: NoiseBlock;
  noisy: NoiseBlock;
}

function expandNoise(block: NoiseBlock): GateItem[] {
  return Array.from({ length: block.count }, (_, index) => ({
    id: `item-${index}`,
    incumbent: block.incumbent,
    candidate: block.candidate,
    incumbentRepeat:
      block.repeat !== undefined
        ? block.repeat
        : index % 2 === 0
          ? block.evenRepeat!
          : block.oddRepeat!,
  }));
}

function cliPath(): string {
  return fileURLToPath(new URL("../../dist/src/cli.js", import.meta.url));
}

function servedId(log: SeedDecisionLog): string {
  return replaySeed(log, rule).served.id;
}

function settleImported(log: SeedDecisionLog): string {
  return replaySeed(log, rule).served.id;
}

function acceptedSeed(seed: number): SeedDecisionLog {
  const log = emptySeedLog(seed, "baseline");
  const gain = pairs(repeated(24, [0, 1]));
  appendRound(log, { candidateId: "one-shot", promptHash: "one", split: "validation", items: gain, rule });
  appendRound(log, { candidateId: "one-shot", promptHash: "one", split: "audit", items: gain, rule });
  log.heldOut = {
    baseline: { successes: 40, trials: 100 },
    "one-shot": { successes: 70, trials: 100 },
  };
  return log;
}

function rejectedLaterSeed(seed: number): SeedDecisionLog {
  const log = acceptedSeed(seed);
  appendRound(log, {
    candidateId: "controller",
    promptHash: "later",
    split: "validation",
    items: pairs(repeated(24, [1, 0])),
    rule,
  });
  log.heldOut = {
    ...log.heldOut,
    controller: { successes: 90, trials: 100 },
  };
  return log;
}

function unchangedSeed(seed: number): SeedDecisionLog {
  const log = emptySeedLog(seed, "baseline");
  appendRound(log, {
    candidateId: "one-shot",
    promptHash: "one",
    split: "validation",
    items: pairs(repeated(24, [1, 1])),
    rule,
  });
  log.heldOut = {
    baseline: { successes: 55, trials: 100 },
    "one-shot": { successes: 10, trials: 100 },
  };
  return log;
}

function policy(objective: Partial<AutonomyPolicy["objective"]> = {}): AutonomyPolicy {
  return {
    objective: {
      metric: "accuracy",
      direction: "maximize",
      minimumImprovement: 0.05,
      range: [0, 1],
      alpha: 0.05,
      ...objective,
    },
    guardrails: [{ metric: "accuracy", comparator: "gte", value: 0 }],
    minimumValidationUnits: 1,
    minimumAuditUnits: 1,
  } as AutonomyPolicy;
}
