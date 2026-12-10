import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FakeEnv } from "./env.js";
import { plainMessages, taskCredentialValue } from "./messages.js";
import {
  FakeChatModel,
  HARNESS_SECRET_OPT_OUT_WARNING,
  resetHarnessSecretOptOutWarning,
  resolveHarnessSecrets,
} from "./model.js";
import { runPlaybookGate } from "./playbook.js";
import { redactStoredText, runEpisode, secretSpellings, type EpisodeResult } from "./react.js";
import { appendEpisode, readEpisodes } from "./report.js";
import {
  assembleReflectorPrompt,
  codePoints,
  fitText,
  OMITTED,
  reflectorPromptSize,
  sanitizeCheck,
  STORED_TRACE_FIELD_CHARS,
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

test("stored train traces and checks redact harness secrets and cap labels", async () => {
  const secret = "sk-test-secret-value";
  const env = new FakeEnv(splits);
  const exec = env.exec.bind(env);
  env.exec = async (sessionId, code) => {
    const result = await exec(sessionId, code);
    return { ...result, output: `${result.output} ${secret}` };
  };
  const close = env.close.bind(env);
  env.close = async (sessionId) => {
    const score = await close(sessionId);
    return {
      ...score,
      checks: [
        {
          requirement: `requirement ${secret}`,
          passed: false,
          message: `failed because ${secret}`,
          label: `label-${secret}${"x".repeat(STORED_TRACE_FIELD_CHARS)}`,
        },
      ],
    };
  };
  const episode = await runEpisode({
    env,
    model: new FakeChatModel(() => `\`\`\`python\nprint("${secret}")\n\`\`\``),
    taskId: "train_000",
    arm: "baseline",
    split: "train",
    maxSteps: 1,
    messagesFor: () => [{ role: "user", content: "Task" }],
    secrets: [secret],
  });
  const stored = JSON.stringify({ trace: episode.trace, checks: episode.checks });
  assert.equal(stored.includes(secret), false);
  assert.match(stored, /\[redacted\]/);
  const label = episode.checks?.[0]?.label ?? "";
  assert.ok(label.length > 0);
  assert.ok(codePoints(label) <= STORED_TRACE_FIELD_CHARS);
  assert.equal(label.includes(secret), false);
  const prompt = assembleReflectorPrompt([
    {
      taskId: episode.taskId,
      success: episode.success,
      steps: episode.steps,
      ...(episode.trace ? { trace: episode.trace } : {}),
      ...(episode.checks ? { checks: episode.checks } : {}),
    },
  ]);
  assert.equal(`${prompt.system}\n${prompt.user}`.includes(secret), false);
});

test("a task credential in the trace is redacted in the episode and the reflector prompt", async () => {
  const credential = "synthetic-app-password-9f3a";
  const lettersOnly = "welcomepass";
  const token = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJzcG90aWZ5In0", "signaturevalue"].join(".");
  const ordinary = "checklist";
  const env = new FakeEnv(splits, () => ({
    instruction: "Complete the task.",
    successOnComplete: false,
    credentials: [credential, lettersOnly],
  }));
  const exec = env.exec.bind(env);
  const liveOutputs: string[] = [];
  env.exec = async (sessionId, code) => {
    const result = await exec(sessionId, code);
    const output = `${result.output}\n${credential}\n${lettersOnly}\n${ordinary}\n${token}`;
    liveOutputs.push(output);
    return { ...result, output };
  };
  const close = env.close.bind(env);
  env.close = async (sessionId) => {
    const score = await close(sessionId);
    return {
      ...score,
      checks: [{ requirement: "password was used", passed: false, message: credential, label: "check" }],
    };
  };
  const seen: string[] = [];
  let agentSawCredential = false;
  const model = new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the reflector")) {
      seen.push(blob);
      return "Read the requirement checks before the next attempt.";
    }
    if (blob.includes("You are the curator")) return "[]";
    if (blob.includes(credential) || blob.includes(token)) agentSawCredential = true;
    return `\`\`\`python\nprint("${credential}")\n\`\`\``;
  });
  const opened = await env.open("train_000");
  const taskPrompt = plainMessages("system", opened).map((message) => message.content).join("\n");
  assert.equal(taskPrompt.includes(credential), false);
  assert.equal(taskPrompt.includes(token), false);
  const gate = await runPlaybookGate({
    env,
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
  assert.equal(agentSawCredential, false);
  assert.ok(liveOutputs.some((output) => output.includes(credential)));
  const train = gate.episodes.filter((episode) => episode.split === "train");
  assert.ok(train.length > 0);
  const stored = JSON.stringify(train);
  assert.equal(stored.includes(credential), false);
  assert.equal(stored.includes(lettersOnly), false);
  assert.equal(stored.includes(token), false);
  assert.match(stored, /\[redacted\]/);
  assert.match(stored, /checklist/);
  assert.equal(seen.length, 1);
  const prompt = seen[0] ?? "";
  assert.equal(prompt.includes(credential), false);
  assert.equal(prompt.includes(lettersOnly), false);
  assert.equal(prompt.includes(token), false);
  assert.match(prompt, /\[redacted\]/);
  assert.match(prompt, /checklist/);
});

