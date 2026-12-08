import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FakeEnv } from "./env.js";
import { FakeChatModel } from "./model.js";
import { runPlaybookGate } from "./playbook.js";
import { runEpisode, type EpisodeResult } from "./react.js";
import { appendEpisode, readEpisodes } from "./report.js";
import {
  assembleReflectorPrompt,
  codePoints,
  fitText,
  OMITTED,
  reflectorPromptSize,
  type ReflectorTask,
} from "./reflector.js";

const splits = {
  train: ["train_000", "train_001", "train_002", "train_003", "train_004"],
  dev: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004", "dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
  test_normal: ["normal_000"],
};

function failureTask(): ReflectorTask {
  return {
    taskId: "train_fail",
    success: false,
    steps: 3,
    trace: [
      { action: "HEAD_MARKER", output: "opened" },
      { action: `${"x".repeat(6_000)}MID_MARKER${"x".repeat(6_000)}`, output: "step-two" },
      { action: "close", output: "TAIL_MARKER" },
    ],
    checks: [
      {
        requirement: "answers match",
        passed: false,
        message: "ASSERT_LEFT_EQ_RIGHT",
        label: "no_op_fail",
      },
      { requirement: "no extra writes", passed: true, message: "", label: "no_op_pass" },
    ],
  };
}

function successTask(): ReflectorTask {
  return {
    taskId: "train_ok",
    success: true,
    steps: 1,
    trace: [
      {
        action: `${"y".repeat(6_000)}SUCCESS_MARKER${"y".repeat(6_000)}`,
        output: "done",
      },
    ],
    checks: [{ requirement: "SUCCESS_CHECK", passed: true, message: "" }],
  };
}

test("fitText keeps the head and tail inside the budget", () => {
  const text = `HEAD${"x".repeat(100)}TAIL`;
  const fitted = fitText(text, 40);
  assert.equal(codePoints(fitted), 40);
  assert.ok(fitted.startsWith("HEAD"));
  assert.ok(fitted.endsWith("TAIL"));
  assert.ok(fitted.includes(OMITTED));
  assert.equal(fitted.includes("x".repeat(100)), false);
});

test("the reflector prompt includes trace excerpts and failed checks", () => {
  const prompt = assembleReflectorPrompt([successTask(), failureTask()], { maxChars: 100_000 });
  assert.ok(reflectorPromptSize(prompt) <= 100_000);
  const user = prompt.user;
  assert.ok(user.indexOf("train_fail") < user.indexOf("train_ok"));
  assert.match(user, /HEAD_MARKER/);
  assert.match(user, /TAIL_MARKER/);
  assert.match(user, /MID_MARKER/);
  assert.match(user, /opened/);
  assert.match(user, /ASSERT_LEFT_EQ_RIGHT/);
  assert.match(user, /FAIL \(no_op_fail\): answers match/);
  assert.match(user, /PASS \(no_op_pass\): no extra writes/);
  assert.match(user, /SUCCESS_MARKER/);
  assert.match(user, /SUCCESS_CHECK/);
  assert.match(user, /success=0 steps=3/);
  assert.match(user, /success=1 steps=1/);
});

test("the reflector prompt cap keeps failure excerpts and drops the middle", () => {
  const prompt = assembleReflectorPrompt([successTask(), failureTask()], { maxChars: 1_600 });
  assert.ok(reflectorPromptSize(prompt) <= 1_600);
  const user = prompt.user;
  assert.match(user, /HEAD_MARKER/);
  assert.match(user, /TAIL_MARKER/);
  assert.match(user, /ASSERT_LEFT_EQ_RIGHT/);
  assert.match(user, /FAIL \(no_op_fail\): answers match/);
  assert.equal(user.includes("MID_MARKER"), false);
  assert.equal(user.includes("SUCCESS_MARKER"), false);
  assert.equal(user.includes("x".repeat(6_000)), false);
  assert.match(user, /\[\.\.\.omitted\.\.\.\]/);
  assert.match(user, /train_fail/);
  assert.match(user, /SUCCESS_CHECK/);
  const failAt = user.indexOf("Task train_fail");
  const okAt = user.indexOf("Task train_ok");
  assert.ok(failAt >= 0 && okAt > failAt);
  assert.ok(okAt - failAt > user.length - okAt);
});

