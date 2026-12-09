import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { rejectionProposalKey } from "../src/acceptance-gate.js";
import { improvePlaybook, type ImprovePlaybookOptions } from "../src/improvement-rounds.js";
import { emptyPlaybook, loadPlaybook, mergePlaybook, type Playbook } from "../src/playbook.js";

const SECRET = "playbook-secret-value";
const gate = {
  decisiveFloor: "headroom" as const,
  solvedScore: 1,
  minimumEffect: 0,
  minimumDecisive: 5,
  maxRegressions: 2,
  confidence: 0.9,
  samples: 200,
  seed: 17,
};

function items(score: number) {
  return Array.from({ length: 8 }, (_, index) => ({ id: `i${index}`, score }));
}

function add(text: string): string {
  return JSON.stringify({ operations: [{ type: "ADD", section: "general", text }] });
}

function playbookWith(texts: readonly string[], base: Playbook = emptyPlaybook()): Playbook {
  let current = base;
  for (const text of texts) current = mergePlaybook(current, [{ type: "ADD", section: "general", text }]).playbook;
  return current;
}

async function run(options: ImprovePlaybookOptions) {
  return improvePlaybook({ gate, roundTokens: 1, ...options });
}

test("default rounds is one proposal", async () => {
  let calls = 0;
  const summary = await run({
    playbook: emptyPlaybook(),
    onRound: async () => {
      calls += 1;
      return {
        curatorText: add("Keep answers short."),
        traces: "noted",
        scores: items(1),
        incumbentScores: items(0),
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(summary.stopReason, "rounds_complete");
  assert.deepEqual(summary.acceptedRounds, [1]);
  assert.equal(summary.playbook.bullets.length, 1);
  assert.equal(summary.playbook.bullets[0]?.helpful, 0);
  assert.equal(summary.playbook.bullets[0]?.harmful, 0);
  assert.equal(summary.tokens, 1);
  assert.equal(summary.rounds[0]?.verdict, "accepted");
});

test("an accepted round is the base for the next round", async () => {
  const seen: string[][] = [];
  const summary = await run({
    playbook: emptyPlaybook(),
    rounds: 2,
    roundTokens: 2,
    onRound: async (input) => {
      seen.push(input.playbook.bullets.map((bullet) => bullet.text));
      const first = input.round === 1;
      return {
        curatorText: add(first ? "Keep answers short." : "Cite the source."),
        traces: "noted",
        scores: items(first ? 0.5 : 1),
        incumbentScores: items(0),
      };
    },
  });
  assert.deepEqual(seen, [[], ["Keep answers short."]]);
  assert.deepEqual(summary.acceptedRounds, [1, 2]);
  assert.equal(summary.playbook.bullets.length, 2);
  assert.equal(summary.netEffect, 1);
  assert.equal(summary.tokens, 4);
});

test("a rejected round does not carry forward", async () => {
  const seen: string[][] = [];
  const summary = await run({
    playbook: emptyPlaybook(),
    rounds: 3,
    onRound: async (input) => {
      seen.push(input.playbook.bullets.map((bullet) => bullet.text));
      const step = input.round;
      return {
        curatorText: add(step === 2 ? "Drop the source." : "Keep answers short."),
        traces: "noted",
        scores: items(step === 1 ? 0.5 : 0.25),
        incumbentScores: items(0),
      };
    },
  });
  assert.deepEqual(seen[1], ["Keep answers short."]);
  assert.deepEqual(seen[2], ["Keep answers short."]);
  assert.equal(summary.playbook.bullets.length, 1);
  assert.equal(summary.playbook.bullets[0]?.text, "Keep answers short.");
  assert.deepEqual(summary.acceptedRounds, [1]);
});

test("the gate pairs a proposal with the current best", async () => {
  const summary = await run({
    playbook: emptyPlaybook(),
    rounds: 2,
    roundTokens: 2,
    onRound: async (input) => {
      const first = input.round === 1;
      return {
        curatorText: add(first ? "Keep answers short." : "Cite the source."),
        traces: "noted",
        scores: items(first ? 0.5 : 0.25),
        incumbentScores: items(0),
      };
    },
  });
  const second = summary.rounds[1]!;
  assert.equal(second.verdict, "rejected");
  assert.equal(second.reason, "below_minimum_effect");
  assert.equal(second.scores[0]?.incumbent, 0.5);
  assert.equal(second.scores[0]?.candidate, 0.25);
  assert.equal(second.effect, -0.25);
  assert.equal(summary.netEffect, 0.5);
  assert.equal(summary.best, rejectionProposalKey(playbookWith(["Keep answers short."])));
  assert.equal(summary.baseline, rejectionProposalKey(emptyPlaybook()));
  assert.equal(summary.rounds[0]?.proposal, summary.best);
  assert.equal(
    second.proposal,
    rejectionProposalKey(playbookWith(["Keep answers short.", "Cite the source."])),
  );
  assert.equal(summary.changed, true);
  assert.equal(summary.tokens, 4);
  assert.equal(summary.stopReason, "rounds_complete");
  const parity = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../../test/fixtures/improvement-rounds-parity.json", import.meta.url)),
      "utf8",
    ),
  ) as {
    stopReason: string;
    acceptedRounds: number[];
    verdicts: string[];
    reasons: string[];
    tokens: number;
    netEffect: number;
    changed: boolean;
    baseline: string;
    best: string;
    proposals: string[];
    second: { incumbent: number; candidate: number; effect: number };
  };
  assert.equal(summary.stopReason, parity.stopReason);
  assert.deepEqual(summary.acceptedRounds, parity.acceptedRounds);
  assert.deepEqual(summary.rounds.map((round) => round.verdict), parity.verdicts);
  assert.deepEqual(summary.rounds.map((round) => round.reason), parity.reasons);
  assert.equal(summary.tokens, parity.tokens);
  assert.equal(summary.netEffect, parity.netEffect);
  assert.equal(summary.changed, parity.changed);
  assert.equal(summary.baseline, parity.baseline);
  assert.equal(summary.best, parity.best);
  assert.deepEqual(summary.rounds.map((round) => round.proposal), parity.proposals);
  assert.equal(second.scores[0]?.incumbent, parity.second.incumbent);
  assert.equal(second.scores[0]?.candidate, parity.second.candidate);
  assert.equal(second.effect, parity.second.effect);
});

test("the token budget is checked before a round and is not exceeded", async () => {
  let calls = 0;
  const summary = await run({
    playbook: emptyPlaybook(),
    rounds: 5,
    tokenBudget: 25,
    roundTokens: 10,
    onRound: async () => {
      calls += 1;
      return {
        curatorText: add(`Lesson ${calls}`),
        traces: "noted",
        scores: items(calls === 1 ? 0.5 : 1),
        incumbentScores: items(0),
      };
    },
  });
  assert.equal(calls, 2);
  assert.equal(summary.tokens, 20);
  assert.equal(summary.stopReason, "token_budget");
  assert.ok(summary.tokens <= 25);

  let blocked = 0;
  const none = await run({
    playbook: emptyPlaybook(),
    rounds: 3,
    tokenBudget: 0,
    roundTokens: 1,
    onRound: async () => {
      blocked += 1;
      return { curatorText: add("Lesson"), traces: "noted", scores: items(1), incumbentScores: items(0) };
    },
  });
  assert.equal(blocked, 0);
  assert.equal(none.stopReason, "token_budget");
  assert.equal(none.tokens, 0);
  assert.equal(none.rounds.length, 0);
});

test("reported tokens above the reservation count toward the budget", async () => {
  let calls = 0;
  const summary = await run({
    playbook: emptyPlaybook(),
    rounds: 4,
    tokenBudget: 25,
    roundTokens: 10,
    onRound: async () => {
      calls += 1;
      return {
        curatorText: add(`Lesson ${calls}`),
        traces: "noted",
        scores: items(0.2),
        incumbentScores: items(0.5),
        tokens: 25,
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(summary.rounds.length, 1);
  assert.equal(summary.tokens, 25);
  assert.equal(summary.stopReason, "token_budget");
});

test("omitted secrets redact task credentials before the next round", async () => {
  const previous = process.env.AZURE_OPENAI_API_KEY;
  const harness = "harn ess/key";
  const password = "plain-task-password";
  const learned = "later-round-secret";
  const encoded = encodeURIComponent(harness);
  const encoded64 = Buffer.from(harness, "utf8").toString("base64");
  process.env.AZURE_OPENAI_API_KEY = harness;
  const seen: string[] = [];
  const empty = JSON.stringify({ operations: [] });
  try {
    const summary = await improvePlaybook({
      playbook: emptyPlaybook(),
      rounds: 3,
      taskCredentials: () => [password],
      onRound: async (input) => {
        seen.push(input.traces);
        if (input.round === 1) {
          return { curatorText: empty, traces: `note ${password} ${encoded} ${encoded64}`, tokens: 1 };
        }
        if (input.round === 2) {
          return { curatorText: empty, traces: `note ${learned}`, tokens: 1, credentials: [learned] };
        }
        return { curatorText: empty, traces: `echo ${learned}`, tokens: 1 };
      },
    });
    const hidden = [password, harness, encoded, encoded64];
    for (const value of hidden) {
      assert.equal(seen[1]?.includes(value), false);
      assert.equal(summary.rounds[0]?.traces.includes(value), false);
      assert.equal(JSON.stringify(summary.rounds[0]).includes(value), false);
    }
    assert.equal(seen[2]?.includes(learned), false);
    assert.equal(summary.rounds[1]?.traces.includes(learned), false);
    assert.equal(summary.rounds[2]?.traces.includes(learned), false);
    assert.equal(JSON.stringify(summary).includes(learned), false);
  } finally {
    if (previous === undefined) delete process.env.AZURE_OPENAI_API_KEY;
    else process.env.AZURE_OPENAI_API_KEY = previous;
  }
});

test("a long trace reaches the next round without quotes", async () => {
  const head = "H".repeat(200);
  const tail = "T".repeat(200);
  let seen = "";
  const summary = await run({
    playbook: emptyPlaybook(),
    rounds: 2,
    secrets: [SECRET],
    onRound: async (input) => {
      if (input.round === 2) seen = input.traces;
      const first = input.round === 1;
      return {
        curatorText: add(first ? "Keep answers short." : "Cite the source."),
        traces: first ? `${head} ${SECRET} ${tail}` : "noted",
        scores: items(first ? 0.5 : 1),
        incumbentScores: items(0),
      };
    },
  });
  assert.equal(seen.length > 240, true);
  assert.equal(seen.startsWith('"'), false);
  assert.equal(seen.includes(SECRET), false);
  assert.equal(seen.includes(head), true);
  assert.equal(seen.includes(tail), true);
  assert.match(seen, /\[redacted\]/);
  assert.equal(summary.rounds[0]?.traces, seen);
});

test("a no-op does not reset consecutive rejections", async () => {
  let calls = 0;
  const summary = await run({
    playbook: emptyPlaybook(),
    rounds: 5,
    maxConsecutiveRejections: 2,
    onRound: async () => {
      calls += 1;
      if (calls === 2) return { curatorText: JSON.stringify({ operations: [] }), traces: "noted" };
      return {
        curatorText: add(`Lesson ${calls}`),
        traces: "noted",
        scores: items(0.2),
        incumbentScores: items(0.5),
      };
    },
  });
  assert.equal(calls, 3);
  assert.equal(summary.stopReason, "consecutive_rejections");
  assert.deepEqual(
    summary.rounds.map((round) => round.verdict),
    ["rejected", "no_op", "rejected"],
  );
});

test("consecutive rejections stop the session", async () => {
  let calls = 0;
  const summary = await run({
    playbook: emptyPlaybook(),
    rounds: 5,
    maxConsecutiveRejections: 2,
    onRound: async () => {
      calls += 1;
      return {
        curatorText: add(`Lesson ${calls}`),
        traces: "noted",
        scores: items(0.2),
        incumbentScores: items(0.5),
      };
    },
  });
  assert.equal(calls, 2);
  assert.equal(summary.stopReason, "consecutive_rejections");
  assert.deepEqual(summary.acceptedRounds, []);
  assert.equal(summary.playbook.bullets.length, 0);
  assert.deepEqual(
    summary.rounds.map((round) => round.verdict),
    ["rejected", "rejected"],
  );
});

test("no headroom stops the session", async () => {
  let calls = 0;
  const summary = await run({
    playbook: emptyPlaybook(),
    rounds: 4,
    onRound: async () => {
      calls += 1;
      return {
        curatorText: add(`Lesson ${calls}`),
        traces: "noted",
        scores: items(1),
        incumbentScores: items(1),
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(summary.stopReason, "no_headroom");
  assert.equal(summary.rounds[0]?.headroom, 0);
  assert.equal(summary.playbook.bullets.length, 0);
});

test("a no-op and a repeated rejection do not replace the playbook", async () => {
  const untouched = await improvePlaybook({
    playbook: emptyPlaybook(),
    gate,
    onRound: async () => ({
      curatorText: JSON.stringify({ operations: [] }),
      traces: "noted",
      tokens: 3,
    }),
  });
  assert.equal(untouched.rounds[0]?.verdict, "no_op");
  assert.equal(untouched.rounds[0]?.reason, "no_op");
  assert.equal(untouched.changed, false);
  assert.equal(untouched.playbook.bullets.length, 0);

  const seeded = loadPlaybook(["one", "two"]);
  const removed = await run({
    playbook: seeded,
    onRound: async () => ({
      curatorText: JSON.stringify({
        operations: [
          { type: "REMOVE", id: "b-00001" },
          { type: "REMOVE", id: "b-00002" },
        ],
      }),
      traces: "noted",
    }),
  });
  assert.equal(removed.rounds[0]?.verdict, "no_op");
  assert.equal(removed.rounds[0]?.reason, "max_removal");
  assert.equal(removed.playbook.bullets.length, 2);

  let calls = 0;
  const repeat = await run({
    playbook: emptyPlaybook(),
    rounds: 2,
    rejectionSummary: true,
    secrets: [SECRET],
    onRound: async () => {
      calls += 1;
      return {
        curatorText: add(`Keep ${SECRET} out.`),
        traces: `saw ${SECRET} in the trace`,
        scores: items(0.2),
        incumbentScores: items(0.5),
      };
    },
  });
  assert.equal(calls, 2);
  assert.equal(repeat.rounds[0]?.reason, "below_minimum_effect");
  assert.equal(repeat.rounds[1]?.reason, "already_rejected");
  assert.equal(repeat.rounds[1]?.effect, null);
  assert.equal(repeat.rejections.entries.length, 1);
  assert.equal(repeat.rounds[0]?.proposal, repeat.rejections.entries[0]?.proposal);
  assert.equal(repeat.playbook.bullets.length, 0);
  for (const round of repeat.rounds) {
    assert.equal(round.traces.includes(SECRET), false);
    assert.equal(round.summary.includes(SECRET), false);
  }
  assert.match(repeat.rounds[0]?.summary ?? "", /\[redacted\]/i);
  assert.match(repeat.rounds[0]?.traces ?? "", /\[redacted\]/i);
  assert.equal(JSON.stringify(repeat.playbook).includes(SECRET), false);
});

test("the round record and summary have a stable shape", async () => {
  const summary = await run({
    playbook: emptyPlaybook(),
    rounds: 2,
    roundTokens: 2,
    onRound: async (input) => {
      const first = input.round === 1;
      return {
        curatorText: add(first ? "Keep answers short." : "Cite the source."),
        traces: "noted",
        scores: items(first ? 0.5 : 0.25),
        incumbentScores: items(0),
      };
    },
  });
  assert.deepEqual(Object.keys(summary).sort(), [
    "acceptedRounds",
    "baseline",
    "best",
    "changed",
    "netEffect",
    "playbook",
    "rejections",
    "rounds",
    "stopReason",
    "tokens",
  ]);
  assert.deepEqual(Object.keys(summary.rounds[0] ?? {}).sort(), [
    "decisive",
    "effect",
    "headroom",
    "lower",
    "proposal",
    "reason",
    "regressions",
    "required",
    "round",
    "scores",
    "summary",
    "tokens",
    "traces",
    "upper",
    "verdict",
  ]);
  assert.deepEqual(Object.keys(summary.rounds[1]?.scores[0] ?? {}).sort(), [
    "candidate",
    "id",
    "incumbent",
  ]);
  assert.equal(summary.rounds[0]?.proposal.length, 64);
  assert.deepEqual(
    summary.rounds.map((round) => round.verdict),
    ["accepted", "rejected"],
  );
  assert.deepEqual(
    summary.rounds.map((round) => round.reason),
    ["accepted", "below_minimum_effect"],
  );
});