test("declared credentials use a minimum length and encoded spellings are redacted", () => {
  assert.equal(taskCredentialValue("welcome"), "welcome");
  assert.equal(taskCredentialValue("pass"), "pass");
  assert.equal(taskCredentialValue("ada"), null);
  const secret = 'p"ss\\word';
  const encoded = encodeURIComponent(secret);
  const escaped = JSON.stringify(secret).slice(1, -1);
  const text = redactStoredText(`raw ${secret} url ${encoded} json ${escaped} keep`, [secret]);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes(encoded), false);
  assert.equal(text.includes(escaped), false);
  assert.match(text, /\[redacted\]/);
  assert.match(text, /keep/);
  assert.equal(redactStoredText("ada", ["ada"]), "ada");
  assert.equal(redactStoredText("ADA", ["ada"]), "ADA");
});

test("declared credential length matches code points and the shared trim", () => {
  assert.equal(taskCredentialValue("😀😀"), null);
  assert.equal(taskCredentialValue("\ufeffabcd"), "abcd");
  assert.equal(taskCredentialValue("\x85abcd\x85"), "abcd");
  const dotted = "\u0130nside";
  assert.equal(redactStoredText(`see ${dotted} now`, ["inside"]).includes(dotted), false);
  assert.match(redactStoredText(`see ${dotted} now`, ["inside"]), /\[redacted\]/);
  const dotless = "l\u0131mit";
  assert.equal(redactStoredText(`see ${dotless} now`, ["limit"]).includes(dotless), false);
  assert.match(redactStoredText(`see ${dotless} now`, ["limit"]), /\[redacted\]/);
});

test("shaped tokens glued to a word are redacted without a declared secret", () => {
  const jwt = ["eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJ1c2VyIn0.", "signaturevalue"].join("");
  const aws = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
  const sk = ["sk-", "bare", "secretvalue99"].join("");
  const longKey = ["sk-", "abcd", "efghijklmnop"].join("");
  const projKey = ["sk-", "pro", "j-", "abcd", "efghijklmnop"].join("");
  const text = redactStoredText(`key${jwt} key${aws} ${sk}`, []);
  assert.equal(text.includes(jwt), false);
  assert.equal(text.includes(aws), false);
  assert.equal(text.includes(sk), false);
  const ordinary = [
    "risk-assessment",
    "task-runner",
    "desk-lamp",
    "risk-assessmentsummary",
    "task-scheduler-config",
    "risk-based-approach-for-review",
    "flask-restful-extension",
  ].join(" ");
  assert.equal(redactStoredText(ordinary, []), ordinary);
  assert.equal(redactStoredText(`key${longKey}`, []).includes(longKey), true);
  const shortKey = ["sk-", "abcd", "wxyz"].join("");
  assert.equal(redactStoredText(`key${shortKey}`, []).includes(shortKey), true);
  const awsThenDigit = ["AKIA", "ABCDEFGHIJKLMNOP", "9"].join("");
  assert.equal(redactStoredText(awsThenDigit, []).includes(aws), false);
  for (const key of [longKey, projKey, shortKey]) {
    for (const escape of ["\\n", "\\t"]) {
      assert.equal(redactStoredText(`note${escape}${key}`, []).includes(key), false);
    }
  }
  const unicodeEscape = "x\\u000a";
  for (const key of [longKey, projKey]) {
    assert.equal(redactStoredText(`${unicodeEscape}${key} tail`, []).includes(key), false);
  }
  assert.equal(redactStoredText(`${unicodeEscape}risk-assessmentsummary`, []).includes("risk-assessmentsummary"), true);
});

