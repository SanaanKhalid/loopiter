import assert from "node:assert/strict";
import test from "node:test";
import { admitCandidates } from "../src/index.js";

const candidates = [{ id: "note" }];
const cases = { targets: [{ id: "t" }], controls: [{ id: "c" }] };
const baselineOutcomes = { t: [false, false], c: [true, true] };

test("admission shares reference replays, skips irrelevant cases and preserves input order", async () => {
  const calls: string[] = [];
  const evidence = await admitCandidates({
    candidates: [{ id: "z" }, { id: "a" }, { id: "b" }],
    cases: { targets: [...cases.targets, { id: "skip" }], controls: cases.controls },
    appliesTo: (candidate, item) => item.id !== "skip" && !(candidate.id === "b" && item.id === "c"),
    async replay(candidate, item, index) {
      calls.push(`${candidate?.id ?? "-"}:${item.id}:${index}`);
      return { passed: candidate?.id === "z" || item.id === "c" };
    },
  });
  assert.deepEqual(calls, [
    "-:t:0", "-:t:1", "z:t:0", "z:t:1", "-:c:0", "-:c:1", "z:c:0", "z:c:1",
    "a:t:0", "a:t:1", "a:c:0", "a:c:1", "b:t:0", "b:t:1",
  ]);
  assert.deepEqual(evidence.map((row) => [row.candidateId, row.reason, row.admitted]), [
    ["z", "admitted", true],
    ["a", "rejected_no_fix", false],
    ["b", "insufficient_controls", false],
  ]);
  assert.equal(evidence[2]!.referenceControlPassRate, null);
});

test("a fix equal to reference noise is noise_dominated, using supplied outcomes only", async () => {
  const calls: string[] = [];
  const results = await admitCandidates({
    candidates, cases,
    baselineOutcomes: { ...baselineOutcomes, t: [false, true] },
    replay(candidate, item, index) {
      assert.ok(candidate);
      calls.push(`${item.id}:${index}`);
      return true;
    },
  });
  assert.deepEqual(calls, ["t:0", "t:1", "c:0", "c:1"]);
  assert.deepEqual(results, [{
    candidateId: "note",
    targetFixes: 1, targetLosses: 0, targetAttempts: 2,
    controlBreaks: 0, controlAttempts: 2, netFixes: 1,
    referenceTargetPassRate: 0.5, referenceControlPassRate: 1, referenceFlipRate: 0.5,
    admitted: false, reason: "noise_dominated",
  }]);
});

test("control harm must exceed noise, and regressions take precedence over missing fixes", async () => {
  const results = await admitCandidates({
    candidates: [{ id: "one" }, { id: "two" }, { id: "none" }],
    cases: { targets: [{ id: "t" }, { id: "t2" }], controls: [{ id: "c" }, { id: "c2" }] },
    baselineOutcomes: { ...baselineOutcomes, t2: [false, false], c2: [true, false] },
    replay(candidate, item, i) {
      if (candidate!.id === "none") return false;
      return item.id !== "c" || (candidate!.id === "one" && i === 1);
    },
  });
  assert.deepEqual(results.map((r) => [r.controlBreaks, r.referenceFlipRate, r.reason]), [
    [1, 0.25, "admitted"],
    [2, 0.25, "rejected_regression"],
    [3, 0.25, "rejected_regression"],
  ]);
});

test("count all reference pairs for more than two repeats and subtract lost target passes", async () => {
  const results = await admitCandidates({
    candidates, cases, policy: { repeats: 3 },
    baselineOutcomes: new Map([["t", [false, true, false]]]),
    replay: (candidate, item, i) => item.id === "c" || (candidate !== null && i !== 1),
  });
  const row = results[0]!;
  assert.equal(row.referenceFlipRate, 1 / 3);
  assert.equal(row.targetLosses, 1);
  assert.equal(row.netFixes, 1);
  assert.equal(row.reason, "noise_dominated");
});

test("policy counts distinct controls and applies the explicit fix and break limits", async () => {
  const input = {
    candidates, cases, baselineOutcomes,
    replay: (_: unknown, item: { id: string }, i: number) => item.id === "t" || i === 1,
  };
  assert.equal((await admitCandidates({ ...input, cases: { targets: cases.targets, controls: [] } }))[0]!.reason, "insufficient_controls");
  assert.equal((await admitCandidates({ ...input, policy: { minControls: 2 } }))[0]!.reason, "insufficient_controls");
  assert.equal((await admitCandidates({ ...input, policy: { maxBreaks: 1 } }))[0]!.reason, "admitted");
  assert.equal((await admitCandidates({ ...input, policy: { maxBreaks: 1, minFixes: 3 } }))[0]!.reason, "rejected_no_fix");
});

test("invalid repeats, ambiguous cases and malformed outcomes fail clearly", async () => {
  const input = { candidates, cases, replay: () => assert.fail("unexpected replay") };
  for (const repeats of [0, 1, 2.5]) {
    await assert.rejects(admitCandidates({ ...input, policy: { repeats } }), /repeats.*at least 2/);
  }
  await assert.rejects(admitCandidates({ ...input, baselineOutcomes: { t: [true] } }), /2 booleans/);
  await assert.rejects(admitCandidates({ ...input, cases: { ...cases, controls: cases.targets } }), /unique/);
  await assert.rejects(admitCandidates({ ...input, replay: () => 1 as unknown as boolean }), /boolean/);
});