test("a task without a recorded trace says so", () => {
  const prompt = assembleReflectorPrompt([{ taskId: "train_old", success: false, steps: 2 }], {
    maxChars: 4_000,
  });
  assert.match(prompt.user, /train_old/);
  assert.match(prompt.user, /success=0 steps=2/);
  assert.match(prompt.user, /Trace: not recorded/);
  assert.match(prompt.user, /Checks: not recorded/);
  assert.ok(reflectorPromptSize(prompt) <= 4_000);
});

test("an empty train set and a tiny cap stay inside the cap", () => {
  const empty = assembleReflectorPrompt([], { maxChars: 4_000 });
  assert.match(empty.user, /No train tasks/);
  assert.ok(reflectorPromptSize(empty) <= 4_000);
  const tiny = assembleReflectorPrompt([failureTask(), successTask()], { maxChars: 40 });
  assert.ok(reflectorPromptSize(tiny) <= 40);
  assert.throws(() => assembleReflectorPrompt([], { maxChars: 0 }), /Reflector prompt cap/);
});

test("a train episode keeps the code, output, and failed check", async () => {
  const env = new FakeEnv(splits);
  const model = new FakeChatModel(() => "```python\nprint(1)\n```");
  const train = await runEpisode({
    env,
    model,
    taskId: "train_000",
    arm: "baseline",
    split: "train",
    maxSteps: 1,
    messagesFor: () => [{ role: "user", content: "Task" }],
  });
  assert.deepEqual(train.trace, [{ action: "print(1)", output: "step 1" }]);
  assert.deepEqual(train.checks, [
    { requirement: "task completed", passed: false, message: "agent did not finish the task" },
  ]);
  const held = await runEpisode({
    env,
    model,
    taskId: "normal_000",
    arm: "baseline",
    split: "held-out",
    maxSteps: 1,
    messagesFor: () => [{ role: "user", content: "Task" }],
  });
  assert.equal(held.trace, undefined);
  assert.equal(held.checks, undefined);
});

test("stored train traces and checks round-trip through the episode log", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-reflector-"));
  const path = join(directory, "episodes.jsonl");
  const episode: EpisodeResult = {
    taskId: "train_000",
    scenarioId: "train",
    arm: "baseline",
    split: "train",
    success: false,
    incomplete: false,
    steps: 1,
    inputTokens: 1,
    outputTokens: 1,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    reused: false,
    stopReason: "step_cap",
    capReason: null,
    error: null,
    runId: "run",
    candidateHash: "hash",
    passCount: 0,
    failCount: 1,
    numTests: 1,
    difficulty: 1,
    trace: [{ action: "print(1)", output: "step 1" }],
    checks: [{ requirement: "answers match", passed: false, message: "left == right", label: "no_op_fail" }],
  };
  await appendEpisode(path, episode);
  const { trace, checks, ...withoutTrace } = episode;
  void trace;
  void checks;
  await appendEpisode(path, { ...withoutTrace, taskId: "train_bad" });
  const rows = await readEpisodes(path);
  assert.deepEqual(rows[0]?.trace, episode.trace);
  assert.deepEqual(rows[0]?.checks, episode.checks);
  assert.equal(rows[1]?.trace, undefined);
  assert.equal(rows[1]?.checks, undefined);
  const torn = `${JSON.stringify({ ...withoutTrace, taskId: "train_torn", trace: "nope", checks: [{ requirement: 1 }] })}\n`;
  await writeFile(path, torn);
  const dropped = await readEpisodes(path);
  assert.equal(dropped[0]?.trace, undefined);
  assert.equal(dropped[0]?.checks, undefined);
});

test("the playbook reflector is shown the train trace and the failed check", async () => {
  const seen: string[] = [];
  const model = new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the reflector")) {
      seen.push(blob);
      return "Call complete_task when the task is done.";
    }
    if (blob.includes("You are the curator")) return "[]";
    return "```python\nprint(1)\n```";
  });
  await runPlaybookGate({
    env: new FakeEnv(splits),
    model,
    ids: {
      optimization: ["train_000", "train_001", "train_002", "train_003", "train_004"],
      validation: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004"],
      audit: ["dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
    },
    maxSteps: 1,
    concurrency: 1,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    perCallTokens: 8_000,
  });
  assert.equal(seen.length, 1);
  const prompt = seen[0] ?? "";
  assert.match(prompt, /print\(1\)/);
  assert.match(prompt, /step 1/);
  assert.match(prompt, /task completed/);
  assert.match(prompt, /agent did not finish the task/);
  assert.match(prompt, /FAIL: task completed/);
});