test("every single-newline split of an 84-character secret is redacted", () => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let secret = "";
  while ([...secret].length < 84) secret += alphabet;
  secret = [...secret].slice(0, 84).join("");
  assert.equal(secretSpellings(secret).some((value) => value.includes("\n")), false);
  for (let index = 1; index < [...secret].length; index += 1) {
    const head = [...secret].slice(0, index).join("");
    const tail = [...secret].slice(index).join("");
    assert.equal(redactStoredText(`${head}\n${tail}`, [secret]), "[redacted]");
    assert.equal(redactStoredText(`${head}\r\n${tail}`, [secret]), "[redacted]");
  }
  const doubled = `${secret.slice(0, 4)}\n\n${secret.slice(4)}`;
  assert.notEqual(redactStoredText(doubled, [secret]), "[redacted]");
  assert.equal(redactStoredText(`${secret.slice(0, 4)}\r${secret.slice(4)}`, [secret]), "[redacted]");
  assert.equal(redactStoredText(`${secret.slice(0, 4)}\t${secret.slice(4)}`, [secret]), "[redacted]");
  assert.notEqual(redactStoredText(`${secret.slice(0, 4)}\t\t${secret.slice(4)}`, [secret]), "[redacted]");
});

test("a doubly escaped password is removed from a stored trace and an episode row", async () => {
  const secret = 'p"ss\\word';
  const once = JSON.stringify(secret).slice(1, -1);
  const twice = JSON.stringify(once).slice(1, -1);
  assert.notEqual(twice, once);
  assert.equal(redactStoredText(`trace ${twice}`, [secret]).includes(twice), false);
  const env = new FakeEnv(splits, () => ({
    instruction: "Complete the task.",
    successOnComplete: true,
    credentials: [secret],
  }));
  const exec = env.exec.bind(env);
  env.exec = async (sessionId, code) => {
    const result = await exec(sessionId, code);
    return { ...result, output: `${result.output}\n${twice}` };
  };
  const episode = await runEpisode({
    env,
    model: new FakeChatModel(() => "```python\nprint(1)\n```"),
    taskId: "train_000",
    arm: "baseline",
    split: "train",
    maxSteps: 1,
    messagesFor: () => [{ role: "user", content: "Task" }],
    secrets: [],
  });
  assert.equal(JSON.stringify(episode).includes(twice), false);
  assert.equal(JSON.stringify(episode.trace).includes(secret), false);
});

test("a dead worker at close still redacts a password learned mid-episode", async () => {
  const changed = "changed-app-password-91";
  const env = new FakeEnv(splits, () => ({
    instruction: "Complete the task.",
    successOnComplete: false,
  }));
  const exec = env.exec.bind(env);
  env.exec = async (sessionId, code) => {
    const result = await exec(sessionId, code);
    return { ...result, output: `${result.output}\n${changed}`, credentials: [changed] };
  };
  env.close = async () => {
    throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  };
  const episode = await runEpisode({
    env,
    model: new FakeChatModel(() => "```python\nprint(1)\n```"),
    taskId: "train_000",
    arm: "baseline",
    split: "train",
    maxSteps: 1,
    messagesFor: () => [{ role: "user", content: "Task" }],
  });
  assert.equal(JSON.stringify(episode).includes(changed), false);
  assert.match(JSON.stringify(episode), /\[redacted\]/);
});

test("an empty secret list warns once per process", () => {
  resetHarnessSecretOptOutWarning();
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    resolveHarnessSecrets([]);
    resolveHarnessSecrets([]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /disables harness-secret redaction/);
  } finally {
    console.warn = original;
    resetHarnessSecretOptOutWarning();
  }
});

test("a worker death still redacts credentials carried on the close error", async () => {
  const late = "late-close-credential-91";
  const env = new FakeEnv(splits, () => ({
    instruction: "Complete the task.",
    successOnComplete: false,
  }));
  env.failAllCloses = true;
  env.credentialsAtClose = () => [late];
  const exec = env.exec.bind(env);
  env.exec = async (sessionId, code) => {
    const result = await exec(sessionId, code);
    return { ...result, output: `${result.output}\n${late}` };
  };
  const original = env.close.bind(env);
  env.close = async (sessionId) => {
    try {
      return await original(sessionId);
    } catch (error) {
      if (error instanceof Error) error.message = "Worker closed its result pipe.";
      throw error;
    }
  };
  const episode = await runEpisode({
    env,
    model: new FakeChatModel(() => "```python\nprint(1)\n```"),
    taskId: "train_000",
    arm: "baseline",
    split: "train",
    maxSteps: 1,
    messagesFor: () => [{ role: "user", content: "Task" }],
  });
  const stored = JSON.stringify(episode);
  assert.equal(stored.includes(late), false);
  assert.match(stored, /\[redacted\]/);
  assert.equal(episode.stopReason, "error");
});

test("a thrown close still redacts credentials read for that close", async () => {
  const late = ["late", "close", "credential"].join("-");
  const env = new FakeEnv(splits, () => ({
    instruction: "Complete the task.",
    successOnComplete: false,
  }));
  env.failAllCloses = true;
  env.credentialsAtClose = () => [late];
  const exec = env.exec.bind(env);
  env.exec = async (sessionId, code) => {
    const result = await exec(sessionId, code);
    return { ...result, output: `${result.output}\n${late}` };
  };
  const episode = await runEpisode({
    env,
    model: new FakeChatModel(() => "```python\nprint(1)\n```"),
    taskId: "train_000",
    arm: "baseline",
    split: "train",
    maxSteps: 1,
    messagesFor: () => [{ role: "user", content: "Task" }],
  });
  const stored = JSON.stringify(episode);
  assert.equal(stored.includes(late), false);
  assert.match(stored, /\[redacted\]/);
  assert.equal(episode.stopReason, "error");
});

test("each stored spelling of a declared credential is redacted", () => {
  const secret = ["Qw", " ", "x/y", "+z"].join("");
  const encoded = encodeURIComponent(secret);
  const lower = encoded.replace(/%[0-9A-F]{2}/g, (token) => token.toLowerCase());
  const form = encoded.replaceAll("%20", "+");
  const formLower = lower.replaceAll("%20", "+");
  const standard = Buffer.from(secret, "utf8").toString("base64");
  const standardBare = standard.replace(/=+$/u, "");
  const url = standard.replaceAll("+", "-").replaceAll("/", "_");
  const urlBare = url.replace(/=+$/u, "");
  const split = `${secret.slice(0, 4)}\n${secret.slice(4)}`;
  const changed = secret.toUpperCase();
  assert.notEqual(encoded, lower);
  assert.notEqual(form, encoded);
  assert.notEqual(changed, secret);
  const pieces = [secret, encoded, lower, form, formLower, standard, standardBare, url, urlBare, split, changed];
  const redacted = redactStoredText(["keep", ...pieces, "tail"].join("\n"), [secret]);
  for (const value of pieces) assert.equal(redacted.includes(value), false, value);
  assert.match(redacted, /keep/);
  assert.match(redacted, /tail/);
});

test("an ordinary declared word is redacted everywhere in a stored trace", () => {
  const word = "note";
  const text = redactStoredText("leave a note and then Note the result", [word]);
  assert.equal(text.includes("note"), false);
  assert.equal(text.includes("Note"), false);
  assert.match(text, /leave a \[redacted\] and then \[redacted\] the result/);
});

test("credentials present at close are redacted before the episode is stored", async () => {
  const early = ["early", "task", "credential"].join("-");
  const late = ["late", "task", "credential"].join("-");
  const env = new FakeEnv(splits, () => ({
    instruction: "Complete the task.",
    successOnComplete: false,
    credentials: [early],
  }));
  env.credentialsAtClose = () => [early, late];
  const exec = env.exec.bind(env);
  env.exec = async (sessionId, code) => {
    const result = await exec(sessionId, code);
    return { ...result, output: `${result.output}\n${early}\n${late}` };
  };
  const close = env.close.bind(env);
  env.close = async (sessionId) => {
    const score = await close(sessionId);
    return {
      ...score,
      closeWarning: `closed ${late}`,
      checks: [{ requirement: `used ${late}`, passed: false, message: late, label: "check" }],
    };
  };
  const episode = await runEpisode({
    env,
    model: new FakeChatModel(() => "```python\nprint(1)\n```"),
    taskId: "train_000",
    arm: "baseline",
    split: "train",
    maxSteps: 1,
    messagesFor: () => [{ role: "user", content: "Task" }],
  });
  const stored = JSON.stringify(episode);
  assert.equal(stored.includes(early), false);
  assert.equal(stored.includes(late), false);
  assert.match(stored, /\[redacted\]/);
  assert.equal("credentials" in episode, false);
});

test("runEpisode and runPlaybookGate redact a harness secret when secrets is omitted", async () => {
  const secret = "sk-direct-configured-secret";
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = secret;
  try {
    const env = new FakeEnv(splits);
    const exec = env.exec.bind(env);
    env.exec = async (sessionId, code) => {
      const result = await exec(sessionId, code);
      return { ...result, output: `${result.output}\n${secret}` };
    };
    const close = env.close.bind(env);
    env.close = async (sessionId) => {
      const score = await close(sessionId);
      return { ...score, closeWarning: `closed ${secret}` };
    };
    const episode = await runEpisode({
      env,
      model: new FakeChatModel(() => `\`\`\`python\nprint("${secret}")\n\`\`\``),
      taskId: "train_000",
      arm: "baseline",
      split: "train",
      maxSteps: 1,
      messagesFor: () => [{ role: "user", content: "Task" }],
    });
    const stored = JSON.stringify({
      trace: episode.trace,
      checks: episode.checks,
      closeWarning: episode.closeWarning,
    });
    assert.equal(stored.includes(secret), false);
    assert.match(stored, /\[redacted\]/);
    assert.match(episode.closeWarning ?? "", /\[redacted\]/);

    const seen: string[] = [];
    const gateEnv = new FakeEnv(splits);
    const gateExec = gateEnv.exec.bind(gateEnv);
    gateEnv.exec = async (sessionId, code) => {
      const result = await gateExec(sessionId, code);
      return { ...result, output: `${result.output}\n${secret}` };
    };
    const gate = await runPlaybookGate({
      env: gateEnv,
      model: new FakeChatModel((messages) => {
        const blob = messages.map((message) => message.content).join("\n");
        if (blob.includes("You are the reflector")) {
          seen.push(blob);
          return "Paginate list calls.";
        }
        if (blob.includes("You are the curator")) return "[]";
        return `\`\`\`python\nprint("${secret}")\n\`\`\``;
      }),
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
    const train = JSON.stringify(gate.episodes.filter((row) => row.split === "train"));
    assert.equal(train.includes(secret), false);
    assert.match(train, /\[redacted\]/);
    assert.equal(seen.length, 1);
    assert.equal((seen[0] ?? "").includes(secret), false);
    assert.match(seen[0] ?? "", /\[redacted\]/);
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
});

test("an explicit empty secret list warns and skips harness secrets", async () => {
  const secret = ["opt", "out", "harness", "value"].join("-");
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = secret;
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const quiet = await runEpisode({
      env: new FakeEnv(splits),
      model: new FakeChatModel(() => "```python\nprint(1)\n```"),
      taskId: "train_000",
      arm: "baseline",
      split: "train",
      maxSteps: 1,
      messagesFor: () => [{ role: "user", content: "Task" }],
    });
    assert.equal(warnings.length, 0);
    assert.equal(JSON.stringify(quiet).includes(secret), false);

    warnings.length = 0;
    const env = new FakeEnv(splits);
    const exec = env.exec.bind(env);
    env.exec = async (sessionId, code) => {
      const result = await exec(sessionId, code);
      return { ...result, output: `${result.output}\n${secret}` };
    };
    const episode = await runEpisode({
      env,
      model: new FakeChatModel(() => "```python\nprint(1)\n```"),
      taskId: "train_000",
      arm: "baseline",
      split: "train",
      maxSteps: 1,
      messagesFor: () => [{ role: "user", content: "Task" }],
      secrets: [],
    });
    assert.equal(JSON.stringify(episode.trace).includes(secret), true);
    assert.ok(warnings.some((line) => line.includes(HARNESS_SECRET_OPT_OUT_WARNING)));

    warnings.length = 0;
    resetHarnessSecretOptOutWarning();
    const seen: string[] = [];
    const gateEnv = new FakeEnv(splits);
    const gateExec = gateEnv.exec.bind(gateEnv);
    gateEnv.exec = async (sessionId, code) => {
      const result = await gateExec(sessionId, code);
      return { ...result, output: `${result.output}\n${secret}` };
    };
    await runPlaybookGate({
      env: gateEnv,
      model: new FakeChatModel((messages) => {
        const blob = messages.map((message) => message.content).join("\n");
        if (blob.includes("You are the reflector")) {
          seen.push(blob);
          return "Paginate list calls.";
        }
        if (blob.includes("You are the curator")) return "[]";
        return "```python\nprint(1)\n```";
      }),
      ids: {
        optimization: ["train_000", "train_001", "train_002", "train_003", "train_004"],
        validation: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004"],
        audit: ["dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
      },
      maxSteps: 1,
      concurrency: 1,
      baselineMessages: async () => [{ role: "user", content: "baseline" }],
      perCallTokens: 8_000,
      secrets: [],
    });
    assert.ok(warnings.some((line) => line.includes(HARNESS_SECRET_OPT_OUT_WARNING)));
    assert.equal((seen[0] ?? "").includes(secret), true);
  } finally {
    console.warn = original;
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
});

test("a reused train row is redacted with that task's credentials", async () => {
  const credential = "synthetic-app-password-9f3a";
  const seen: string[] = [];
  const model = new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the reflector")) {
      seen.push(blob);
      return "Paginate list calls.";
    }
    if (blob.includes("You are the curator")) return "[]";
    return "```python\nprint(1)\n```";
  });
  const optimization = ["train_000", "train_001", "train_002", "train_003", "train_004"];
  const env = new FakeEnv(splits, () => ({
    instruction: "Complete the task.",
    successOnComplete: false,
    credentials: [credential],
  }));
  const priors = optimization.map((taskId) => priorWithSecret(taskId, credential));
  await runPlaybookGate({
    env,
    model,
    ids: {
      optimization,
      validation: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004"],
      audit: ["dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
    },
    maxSteps: 1,
    concurrency: 1,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    perCallTokens: 8_000,
    priorEpisodes: priors,
  });
  assert.equal(seen.length, 1);
  const prompt = seen[0] ?? "";
  assert.equal(prompt.includes(credential), false);
  assert.match(prompt, /\[redacted\]/);
  assert.equal(JSON.stringify(priors).includes(credential), true);
  assert.equal(env.closeAttempts.includes("train_000"), false);
});

test("a reused train row is redacted before it reaches the reflector", async () => {
  const secret = "prior-secret-token";
  const seen: string[] = [];
  const model = new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the reflector")) {
      seen.push(blob);
      return "Paginate list calls.";
    }
    if (blob.includes("You are the curator")) return "[]";
    return "```python\nprint(1)\n```";
  });
  const optimization = ["train_000", "train_001", "train_002", "train_003", "train_004"];
  await runPlaybookGate({
    env: new FakeEnv(splits),
    model,
    ids: {
      optimization,
      validation: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004"],
      audit: ["dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
    },
    maxSteps: 1,
    concurrency: 1,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    perCallTokens: 8_000,
    secrets: [secret],
    priorEpisodes: optimization.map((taskId) => priorWithSecret(taskId, secret)),
  });
  assert.equal(seen.length, 1);
  const prompt = seen[0] ?? "";
  assert.equal(prompt.includes(secret), false);
  assert.match(prompt, /\[redacted\]/);
});

function priorWithSecret(taskId: string, secret: string): EpisodeResult {
  return {
    taskId,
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
    trace: [{ action: `print("${secret}")`, output: secret }],
    checks: [{ requirement: secret, passed: false, message: `saw ${secret}`, label: secret }],
  };
}

test("anchored packing keeps safe requirement headings and prioritized action evidence across 150 entries", () => {
  const raw = {
    requirement: "assert all selected tile_ids match private_data.hidden_tiles (ignore_order)",
    message: "with test('unseen'):\n```python\nassert_internal(98765)\n```\nAssertionError: Original values: left/right [123456789]",
    label: "test_hidden_tiles",
    passed: false,
  };
  const tasks = Array.from({ length: 150 }, (_, i) => ({
    taskId: `entry_${i}`, success: false, steps: 3,
    checks: Array.from({ length: 20 }, () => raw),
    trace: [
      { action: "start", output: "a".repeat(800) },
      { action: `call_tile_${i}()`, output: "HTTP 409 " + "b".repeat(800) },
      { action: "finish", output: "c".repeat(800) },
    ],
  }));
  const prompt = assembleReflectorPrompt(tasks, { sanitizeChecks: true });
  assert.match(prompt.user, /selected tile ids must match the requested set/);
  assert.match(prompt.user, /answer_mismatch/);
  assert.doesNotMatch(prompt.system, /private_data|ground.truth|expected output/);
  assert.doesNotMatch(prompt.user, /hidden|private_data|with test|```|98765|123456789|left\/right|AssertionError|Original values/);
  for (let i = 0; i < tasks.length; i++) assert.ok(prompt.user.includes(`call_tile_${i}()`));
  const stats = prompt.packing;
  assert.equal(stats.totalChars, reflectorPromptSize(prompt));
  assert.equal(stats.traceChars + stats.checkChars + stats.otherChars, reflectorPromptSize(prompt));
  assert.ok(stats.traceShare >= 0.5);
  assert.ok(stats.checkShare > 0);
  assert.ok(reflectorPromptSize(prompt) <= 96_000);
});

test("anchored summaries discard evaluator blocks and literal values in requirement fields", () => {
  for (const requirement of [
    "Tiles selected\nwith test(secret_name):\n    assert secret_name",
    "```python\nwith test(secret_name):\n    assert secret_name\n```\nTiles selected",
    "Tiles selected\nOriginal values: secret_name",
    "Tiles selected\nIn left but not right: [secret_name]",
    "Tiles selected\nAssertionError: expected value secret_name",
    "Tiles selected [123456789, 123456788] for $555.99",
  ]) {
    const check = sanitizeCheck({ requirement, passed: false, message: "RuntimeError: secret_name", label: "assert_secret" });
    assert.equal(check.requirement, "Task requirement");
    assert.equal(check.label, "execution_error");
    assert.doesNotMatch(JSON.stringify(check), /secret_name|assert_secret|555|12345678/);
    assert.equal(check.message, "");
  }
});

test("anchored requirement headings replace free prose with the generic fallback", () => {
  for (const requirement of [
    "Assert that the answer is Lisbon",
    "The total cost is seventeen euros",
    "album named Quiet Harbor contains the song Amber Road by Lena Marsh",
    "Tiles selected",
    "Quiet Harbor ids must match the requested set",
    "selected Lisbon ids must match the requested set",
  ]) {
    const check = sanitizeCheck({ requirement, passed: false, message: "" });
    assert.equal(check.requirement, "Task requirement", requirement);
  }
});

test("anchored requirement headings keep generic phrases and ID-set templates", () => {
  for (const [requirement, expected] of [
    ["assert all selected tile_ids match private_data.hidden_tiles (ignore_order)", "selected tile ids must match the requested set"],
    ["assert all removed album_ids match private_data.to_remove_library_album_ids (ignore_order)", "removed album ids must match the requested set"],
    ["answers match", "answers match"],
    ["no extra writes", "no extra writes"],
    ["task completed", "task completed"],
    ["Answer  Matches", "Answer  Matches"],
    ["task requirement", "task requirement"],
    ["selected song ids must match the requested set", "selected song ids must match the requested set"],
  ] as const) {
    const check = sanitizeCheck({ requirement, passed: true, message: "" });
    assert.equal(check.requirement, expected, requirement);
  }
});

test("non-anchored reflector prompts keep raw requirement headings", () => {
  const requirement = "Assert that the answer is Lisbon";
  const prompt = assembleReflectorPrompt([{
    taskId: "train_raw_requirement",
    success: false,
    steps: 1,
    checks: [{ requirement, passed: false, message: "" }],
  }]);
  assert.ok(prompt.user.includes(requirement));
});
