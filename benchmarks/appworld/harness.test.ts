import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateChange } from "../../src/improvement-evidence.js";
import { LiveLedger, liveCostMicroUsd } from "../kb-qa/live.js";
import { PROMPT_CAP } from "../public/constants.js";
import { repoRoot } from "../public/paths.js";
import {
  AUDIT_COUNT,
  CHALLENGE_TASKS_PER_SCENARIO,
  DEFAULT_CHALLENGE_SCENARIOS,
  DROPPED_ATTEMPT_OUTPUT_TOKENS,
  FORBIDDEN_SPLIT,
  HELD_OUT_COUNT,
  OPTIMIZATION_COUNT,
  PLAYBOOK_BULLETS_MAX,
  TEST_NORMAL_COUNT,
  TRAIN_COUNT,
  VALIDATION_COUNT,
  assertAllowedSplit,
  experimentName,
  sanitizeExperimentName,
  type AllowedSplit,
} from "./constants.js";
import { bridgeChildEnv, FakeEnv, PythonEnv } from "./env.js";
import { estimatePlan, renderEstimate } from "./estimate.js";
import { extractPython } from "./messages.js";
import type { ChatMessage } from "./messages.js";
import {
  AzureChatModel,
  BudgetedModel,
  CapStop,
  FakeChatModel,
  HARNESS_SECRET_OPT_OUT_WARNING,
  azureResponsesUrl,
  resetHarnessSecretOptOutWarning,
  droppedAttemptUse,
  pricesFromEnv,
  playbookPricesFromEnv,
  secretValues,
  usdToMicro,
  worstCaseUse,
  type ChatModel,
} from "./model.js";
import { CURATOR_SYSTEM_PROMPT, curatorUserPrompt, emptyPlaybook } from "../../src/playbook.js";
import { bulletsFromRules, decodeBullets, encodeBullets, parseBullets, playbookPolicy, runPlaybookGate } from "./playbook.js";
import { runEpisode, type EpisodeResult } from "./react.js";
import { armReport, closeWarningSummary, PLAYBOOK_DECISION_FILE, readEpisodes, writePlaybookEvidence } from "./report.js";
import { fingerprintOf, sha256Text } from "./resume.js";
import {
  assertRoundRequest,
  assertPlaybookModelRateCard,
  bindRunCap,
  iclTrainIds,
  loadDemos,
  parseArms,
  parseRoundTrainSchedule,
  parseRounds,
  runArms,
} from "./run.js";
import { resolveSandbox, sandboxProfile, sbplRegex, sbplString } from "./sandbox.js";
import { STRONG_PROMPT } from "./strong-prompt.js";
import {
  ensureHeldOutLock,
  heldOutLock,
  locksMatch,
  assertOfficialDemoScenarios,
  assignRoundTrain,
  planChallengeSplits,
  planSplits,
  scenarioId,
  splitDev,
} from "./splits.js";

const KEY = "super-secret-key-value";
const PRICE_ENV = {
  LOOPITER_BENCH_PRICE_INPUT_PER_1M: "1",
  LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M: "0",
  LOOPITER_BENCH_PRICE_OUTPUT_PER_1M: "2",
};
const TEST_PRICES = pricesFromEnv(PRICE_ENV);

function ids(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}_${String(index).padStart(3, "0")}`);
}

function catalog(): Record<AllowedSplit, string[]> {
  return {
    train: ids("train", 90),
    dev: ids("dev", 57),
    test_normal: ids("normal", 168),
  };
}

function bulletModel(accept: boolean): FakeChatModel {
  return new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the curator"))
      return accept
        ? JSON.stringify({ operations: [{ type: "ADD", section: "lessons", text: "Always paginate list calls." }] })
        : "{\"operations\":[]}";
    if (blob.includes("You are the reflector")) return "Paginate list endpoints.";
    if (blob.includes("Always paginate list calls."))
      return "```python\napis.supervisor.complete_task()\n```";
    return "```python\nprint(1)\n```";
  });
}

test("fake environment admits the same ids as the bridge", async () => {
  const official = new FakeEnv(catalog());
  await official.open("train_000");
  await assert.rejects(() => official.open("ch0_1"), /train, dev, or test_normal/);
  const challenge = new FakeEnv(catalog(), undefined, undefined, "test_challenge", ["ch0_1"]);
  await challenge.open("ch0_1");
  await assert.rejects(() => challenge.open("train_000"), /test_challenge/);
  await assert.rejects(() => challenge.solution("ch0_1"), /train tasks only/);
});

test("react loop stops when the task is completed", async () => {
  const env = new FakeEnv(catalog());
  const model = new FakeChatModel((messages) => {
    const turns = messages.filter((message) => message.role === "assistant").length;
    if (turns >= 1) return "```python\napis.supervisor.complete_task()\n```";
    return "```python\nprint(1)\n```";
  });
  const episode = await runEpisode({
    env,
    model,
    taskId: "normal_000",
    arm: "baseline",
    split: "held-out",
    maxSteps: 5,
    messagesFor: () => [{ role: "system", content: "baseline" }, { role: "user", content: "Task" }],
  });
  assert.equal(episode.success, true);
  assert.equal(episode.stopReason, "completed");
  assert.equal(episode.steps, 2);
  assert.equal(model.calls.length, 2);
  assert.equal(extractPython(model.calls[1]?.at(-1)?.content ?? ""), "");
});

test("react loop stops at the step cap", async () => {
  const env = new FakeEnv(catalog());
  const model = new FakeChatModel(() => "```python\nprint(1)\n```");
  const episode = await runEpisode({
    env,
    model,
    taskId: "normal_000",
    arm: "baseline",
    split: "held-out",
    maxSteps: 3,
    messagesFor: () => [{ role: "user", content: "Task" }],
  });
  assert.equal(episode.success, false);
  assert.equal(episode.stopReason, "step_cap");
  assert.equal(episode.steps, 3);
  assert.equal(episode.incomplete, false);
  assert.equal(model.calls.length, 3);
});

test("hard cap stops the run and writes a partial report", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-cap-"));
  const ledger = await LiveLedger.open(join(directory, "ledger.json"), {
    totalMicroUsd: 1,
    invocationMicroUsd: usdToMicro(1),
    warnMicroUsd: 1,
  }, TEST_PRICES);
  const inner = new FakeChatModel(() => "```python\nprint(1)\n```");
  const model = new BudgetedModel(inner, ledger, {
    maxOutputTokens: 64,
    maxTokensPerMinute: 0,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: [KEY],
  });
  const result = await runArms({
    env: new FakeEnv(catalog()),
    model,
    seed: 1,
    arms: ["baseline"],
    maxSteps: 2,
    concurrency: 1,
    demoTokenBudget: 100,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    prices: TEST_PRICES,
  });
  assert.equal(result.stopped, true);
  assert.equal(result.report.complete, false);
  assert.equal(result.report.stopped?.reason, "total_cap");
  assert.equal(inner.calls.length, 0);
  const report = JSON.parse(await readFile(join(directory, "report.json"), "utf8")) as {
    complete: boolean;
    arms: { arm: string; incomplete: boolean }[];
  };
  assert.equal(report.complete, false);
  assert.equal(report.arms[0]?.incomplete, true);
  const jsonl = await readFile(join(directory, "episodes.jsonl"), "utf8");
  assert.match(jsonl, /"stopReason":"cap"/);
  assert.equal(jsonl.includes(KEY), false);
  assert.equal(JSON.stringify(result.report).includes(KEY), false);
});

test("held-out lock is written once and a different list is refused", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-lock-"));
  const path = join(directory, "held-out.lock.json");
  const first = heldOutLock(ids("normal", HELD_OUT_COUNT), 1);
  await ensureHeldOutLock(path, first);
  await ensureHeldOutLock(path, first);
  const stored = JSON.parse(await readFile(path, "utf8")) as { sha256: string; seed: number };
  assert.equal(stored.seed, 1);
  assert.equal(stored.sha256, first.sha256);
  await assert.rejects(
    () => ensureHeldOutLock(path, heldOutLock(ids("other", HELD_OUT_COUNT), 1)),
    /Refusing to start/,
  );
});

test("dev split is the first 28 ids and the remaining 29", () => {
  const dev = ids("dev", 57);
  const split = splitDev(dev);
  assert.equal(split.validation.length, VALIDATION_COUNT);
  assert.equal(split.audit.length, AUDIT_COUNT);
  assert.deepEqual(split.validation, dev.slice(0, 28));
  assert.deepEqual(split.audit, dev.slice(28));
  const plan = planSplits(catalog(), 1);
  assert.equal(plan.optimization.length, OPTIMIZATION_COUNT);
  assert.equal(plan.heldOut.length, HELD_OUT_COUNT);
  assert.equal(plan.lock.count, HELD_OUT_COUNT);
  assert.equal(plan.validation[0], "dev_000");
  assert.equal(plan.audit.at(-1), "dev_056");
  assert.equal(plan.validation.length, VALIDATION_COUNT);
  assert.equal(plan.audit.length, AUDIT_COUNT);
  assert.equal(plan.lock.split, "test_normal");
});

test("playbook candidate is proposed, gated, and scored only when it is not the baseline", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-playbook-"));
  const env = new FakeEnv(catalog());
  const accepted = await runArms({
    env,
    model: bulletModel(true),
    seed: 1,
    arms: ["baseline", "strong", "icl", "playbook"],
    maxSteps: 1,
    concurrency: 2,
    demoTokenBudget: 4_000,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
  });
  assert.equal(accepted.report.complete, true);
  assert.equal(accepted.report.playbook?.servedBaseline, false);
  assert.equal(accepted.report.playbook?.state, "completed");
  assert.equal(accepted.report.playbook?.bulletCount, 1);
  const playbook = accepted.report.arms.find((arm) => arm.arm === "playbook");
  assert.ok(playbook);
  assert.equal(playbook.rate, 1);
  assert.ok((playbook.pairedVsBaseline?.mean ?? 0) > 0);
  assert.equal(playbook.pairedVsBaseline?.mcnemar.method, "exact-binomial");
  assert.ok(env.solutionCalls.length > 0);
  assert.ok(env.solutionCalls.every((id) => id.startsWith("train_")));
  assert.deepEqual(env.splitCalls, ["train", "dev", "test_normal"]);
  const candidateRows = (await readFile(join(directory, "episodes.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { arm: string; split: string; candidateHash: string })
    .filter((row) => row.arm === "playbook" && (row.split === "validation" || row.split === "audit" || row.split === "held-out"));
  assert.ok(candidateRows.length > 1);
  const candidateHashes = new Set(candidateRows.map((row) => row.candidateHash));
  assert.equal(candidateHashes.size, 1);
  const savedGate = JSON.parse(await readFile(join(directory, "playbook-gate.json"), "utf8")) as {
    candidateHash: string;
  };
  assert.equal(savedGate.candidateHash, candidateRows[0]?.candidateHash);
  const rejectedDir = await mkdtemp(join(tmpdir(), "appworld-reuse-"));
  const rejected = await runArms({
    env: new FakeEnv(catalog()),
    model: bulletModel(false),
    seed: 1,
    arms: ["baseline", "playbook"],
    maxSteps: 1,
    concurrency: 2,
    demoTokenBudget: 200,
    reportDir: rejectedDir,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
  });
  assert.equal(rejected.report.playbook?.servedBaseline, true);
  const lines = (await readFile(join(rejectedDir, "episodes.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { arm: string; split: string; reused: boolean });
  const reused = lines.filter((line) => line.arm === "playbook" && line.split === "held-out");
  assert.ok(reused.length > 0);
  assert.ok(reused.every((line) => line.reused));
});

test("a rejected playbook candidate is kept beside the report and survives resume", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-evidence-"));
  const model = new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the curator"))
      return JSON.stringify({ operations: [{ type: "ADD", section: "lessons", text: "Never paginate." }] });
    if (blob.includes("You are the reflector")) return "Lists were truncated.";
    return "```python\nprint(1)\n```";
  });
  const first = await runArms({
    env: new FakeEnv(catalog()),
    model,
    seed: 1,
    arms: ["baseline", "playbook"],
    maxSteps: 1,
    concurrency: 2,
    demoTokenBudget: 200,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
  });
  assert.equal(first.report.playbook?.servedBaseline, true);
  assert.deepEqual(first.report.playbook?.evidence, {
    candidate: "playbook-candidate.json",
    decision: "playbook-decision.json",
  });
  const candidate = JSON.parse(await readFile(join(directory, "playbook-candidate.json"), "utf8")) as {
    bullets: { id: string; text: string; helpful: number; harmful: number }[];
    reflector: string;
    curator: string;
  };
  assert.equal(candidate.bullets.length, 1);
  assert.equal(candidate.bullets[0]?.text, "Never paginate.");
  assert.equal(candidate.bullets[0]?.id, "b-00001");
  assert.equal(candidate.bullets[0]?.helpful, 0);
  assert.equal(candidate.bullets[0]?.harmful, 0);
  assert.equal(candidate.reflector, "Lists were truncated.");
  assert.equal(
    candidate.curator,
    JSON.stringify({ operations: [{ type: "ADD", section: "lessons", text: "Never paginate." }] }),
  );
  const decision = JSON.parse(await readFile(join(directory, "playbook-decision.json"), "utf8")) as {
    state: string;
    servedBaseline: boolean;
    required: number | null;
    rejections?: { entries: unknown[] };
    validation: { decisive: number; required: number | null; paired: { id: string; baseline: number; candidate: number }[] } | null;
  };
  assert.equal(decision.servedBaseline, true);
  assert.equal(typeof decision.state, "string");
  assert.equal(typeof decision.required, "number");
  assert.ok(Array.isArray(decision.rejections?.entries));
  assert.ok(decision.validation);
  assert.ok(decision.validation.paired.length > 0);
  assert.ok(decision.validation.paired.every((row) => typeof row.id === "string"));
  const text = await readFile(join(directory, "playbook-candidate.json"), "utf8");
  assert.equal(text.includes("super-secret-key-value"), false);
  const resumedModel = new FakeChatModel(() => "unused");
  const resumed = await runArms({
    env: new FakeEnv(catalog()),
    model: resumedModel,
    seed: 1,
    arms: ["baseline", "playbook"],
    maxSteps: 1,
    concurrency: 2,
    demoTokenBudget: 200,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
    resume: true,
  });
  assert.equal(resumedModel.calls.length, 0);
  assert.deepEqual(resumed.report.playbook?.evidence, first.report.playbook?.evidence);
  const again = await readFile(join(directory, "playbook-candidate.json"), "utf8");
  assert.equal(again, text);
});

test("propose reuses baseline optimization episodes from this run", async () => {
  const env = new FakeEnv(catalog());
  const opened: string[] = [];
  const open = env.open.bind(env);
  env.open = async (taskId, experimentName) => {
    opened.push(taskId);
    return open(taskId, experimentName);
  };
  const optimization = ["train_000", "train_001", "train_002", "train_003", "train_004"];
  const prior = optimization.map((taskId) => priorTrainEpisode(taskId));
  await runPlaybookGate({
    env,
    model: bulletModel(false),
    ids: {
      optimization,
      validation: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004"],
      audit: ["dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
    },
    maxSteps: 1,
    concurrency: 1,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    perCallTokens: 100,
    priorEpisodes: prior,
  });
  for (const taskId of optimization) assert.equal(opened.includes(taskId), false);
});

test("a seeded playbook is gated against the strong arm", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-seeded-"));
  const result = await runArms({
    env: new FakeEnv(catalog()),
    model: bulletModel(false),
    seed: 1,
    arms: ["baseline", "strong", "playbook"],
    maxSteps: 1,
    concurrency: 2,
    demoTokenBudget: 200,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
    playbookSeed: "strong",
  });
  assert.equal(result.report.playbook?.servedBaseline, false);
  const decision = JSON.parse(await readFile(join(directory, "playbook-decision.json"), "utf8")) as {
    incumbent: string;
    servedBaseline: boolean;
  };
  assert.equal(decision.incumbent, "strong");
  assert.equal(decision.servedBaseline, false);
  const candidate = JSON.parse(await readFile(join(directory, "playbook-candidate.json"), "utf8")) as {
    seed: string;
    initialBullets: string[];
  };
  assert.equal(candidate.seed, "strong");
  assert.deepEqual(candidate.initialBullets, bulletsFromRules(STRONG_PROMPT));
  const primary = result.report.heldOutComparisons.find((row) => row.role === "primary");
  assert.equal(primary?.treatment, "playbook");
  assert.equal(primary?.reference, "strong");
  assert.equal(primary?.paired.mcnemar.method, "exact-binomial");
  assert.ok(primary?.paired.pairedBootstrap);
  const secondary = result.report.heldOutComparisons.filter((row) => row.role === "secondary");
  assert.equal(secondary.length, 2);
  const lines = (await readFile(join(directory, "episodes.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { arm: string; split: string; reused?: boolean });
  const train = lines.filter((line) => line.split === "train");
  assert.ok(train.length > 0);
  assert.ok(train.every((line) => line.arm === "baseline"));
  const playbookHeld = lines.filter((line) => line.arm === "playbook" && line.split === "held-out");
  assert.ok(playbookHeld.length > 0);
  assert.ok(playbookHeld.every((line) => line.reused));
});

test("the curator request shows the current playbook and the lessons", async () => {
  const lessons = "Lists were truncated.";
  const curator: { role: string; content: string }[][] = [];
  const model = new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the curator")) {
      curator.push(messages.map((message) => ({ role: message.role, content: message.content })));
      return "[]";
    }
    if (blob.includes("You are the reflector")) return lessons;
    return "```python\nprint(1)\n```";
  });
  const gate = await runPlaybookGate({
    env: new FakeEnv(catalog()),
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
  assert.equal(gate.state === "waiting_for_evidence" && gate.reason === "query_limit", false);
  assert.deepEqual(curator, [
    [
      { role: "system", content: CURATOR_SYSTEM_PROMPT },
      { role: "user", content: curatorUserPrompt(emptyPlaybook(), lessons) },
    ],
  ]);
});

test("a rejected playbook edit is redacted and the next curator is told not to repeat it", async () => {
  const secret = "sk-rejectionsecretvalue";
  const ids = {
    optimization: ["train_000", "train_001", "train_002", "train_003", "train_004"],
    validation: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004"],
    audit: ["dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
  };
  const prompts: string[] = [];
  const model = () =>
    new FakeChatModel((messages) => {
      const blob = messages.map((message) => message.content).join("\n");
      if (blob.includes("You are the curator")) {
        prompts.push(messages.find((message) => message.role === "user")?.content ?? "");
        return JSON.stringify({
          operations: [{ type: "ADD", section: "lessons", text: `Use ${secret}.` }],
        });
      }
      if (blob.includes("You are the reflector")) return "Paginate list endpoints.";
      if (blob.includes("Playbook:")) return "```python\nprint(1)\n```";
      return "```python\napis.supervisor.complete_task()\n```";
    });
  const input = {
    ids,
    maxSteps: 1,
    concurrency: 1,
    baselineMessages: async () => [{ role: "user" as const, content: "baseline" }],
    perCallTokens: 8_000,
  };
  const first = await runPlaybookGate({ env: new FakeEnv(catalog()), model: model(), ...input });
  assert.equal(first.state, "no_improvement");
  const entry = first.evidence.decision.rejections.entries[0];
  assert.ok(entry);
  assert.ok(entry.summary.length > 0);
  assert.equal(entry.summary.includes(secret), false);
  assert.match(entry.summary, /REDACTED|redacted/);
  assert.equal(prompts.some((prompt) => prompt.includes("Do not repeat a rejected edit")), false);
  prompts.length = 0;
  await runPlaybookGate({
    env: new FakeEnv(catalog()),
    model: model(),
    ...input,
    priorRejections: first.evidence.decision.rejections,
  });
  assert.match(prompts[0] ?? "", /Do not repeat a rejected edit/);
  assert.equal((prompts[0] ?? "").includes(secret), false);
  assert.match(prompts[0] ?? "", /REDACTED|redacted/);
});

test("a task password and a plain harness key stay out of a rejected summary", async () => {
  const password = "welcomepass";
  const harnessKey = "plainharnesskey99";
  const ids = {
    optimization: ["train_000", "train_001", "train_002", "train_003", "train_004"],
    validation: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004"],
    audit: ["dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
  };
  const prompts: string[] = [];
  const model = () =>
    new FakeChatModel((messages) => {
      const blob = messages.map((message) => message.content).join("\n");
      if (blob.includes("You are the curator")) {
        prompts.push(messages.find((message) => message.role === "user")?.content ?? "");
        return JSON.stringify({
          operations: [{ type: "ADD", section: "lessons", text: `Use ${password} via ${harnessKey}.` }],
        });
      }
      if (blob.includes("You are the reflector")) return "Paginate list endpoints.";
      if (blob.includes("Playbook:")) return "```python\nprint(1)\n```";
      return "```python\napis.supervisor.complete_task()\n```";
    });
  const env = () =>
    new FakeEnv(catalog(), () => ({
      instruction: "Complete the task.",
      successOnComplete: true,
      credentials: [password],
    }));
  const input = {
    ids,
    maxSteps: 1,
    concurrency: 1,
    baselineMessages: async () => [{ role: "user" as const, content: "baseline" }],
    perCallTokens: 8_000,
    secrets: [harnessKey],
  };
  const first = await runPlaybookGate({ env: env(), model: model(), ...input });
  assert.equal(first.state, "no_improvement");
  const summary = first.evidence.decision.rejections.entries[0]?.summary ?? "";
  const decision = JSON.stringify(first.evidence.decision);
  const directory = await mkdtemp(join(tmpdir(), "playbook-redact-"));
  try {
    await writePlaybookEvidence(directory, first.evidence);
    const file = await readFile(join(directory, PLAYBOOK_DECISION_FILE), "utf8");
    prompts.length = 0;
    await runPlaybookGate({
      env: env(),
      model: model(),
      ...input,
      priorRejections: first.evidence.decision.rejections,
    });
    const prompt = prompts[0] ?? "";
    for (const secret of [password, harnessKey]) {
      assert.equal(summary.includes(secret), false, secret);
      assert.equal(decision.includes(secret), false, secret);
      assert.equal(file.includes(secret), false, secret);
      assert.equal(prompt.includes(secret), false, secret);
    }
    assert.match(summary, /\[redacted\]/);
    assert.match(prompt, /Do not repeat a rejected edit/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("seed bullets survive a curator pass that only adds", async () => {
  const seeds = ["Paginate list calls.", "Read the API docs."];
  const added = "Finish with complete_task.";
  const ids = {
    optimization: ["train_000", "train_001", "train_002", "train_003", "train_004"],
    validation: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004"],
    audit: ["dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
  };
  const addedGate = await runPlaybookGate({
    env: new FakeEnv(catalog()),
    model: new FakeChatModel((messages) => {
      const blob = messages.map((message) => message.content).join("\n");
      if (blob.includes("You are the curator"))
        return JSON.stringify({ operations: [{ type: "ADD", section: "lessons", text: added }] });
      if (blob.includes("You are the reflector")) return "Lists were truncated.";
      return "```python\nprint(1)\n```";
    }),
    ids,
    maxSteps: 1,
    concurrency: 1,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    perCallTokens: 8_000,
    seed: "strong",
    initialBullets: seeds,
  });
  assert.deepEqual(
    addedGate.evidence.candidate.bullets.map((bullet) => bullet.text),
    [...seeds, added],
  );
  assert.deepEqual(
    addedGate.evidence.candidate.bullets.map((bullet) => bullet.seeded),
    [true, true, false],
  );
  assert.equal(addedGate.evidence.candidate.merge.applied, 1);
  assert.equal(addedGate.evidence.candidate.merge.rejected, false);
  const rewritten = await runPlaybookGate({
    env: new FakeEnv(catalog()),
    model: new FakeChatModel((messages) => {
      const blob = messages.map((message) => message.content).join("\n");
      if (blob.includes("You are the curator")) return JSON.stringify(["Only the new list."]);
      if (blob.includes("You are the reflector")) return "Lists were truncated.";
      return "```python\nprint(1)\n```";
    }),
    ids,
    maxSteps: 1,
    concurrency: 1,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    perCallTokens: 8_000,
    seed: "strong",
    initialBullets: seeds,
  });
  assert.deepEqual(
    rewritten.evidence.candidate.bullets.map((bullet) => bullet.text),
    seeds,
  );
  assert.equal(rewritten.evidence.candidate.merge.applied, 0);
  const removed = await runPlaybookGate({
    env: new FakeEnv(catalog()),
    model: new FakeChatModel((messages) => {
      const blob = messages.map((message) => message.content).join("\n");
      if (blob.includes("You are the curator"))
        return JSON.stringify({
          operations: [
            { type: "REMOVE", id: "b-00001" },
            { type: "REMOVE", id: "b-00002" },
          ],
        });
      if (blob.includes("You are the reflector")) return "Lists were truncated.";
      return "```python\nprint(1)\n```";
    }),
    ids,
    maxSteps: 1,
    concurrency: 1,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    perCallTokens: 8_000,
    seed: "strong",
    initialBullets: seeds,
    maxRemovalFraction: 0.5,
  });
  assert.equal(removed.evidence.candidate.merge.rejected, false);
  assert.deepEqual(
    removed.evidence.candidate.merge.ignored.map((item) => item.reason),
    ["not_add", "not_add"],
  );
  assert.deepEqual(
    removed.evidence.candidate.bullets.map((bullet) => bullet.text),
    seeds,
  );
});

test("an add that does not fit is not proposed", async () => {
  const seed = "k".repeat(63_800);
  const ids = {
    optimization: ["train_000", "train_001", "train_002", "train_003", "train_004"],
    validation: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004"],
    audit: ["dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
  };
  const gate = await runPlaybookGate({
    env: new FakeEnv(catalog()),
    model: new FakeChatModel((messages) => {
      const blob = messages.map((message) => message.content).join("\n");
      if (blob.includes("You are the curator"))
        return JSON.stringify({ operations: [{ type: "ADD", section: "lessons", text: "A new lesson." }] });
      if (blob.includes("You are the reflector")) return "Lists were truncated.";
      return "```python\nprint(1)\n```";
    }),
    ids,
    maxSteps: 1,
    concurrency: 1,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    perCallTokens: 8_000,
    seed: "strong",
    initialBullets: [seed],
  });
  assert.equal(gate.state, "no_improvement");
  assert.deepEqual(
    gate.evidence.candidate.bullets.map((bullet) => bullet.text),
    [seed],
  );
  assert.equal(gate.evidence.candidate.bullets[0]?.id, "b-00001");
});

test("edit and remove are ignored and a partial add is still proposed", async () => {
  const ids = {
    optimization: ["train_000", "train_001", "train_002", "train_003", "train_004"],
    validation: ["dev_000", "dev_001", "dev_002", "dev_003", "dev_004"],
    audit: ["dev_028", "dev_029", "dev_030", "dev_031", "dev_032"],
  };
  const gateFor = (initialBullets: string[], operations: unknown[]) =>
    runPlaybookGate({
      env: new FakeEnv(catalog()),
      model: new FakeChatModel((messages) => {
        const blob = messages.map((message) => message.content).join("\n");
        if (blob.includes("You are the curator")) return JSON.stringify({ operations });
        if (blob.includes("You are the reflector")) return "Lists were truncated.";
        return "```python\nprint(1)\n```";
      }),
      ids,
      maxSteps: 1,
      concurrency: 1,
      baselineMessages: async () => [{ role: "user", content: "baseline" }],
      perCallTokens: 8_000,
      seed: "strong",
      initialBullets,
    });
  const edited = await gateFor(["Keep the seed."], [
    { type: "EDIT", id: "b-00001", text: "Read the docs first." },
  ]);
  assert.equal(edited.evidence.candidate.bullets[0]?.text, "Keep the seed.");
  assert.equal(edited.evidence.candidate.merge.ignored[0]?.reason, "not_add");
  const removed = await gateFor(
    ["Keep this seed.", "Drop this seed."],
    [{ type: "REMOVE", id: "b-00002" }],
  );
  assert.deepEqual(
    removed.evidence.candidate.bullets.map((bullet) => bullet.text),
    ["Keep this seed.", "Drop this seed."],
  );
  assert.equal(removed.evidence.candidate.merge.ignored[0]?.reason, "not_add");
  const seed = "k".repeat(60_000);
  const kept = "m".repeat(2_000);
  const partial = await gateFor(
    [seed],
    [
      { type: "ADD", section: "lessons", text: kept },
      { type: "ADD", section: "lessons", text: "n".repeat(2_000) },
    ],
  );
  assert.deepEqual(
    partial.evidence.candidate.bullets.map((bullet) => bullet.text),
    [seed, kept],
  );
});

test("a seeded resume does not rescore logged rows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-seeded-resume-"));
  const first = await runArms({
    env: new FakeEnv(catalog()),
    model: bulletModel(false),
    seed: 1,
    arms: ["baseline", "strong", "playbook"],
    maxSteps: 1,
    concurrency: 2,
    demoTokenBudget: 200,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
    playbookSeed: "strong",
  });
  assert.equal(first.report.complete, true);
  const before = (await readFile(join(directory, "episodes.jsonl"), "utf8")).trim().split("\n");
  const keys = before.map((line) => {
    const row = JSON.parse(line) as { arm: string; split: string; taskId: string };
    return `${row.arm}\t${row.split}\t${row.taskId}`;
  });
  assert.equal(new Set(keys).size, keys.length);
  const resumedModel = new FakeChatModel(() => "unused");
  await runArms({
    env: new FakeEnv(catalog()),
    model: resumedModel,
    seed: 1,
    arms: ["baseline", "strong", "playbook"],
    maxSteps: 1,
    concurrency: 2,
    demoTokenBudget: 200,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
    playbookSeed: "strong",
    resume: true,
  });
  assert.equal(resumedModel.calls.length, 0);
  const after = (await readFile(join(directory, "episodes.jsonl"), "utf8")).trim().split("\n");
  assert.deepEqual(after, before);
});

function priorTrainEpisode(taskId: string): EpisodeResult {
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
    passCount: null,
    failCount: null,
    numTests: null,
    difficulty: null,
  };
}

test("strong rules become one bullet per line", () => {
  const bullets = bulletsFromRules(STRONG_PROMPT);
  assert.deepEqual(
    bullets,
    STRONG_PROMPT.split("\n").map((line) => line.trim()).filter((line) => line.length > 0),
  );
  assert.deepEqual(bulletsFromRules(STRONG_PROMPT), bullets);
  assert.ok(bullets.length > 1);
  assert.deepEqual(parseBullets(encodeBullets(bullets).bullets), bullets);
});

test("a playbook bullet is not bound by the prompt cap", () => {
  const policy = playbookPolicy({ perCallTokens: 8_000, maxSteps: 1 });
  const bullet = "y".repeat(PROMPT_CAP + 32);
  const change = encodeBullets([bullet]);
  assert.ok([...change.bullets].length > PROMPT_CAP);
  assert.ok([...change.bullets].length <= PLAYBOOK_BULLETS_MAX);
  validateChange(change, policy.changeSchema);
  assert.equal(policy.objective.minimumImprovement, 0.05);
  assert.equal(policy.objective.acceptance, "confidence");
  assert.equal(policy.objective.decisiveFloor, "headroom");
  assert.equal(policy.objective.maxRegressions, 1);
  assert.equal(policy.objective.rejectionSummary, true);
  const sized = playbookPolicy({ perCallTokens: 8_000, maxSteps: 1, optimization: 9, validation: 6, audit: 6 });
  assert.equal(policy.minimumValidationUnits, VALIDATION_COUNT);
  assert.equal(policy.minimumAuditUnits, AUDIT_COUNT);
  assert.equal(sized.minimumValidationUnits, 6);
  assert.equal(sized.minimumAuditUnits, 6);
  assert.equal(sized.objective.minimumValidationDecisive, policy.objective.minimumValidationDecisive);
  assert.equal(sized.objective.confidence, policy.objective.confidence);
  assert.equal(sized.objective.minimumImprovement, policy.objective.minimumImprovement);
  assert.deepEqual(decodeBullets(change), [bullet]);
});

test("challenge scenarios stay inside one split", () => {
  const scenarios = 90;
  const ids: string[] = [];
  for (let scenario = 0; scenario < scenarios; scenario += 1) {
    const name = `sc${String(scenario).padStart(3, "0")}`;
    ids.push(`${name}_3`, `${name}_1`, `${name}_2`);
  }
  const sizes = { ...DEFAULT_CHALLENGE_SCENARIOS };
  const first = planChallengeSplits(ids, 1, sizes);
  const again = planChallengeSplits([...ids].reverse(), 1, sizes);
  assert.deepEqual(again, first);
  assert.notDeepEqual(planChallengeSplits(ids, 2, sizes).optimization, first.optimization);
  const parts = [first.optimization, first.validation, first.audit, first.heldOut];
  const seen = new Set<string>();
  const scenariosSeen = new Map<string, number>();
  for (const [index, part] of parts.entries()) {
    for (const id of part) {
      assert.equal(seen.has(id), false);
      seen.add(id);
      const scenario = scenarioId(id);
      const prior = scenariosSeen.get(scenario);
      assert.ok(prior === undefined || prior === index);
      scenariosSeen.set(scenario, index);
    }
  }
  assert.equal(first.optimization.length, sizes.train * CHALLENGE_TASKS_PER_SCENARIO);
  assert.equal(first.validation.length, sizes.validation * CHALLENGE_TASKS_PER_SCENARIO);
  assert.equal(first.audit.length, sizes.audit * CHALLENGE_TASKS_PER_SCENARIO);
  assert.equal(first.heldOut.length, sizes.heldOut * CHALLENGE_TASKS_PER_SCENARIO);
  assert.equal(first.lock.split, "test_challenge");
  const uneven = planChallengeSplits(["odd_2", "odd_1", "a_1", "b_1", "c_1"], 7, {
    train: 1,
    validation: 1,
    audit: 1,
    heldOut: 1,
  });
  const oddParts = [uneven.optimization, uneven.validation, uneven.audit, uneven.heldOut].filter((part) =>
    part.some((id) => id.startsWith("odd_")),
  );
  assert.equal(oddParts.length, 1);
  assert.deepEqual(
    oddParts[0]?.filter((id) => id.startsWith("odd_")).sort(),
    ["odd_1", "odd_2"],
  );
  assert.throws(
    () => planChallengeSplits(ids, 1, { train: 80, validation: 20, audit: 20, heldOut: 20 }),
    /scenarios/,
  );
  const official = planSplits(catalog(), 1);
  assert.equal(official.lock.split, "test_normal");
  assert.equal(locksMatch(official.lock, { ...official.lock, split: "test_challenge" }), false);
  const officialTrain = official.optimization.concat(["train_extra"]);
  assert.equal(iclTrainIds(officialTrain).includes("train_extra"), true);
  const challengeDemos = iclTrainIds(officialTrain);
  assert.deepEqual(challengeDemos, officialTrain);
  for (const id of [...first.optimization, ...first.validation, ...first.audit, ...first.heldOut]) {
    assert.equal(challengeDemos.includes(id), false);
  }
});

test("official train scenarios must stay out of every challenge split", async () => {
  const disjointTrain = ["train_000", "train_001"];
  const challenge = ["ch0_1", "ch1_1", "ch2_1", "ch3_1"];
  const disjoint = planChallengeSplits(challenge, 1, { train: 1, validation: 1, audit: 1, heldOut: 1 });
  assert.doesNotThrow(() => assertOfficialDemoScenarios(disjointTrain, disjoint));
  const overlap = planChallengeSplits(["shared_1", "ch1_1", "ch2_1", "ch3_1"], 1, {
    train: 1,
    validation: 1,
    audit: 1,
    heldOut: 1,
  });
  assert.throws(() => assertOfficialDemoScenarios(["shared_9", "train_000"], overlap), /overlap a challenge split/);
  const model = new FakeChatModel(() => "```python\nprint(1)\n```");
  const env = new FakeEnv(
    {
      train: ["shared_1", "shared_2", ...ids("train", TRAIN_COUNT - 2)],
      dev: ids("dev", 57),
      test_normal: ["shared_3", ...ids("normal", TEST_NORMAL_COUNT - 1)],
    },
    undefined,
    undefined,
    "official",
  );
  let opened = false;
  env.open = async () => {
    opened = true;
    throw new Error("arm started");
  };
  const officialDir = await mkdtemp(join(tmpdir(), "appworld-official-overlap-"));
  await assert.rejects(
    () =>
      runArms({
        env,
        model,
        seed: 1,
        arms: ["baseline"],
        maxSteps: 1,
        concurrency: 1,
        demoTokenBudget: 100,
        reportDir: officialDir,
        reactPromptText: "baseline instructions",
        prices: TEST_PRICES,
        source: "official",
        runId: "official-ok",
      }),
    /arm started/,
  );
  assert.equal(opened, true);
  assert.equal(model.calls.length, 0);
  const blocked = new FakeEnv(
    { train: ["shared_1", "train_000"], dev: ["dev_000"], test_normal: ["normal_000"] },
    undefined,
    undefined,
    "test_challenge",
    ["shared_2", "ch1_1", "ch2_1", "ch3_1"],
  );
  let blockedOpen = false;
  blocked.open = async () => {
    blockedOpen = true;
    throw new Error("arm started");
  };
  const challengeDir = await mkdtemp(join(tmpdir(), "appworld-challenge-overlap-"));
  await assert.rejects(
    () =>
      runArms({
        env: blocked,
        model,
        seed: 1,
        arms: ["baseline"],
        maxSteps: 1,
        concurrency: 1,
        demoTokenBudget: 100,
        reportDir: challengeDir,
        reactPromptText: "baseline instructions",
        prices: TEST_PRICES,
        source: "test_challenge",
        challengeSizes: { train: 1, validation: 1, audit: 1, heldOut: 1 },
        runId: "challenge-overlap",
      }),
    /overlap a challenge split/,
  );
  assert.equal(blockedOpen, false);
  assert.equal(model.calls.length, 0);
});

test("challenge-mode demos use the official train split before any arm runs", async () => {
  const officialTrain = ["train_000", "train_001", "train_002"];
  const challengeIds = ["ch0_1", "ch0_2", "ch0_3", "ch1_1", "ch1_2", "ch1_3", "ch2_1", "ch2_2", "ch2_3", "ch3_1", "ch3_2", "ch3_3"];
  const env = new FakeEnv(
    { train: officialTrain, dev: ["dev_000"], test_normal: ["normal_000"] },
    undefined,
    undefined,
    "test_challenge",
    challengeIds,
  );
  const events: string[] = [];
  const readSolution = env.solution.bind(env);
  env.solution = async (taskId: string) => {
    events.push(`solution:${taskId}`);
    return readSolution(taskId);
  };
  env.open = async () => {
    events.push("open");
    throw new Error("arm started");
  };
  await assert.rejects(
    () => env.solution("ch0_1"),
    /train tasks only/,
  );
  events.length = 0;
  const reportDir = await mkdtemp(join(tmpdir(), "appworld-icl-"));
  await assert.rejects(
    () =>
      runArms({
        env,
        model: new FakeChatModel(() => "```python\nprint(1)\n```"),
        seed: 1,
        arms: ["baseline", "strong", "icl"],
        maxSteps: 1,
        concurrency: 1,
        demoTokenBudget: 4_000,
        reportDir,
        reactPromptText: "baseline instructions",
        prices: TEST_PRICES,
        source: "test_challenge",
        challengeSizes: { train: 1, validation: 1, audit: 1, heldOut: 1 },
        runId: "icl-order",
      }),
    /arm started/,
  );
  const solutions = events.filter((event) => event.startsWith("solution:")).map((event) => event.slice("solution:".length));
  assert.ok(solutions.length > 0);
  assert.ok(solutions.every((id) => officialTrain.includes(id)));
  assert.equal(events.indexOf("open") > solutions.length - 1, true);
  assert.equal(events[0]?.startsWith("solution:"), true);
});

test("the challenge split and the gepa arm are refused", () => {
  assert.throws(() => assertAllowedSplit(FORBIDDEN_SPLIT), /challenge/);
  assert.doesNotThrow(() => assertAllowedSplit(FORBIDDEN_SPLIT, "test_challenge"));
  assert.throws(() => parseArms("baseline,gepa"), /extension point/);
  assert.deepEqual(parseArms("playbook,baseline,strong"), ["baseline", "strong", "playbook"]);
});

test("the bridge refuses the challenge split without importing AppWorld", async () => {
  const bridge = join(repoRoot(import.meta.url), "benchmarks/appworld/bridge.py");
  const compiled = spawnSync("python3", ["-m", "py_compile", bridge], {
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(compiled.status, 0, compiled.stderr);
  const spoken = await speak(bridge, [
    { id: 1, op: "ping" },
    { id: 2, op: "split", name: FORBIDDEN_SPLIT },
  ]);
  assert.match(spoken.proto, /"pong": true/);
  assert.match(spoken.proto, /challenge split/);
  assert.equal(spoken.proto.includes("appworld"), false);
  const allowed = spawnSync(
    "python3",
    [
      "-c",
      "import importlib.util,sys; spec=importlib.util.spec_from_file_location('bridge', sys.argv[1]); mod=importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); print(mod.split_allowed('test_challenge','official'), mod.split_allowed('test_challenge','test_challenge'), mod.split_allowed('train','official'))",
      bridge,
    ],
    { encoding: "utf8" },
  );
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), "False True True");
  const solutions = spawnSync(
    "python3",
    [
      "-c",
      "import importlib.util,sys; spec=importlib.util.spec_from_file_location('bridge', sys.argv[1]); mod=importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); official={'train_000'};\n"
      + "mod.require_official_train('train_000', official)\n"
      + "raised=False\n"
      + "try:\n"
      + "    mod.require_official_train('ch0_1', official)\n"
      + "except RuntimeError:\n"
      + "    raised=True\n"
      + "print('refused' if raised else 'allowed')",
      bridge,
    ],
    { encoding: "utf8" },
  );
  assert.equal(solutions.status, 0, solutions.stderr);
  assert.equal(solutions.stdout.trim(), "refused");
});

test("the api key is not present in model errors or the estimate", async () => {
  const model = new AzureChatModel({
    endpoint: "https://example.openai.azure.com/",
    apiKey: KEY,
    deployment: "deployment-under-test",
    apiVersion: "v1",
    maxOutputTokens: 32,
    timeoutMs: 1_000,
    fetch: async (url, init) => {
      const body = String(init?.body ?? "");
      assert.equal(body.includes("json_schema"), false);
      assert.equal(String(url), azureResponsesUrl("https://example.openai.azure.com/", "v1"));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("api-key"), KEY);
      throw new Error(`network down ${KEY} ${url}`);
    },
  });
  const ledger = await LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-key-")), "ledger.json"), {
    totalMicroUsd: usdToMicro(10),
    invocationMicroUsd: usdToMicro(10),
    warnMicroUsd: usdToMicro(1),
  }, TEST_PRICES);
  const budgeted = new BudgetedModel(model, ledger, {
    maxOutputTokens: 32,
    maxTokensPerMinute: 0,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: secretValues({ AZURE_OPENAI_API_KEY: KEY }),
  });
  await assert.rejects(
    () => budgeted.complete([{ role: "user", content: "hello" }]),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.equal(message.includes(KEY), false);
      return true;
    },
  );
  const root = repoRoot(import.meta.url);
  const estimate = spawnSync(
    process.execPath,
    ["dist/benchmarks/appworld/run.js", "--estimate", "--seeds", "1", "--arms", "baseline,strong,icl,playbook"],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...PRICE_ENV, AZURE_OPENAI_API_KEY: KEY },
    },
  );
  assert.equal(estimate.status, 0, estimate.stderr);
  assert.match(estimate.stdout, /No provider calls were made/);
  assert.equal(`${estimate.stdout}${estimate.stderr}`.includes(KEY), false);
  const plan = estimatePlan({ seedCount: 1, arms: ["baseline", "strong", "icl", "playbook"] });
  assert.equal(plan.episodeCount, 304);
  assert.equal(plan.episodes.baselineHeldOut, 40);
  assert.equal(plan.episodes.generator, 30);
  assert.equal(plan.episodes.validationBaseline + plan.episodes.validationPlaybook, 56);
  assert.equal(plan.episodes.auditBaseline + plan.episodes.auditPlaybook, 58);
  const text = renderEstimate({
    plan,
    prices: TEST_PRICES,
    maxSteps: 50,
    deployment: "deployment-under-test",
  });
  assert.match(text, /low:/);
  assert.match(text, /likely:/);
  assert.match(text, /high:/);
  const challenge = spawnSync(
    process.execPath,
    [
      "dist/benchmarks/appworld/run.js",
      "--estimate",
      "--source",
      "test_challenge",
      "--seeds",
      "1",
      "--arms",
      "baseline,strong,icl,playbook",
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...PRICE_ENV, AZURE_OPENAI_API_KEY: KEY },
    },
  );
  assert.equal(challenge.status, 0, challenge.stderr);
  assert.match(challenge.stdout, /Source: test_challenge/);
  assert.match(challenge.stdout, /No provider calls were made/);
  assert.equal(challenge.stdout.includes(KEY), false);
  const seededPlan = estimatePlan({
    seedCount: 1,
    arms: ["baseline", "strong", "playbook"],
    playbookSeed: "strong",
    counts: { optimization: 36, validation: 18, audit: 18, heldOut: 45 },
  });
  assert.equal(seededPlan.episodeCount, 243);
  assert.equal(seededPlan.episodes.baselineOptimization, 36);
  assert.equal(seededPlan.episodes.strongValidation + seededPlan.episodes.strongAudit, 36);
  assert.equal(seededPlan.episodes.validationPlaybook + seededPlan.episodes.auditPlaybook, 36);
  assert.equal(
    seededPlan.episodes.baselineHeldOut + seededPlan.episodes.strongHeldOut + seededPlan.episodes.playbookHeldOut,
    135,
  );
  assert.equal(seededPlan.episodes.generator, 0);
  assert.equal(seededPlan.episodes.validationBaseline, 0);
  const seededEstimate = spawnSync(
    process.execPath,
    [
      "dist/benchmarks/appworld/run.js",
      "--estimate",
      "--source",
      "test_challenge",
      "--seeds",
      "1",
      "--arms",
      "baseline,strong,playbook",
      "--playbook-seed",
      "strong",
      "--train-scenarios",
      "12",
      "--validation-scenarios",
      "6",
      "--audit-scenarios",
      "6",
      "--held-out-scenarios",
      "15",
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...PRICE_ENV },
    },
  );
  assert.equal(seededEstimate.status, 0, seededEstimate.stderr);
  assert.match(seededEstimate.stdout, /Episodes: 243/);
  assert.match(seededEstimate.stdout, /baseline optimization 36/);
  assert.match(seededEstimate.stdout, /validation strong 18/);
  assert.match(seededEstimate.stdout, /audit strong 18/);
  assert.match(seededEstimate.stdout, /No provider calls were made/);
});

test("missing prices are refused for a live run and for an estimate", () => {
  assert.throws(() => pricesFromEnv({}), /LOOPITER_BENCH_PRICE_INPUT_PER_1M/);
  assert.throws(
    () =>
      pricesFromEnv({
        LOOPITER_BENCH_PRICE_INPUT_PER_1M: "1",
        LOOPITER_BENCH_PRICE_OUTPUT_PER_1M: "2",
      }),
    /LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M/,
  );
  const root = repoRoot(import.meta.url);
  const live = spawnSync(
    process.execPath,
    ["dist/benchmarks/appworld/run.js", "--seeds", "1", "--report-dir", "reports/unused", "--hard-cap-usd", "1", "--warn-usd", "1"],
    { cwd: root, encoding: "utf8", env: { ...process.env, AZURE_OPENAI_API_KEY: KEY } },
  );
  assert.notEqual(live.status, 0);
  assert.match(`${live.stdout}${live.stderr}`, /LOOPITER_BENCH_PRICE_INPUT_PER_1M/);
  assert.equal(`${live.stdout}${live.stderr}`.includes(KEY), false);
});

test("a pre-existing ledger total does not spend this run's cap", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-ledger-"));
  const path = join(directory, "ledger.json");
  await writeFile(
    path,
    `${JSON.stringify({
      schemaVersion: 1,
      currency: "USD",
      totalMicroUsd: 5_000_000,
      calls: 2,
      attempts: 2,
      inputTokens: 10,
      outputTokens: 4,
      cachedInputTokens: 0,
      warnCrossed: true,
      updatedAt: "2020-01-01T00:00:00.000Z",
    })}\n`,
  );
  const prices = { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 1 };
  const ledger = await LiveLedger.open(
    path,
    { totalMicroUsd: 1_000, invocationMicroUsd: 1_000_000, warnMicroUsd: 1_000 },
    prices,
  );
  const runKey = "report-dir\ninvocation";
  await ledger.limitCapsToThisRun(runKey, false);
  assert.equal(ledger.totalMicroUsd, 5_000_000);
  const small = { input: 100, output: 0, cached: 0 };
  assert.equal(ledger.allow(small, true), true);
  const held = await ledger.beginAttempt(small);
  await ledger.finishAttempt(held, small, true);
  assert.equal(ledger.totalMicroUsd, 5_000_100);
  await ledger.flush();
  const resumed = await LiveLedger.open(
    path,
    { totalMicroUsd: 1_000, invocationMicroUsd: 1_000_000, warnMicroUsd: 1_000 },
    prices,
  );
  await resumed.limitCapsToThisRun(runKey, true);
  assert.equal(resumed.totalMicroUsd, 5_000_100);
  assert.equal(resumed.allow({ input: 900, output: 0, cached: 0 }, false), true);
  assert.equal(resumed.allow({ input: 901, output: 0, cached: 0 }, false), false);
  assert.equal(resumed.stopReason, "total_cap");
  const fresh = await LiveLedger.open(
    path,
    { totalMicroUsd: 1_000, invocationMicroUsd: 1_000_000, warnMicroUsd: 1_000 },
    prices,
  );
  await fresh.limitCapsToThisRun("other-run", false);
  assert.equal(fresh.allow({ input: 1_000, output: 0, cached: 0 }, false), true);
  assert.equal(fresh.totalMicroUsd, 5_000_100);
});

test("a resumed run fails closed and report-dir spellings share its spend", async () => {
  const root = await mkdtemp(join(tmpdir(), "appworld-run-cap-"));
  const report = join(root, "out");
  await mkdir(report, { recursive: true });
  await writeFile(join(report, "episodes.jsonl"), "");
  const path = join(root, "ledger.json");
  const prices = { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 1 };
  const caps = { totalMicroUsd: 1_000, invocationMicroUsd: 1_000_000, warnMicroUsd: 1_000 };
  const missing = await LiveLedger.open(path, caps, prices);
  await assert.rejects(() => bindRunCap(missing, report, "same-invocation", true), /Refusing to start/);
  await writeFile(join(report, "run-config.json"), "{}\n");
  const missingConfig = await LiveLedger.open(join(root, "other-ledger.json"), caps, prices);
  await assert.rejects(
    () => bindRunCap(missingConfig, join(root, "out", "..", "out"), "same-invocation", true),
    /Refusing to start/,
  );

  const first = await LiveLedger.open(path, caps, prices);
  await bindRunCap(first, join(root, "out"), "spent-invocation", false);
  const spent = { input: 100, output: 0, cached: 0 };
  const held = await first.beginAttempt(spent);
  await first.finishAttempt(held, spent, true);
  const resumed = await LiveLedger.open(path, caps, prices);
  await bindRunCap(resumed, join(root, "out", "..", "out"), "spent-invocation", true);
  assert.equal(resumed.allow({ input: 900, output: 0, cached: 0 }, false), true);
  assert.equal(resumed.allow({ input: 901, output: 0, cached: 0 }, false), false);
  const saved = JSON.parse(await readFile(path, "utf8")) as { runs: Record<string, number> };
  const before = { ...saved.runs };
  const again = await LiveLedger.open(path, caps, prices);
  await assert.rejects(() => bindRunCap(again, report, "spent-invocation", false), /Refusing to start/);
  const after = JSON.parse(await readFile(path, "utf8")) as { runs: Record<string, number> };
  assert.deepEqual(after.runs, before);
});

test("a provider failure is an incomplete infra error and is left out of the success rate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-infra-"));
  const model = new FakeChatModel((messages) => {
    if (messages.some((message) => message.role === "assistant")) throw new Error("provider down");
    return "```python\nprint(1)\n```";
  });
  const result = await runArms({
    env: new FakeEnv(catalog()),
    model,
    seed: 1,
    arms: ["baseline"],
    maxSteps: 2,
    concurrency: 1,
    demoTokenBudget: 100,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    prices: TEST_PRICES,
  });
  const arm = result.report.arms[0];
  assert.ok(arm);
  assert.equal(arm.infraErrors, 40);
  assert.equal(arm.tasks, 0);
  assert.equal(arm.successes, 0);
  assert.equal(result.report.complete, true);
  assert.ok(result.report.spend.totalMicroUsd > 0);
  const rows = await readEpisodes(join(directory, "episodes.jsonl"));
  assert.ok(rows.every((row) => row.incomplete && row.stopReason === "error" && row.inputTokens > 0));
  assert.ok(rows.every((row) => row.runId === result.report.runId));
});

test("an errored baseline is retried once and does not accept the playbook", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-baseline-"));
  const env = new FakeEnv(catalog());
  const inner = bulletModel(true);
  const model: ChatModel = {
    async complete(messages, context) {
      const blob = messages.map((message) => message.content).join("\n");
      if (blob.includes("You are the curator")) env.failAllCloses = true;
      return inner.complete(messages);
    },
  };
  const result = await runArms({
    env,
    model,
    seed: 1,
    arms: ["baseline", "playbook"],
    maxSteps: 1,
    concurrency: 1,
    demoTokenBudget: 100,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
  });
  assert.notEqual(result.report.playbook?.state, "completed");
  assert.equal(result.report.playbook?.servedBaseline, true);
  const devCloses = env.closeAttempts.filter((id) => id.startsWith("dev_"));
  assert.equal(devCloses.length, 2);
  assert.equal(devCloses[0], devCloses[1]);
});

test("retries record every attempt and stop when the next attempt would exceed the cap", async () => {
  const messages = [{ role: "user" as const, content: "hello" }];
  const prices = { inputUsdPerMillion: 1_000_000, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 1_000_000 };
  const worst = worstCaseUse(messages, 8);
  const ledgerFor = async (cap: number) =>
    LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-retry-")), "ledger.json"), {
      totalMicroUsd: cap,
      invocationMicroUsd: cap,
      warnMicroUsd: cap,
    }, prices);
  const okBody = {
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: "```python\nprint(1)\n```" }] }],
    usage: { input_tokens: 2, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } },
  };
  let timeoutCalls = 0;
  const timeoutLedger = await ledgerFor(usdToMicro(10_000_000));
  const timeoutModel = new AzureChatModel({
    endpoint: "https://example.openai.azure.com/",
    apiKey: KEY,
    deployment: "deployment-under-test",
    apiVersion: "v1",
    maxOutputTokens: 8,
    timeoutMs: 1_000,
    fetch: async () => {
      timeoutCalls += 1;
      if (timeoutCalls === 1) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      return new Response(JSON.stringify(okBody), { status: 200 });
    },
  });
  const timeoutBudget = new BudgetedModel(timeoutModel, timeoutLedger, {
    maxOutputTokens: 8,
    maxTokensPerMinute: 0,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: [KEY],
    sleep: async () => undefined,
  });
  const retryLogs: string[] = [];
  const previousError = console.error;
  console.error = (line?: unknown) => {
    retryLogs.push(String(line));
  };
  try {
    await timeoutBudget.complete(messages);
  } finally {
    console.error = previousError;
  }
  assert.equal(timeoutCalls, 2);
  assert.equal(timeoutLedger.attempts, 2);
  assert.equal(timeoutLedger.calls, 1);
  assert.ok(timeoutLedger.totalMicroUsd >= timeoutLedger.worstMicro(worst));
  assert.deepEqual(retryLogs, ["retrying after HTTP 408 1/4"]);

  let serverCalls = 0;
  const serverLedger = await ledgerFor(usdToMicro(10_000_000));
  const serverModel = new AzureChatModel({
    endpoint: "https://example.openai.azure.com/",
    apiKey: KEY,
    deployment: "deployment-under-test",
    apiVersion: "v1",
    maxOutputTokens: 8,
    timeoutMs: 1_000,
    fetch: async () => {
      serverCalls += 1;
      if (serverCalls === 1) return new Response("unavailable", { status: 500 });
      return new Response(JSON.stringify(okBody), { status: 200 });
    },
  });
  const serverBudget = new BudgetedModel(serverModel, serverLedger, {
    maxOutputTokens: 8,
    maxTokensPerMinute: 0,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: [KEY],
    sleep: async () => undefined,
  });
  await serverBudget.complete(messages);
  assert.equal(serverCalls, 2);
  assert.equal(serverLedger.attempts, 2);
  assert.equal(serverLedger.calls, 1);
  assert.ok(serverLedger.totalMicroUsd >= serverLedger.worstMicro(worst));

  let cappedCalls = 0;
  const cap = (await LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-cap2-")), "ledger.json"), {
    totalMicroUsd: 1,
    invocationMicroUsd: 1,
    warnMicroUsd: 1,
  }, prices)).worstMicro(worst);
  const cappedLedger = await LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-cap3-")), "ledger.json"), {
    totalMicroUsd: cap,
    invocationMicroUsd: cap,
    warnMicroUsd: cap,
  }, prices);
  const cappedModel = new AzureChatModel({
    endpoint: "https://example.openai.azure.com/",
    apiKey: KEY,
    deployment: "deployment-under-test",
    apiVersion: "v1",
    maxOutputTokens: 8,
    timeoutMs: 1_000,
    fetch: async () => {
      cappedCalls += 1;
      return new Response("unavailable", { status: 502 });
    },
  });
  const cappedBudget = new BudgetedModel(cappedModel, cappedLedger, {
    maxOutputTokens: 8,
    maxTokensPerMinute: 0,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: [KEY],
    sleep: async () => undefined,
  });
  await assert.rejects(() => cappedBudget.complete(messages), (error: unknown) => error instanceof CapStop);
  assert.equal(cappedCalls, 1);
  assert.equal(cappedLedger.attempts, 1);
  assert.ok(cappedLedger.totalMicroUsd > 0);
});

test("a refused connection is retried and its hold is released", async () => {
  const messages = [{ role: "user" as const, content: "hello" }];
  const prices = { inputUsdPerMillion: 1_000_000, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 1_000_000 };
  const worst = worstCaseUse(messages, 8);
  const usage = { input: 2, output: 1, cached: 0 };
  const okBody = {
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
    usage: { input_tokens: 2, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } },
  };
  const refused = () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    return Object.assign(new TypeError("fetch failed"), { cause });
  };
  const reset = () => {
    const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    return Object.assign(new TypeError("fetch failed"), { cause });
  };
  const ledgerFor = async (cap: number) =>
    LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-net-")), "ledger.json"), {
      totalMicroUsd: cap,
      invocationMicroUsd: cap,
      warnMicroUsd: cap,
    }, prices);
  const budgetFor = (ledger: LiveLedger, fetch: typeof globalThis.fetch) =>
    new BudgetedModel(
      new AzureChatModel({
        endpoint: "https://example.openai.azure.com/",
        apiKey: KEY,
        deployment: "deployment-under-test",
        apiVersion: "v1",
        maxOutputTokens: 8,
        timeoutMs: 1_000,
        fetch,
      }),
      ledger,
      {
        maxOutputTokens: 8,
        maxTokensPerMinute: 0,
        maxRequestsPerMinute: 0,
        stopAtWarn: false,
        secrets: [KEY],
        sleep: async () => undefined,
      },
    );

  let calls = 0;
  const ledger = await ledgerFor(usdToMicro(10_000_000));
  const logs: string[] = [];
  const previousError = console.error;
  console.error = (line?: unknown) => {
    logs.push(String(line));
  };
  const billed = liveCostMicroUsd(usage, prices);
  try {
    await budgetFor(ledger, async () => {
      calls += 1;
      if (calls <= 3) throw refused();
      return new Response(JSON.stringify(okBody), { status: 200 });
    }).complete(messages);
  } finally {
    console.error = previousError;
  }
  assert.equal(calls, 4);
  assert.equal(ledger.attempts, 4);
  assert.equal(ledger.calls, 1);
  assert.equal(ledger.totalMicroUsd, billed);
  assert.ok(billed < ledger.worstMicro(worst));
  assert.ok(ledger.totalMicroUsd >= 0);
  assert.ok(ledger.invocationMicroUsd >= 0);
  assert.deepEqual(logs, [
    "released hold after ECONNREFUSED",
    "retrying after ECONNREFUSED 1/4",
    "released hold after ECONNREFUSED",
    "retrying after ECONNREFUSED 2/4",
    "released hold after ECONNREFUSED",
    "retrying after ECONNREFUSED 3/4",
  ]);
  assert.equal(logs.join("\n").includes(KEY), false);
  assert.equal(logs.join("\n").includes("hello"), false);

  let exhausted = 0;
  const exhaustedLedger = await ledgerFor(usdToMicro(10_000_000));
  await assert.rejects(
    () =>
      budgetFor(exhaustedLedger, async () => {
        exhausted += 1;
        throw refused();
      }).complete(messages),
    /ECONNREFUSED/,
  );
  assert.equal(exhausted, 4);
  assert.equal(exhaustedLedger.attempts, 4);
  assert.equal(exhaustedLedger.calls, 0);
  assert.equal(exhaustedLedger.totalMicroUsd, 0);
  assert.equal(exhaustedLedger.invocationMicroUsd, 0);

  for (const code of ["ENOTFOUND", "EAI_AGAIN"]) {
    let misses = 0;
    const missLedger = await ledgerFor(usdToMicro(10_000_000));
    const releaseLogs: string[] = [];
    console.error = (line?: unknown) => {
      releaseLogs.push(String(line));
    };
    try {
      await assert.rejects(
        () =>
          budgetFor(missLedger, async () => {
            misses += 1;
            const cause = Object.assign(new Error("lookup failed"), { code });
            throw Object.assign(new TypeError("fetch failed"), { cause });
          }).complete(messages),
        new RegExp(code),
      );
    } finally {
      console.error = previousError;
    }
    assert.equal(misses, 4);
    assert.equal(missLedger.totalMicroUsd, 0);
    assert.equal(missLedger.invocationMicroUsd, 0);
    assert.equal(releaseLogs.filter((line) => line === `released hold after ${code}`).length, 4);
    assert.equal(releaseLogs.join("\n").includes(KEY), false);
    assert.equal(releaseLogs.join("\n").includes("hello"), false);
  }

  const one = (await ledgerFor(1)).worstMicro(worst);
  let capped = 0;
  const cappedLedger = await ledgerFor(one);
  await budgetFor(cappedLedger, async () => {
    capped += 1;
    if (capped === 1) throw refused();
    return new Response(JSON.stringify(okBody), { status: 200 });
  }).complete(messages);
  assert.equal(capped, 2);
  assert.equal(cappedLedger.calls, 1);
  assert.equal(cappedLedger.totalMicroUsd, billed);
  assert.ok(cappedLedger.totalMicroUsd >= 0);

  let resetCalls = 0;
  const resetLedger = await ledgerFor(one);
  await assert.rejects(
    () =>
      budgetFor(resetLedger, async () => {
        resetCalls += 1;
        throw reset();
      }).complete(messages),
    (error: unknown) => error instanceof CapStop,
  );
  assert.equal(resetCalls, 1);
  assert.equal(resetLedger.attempts, 1);
  assert.ok(resetLedger.totalMicroUsd >= one);
  assert.ok(resetLedger.totalMicroUsd >= 0);

  let charged = 0;
  const chargedLedger = await ledgerFor(one);
  await assert.rejects(
    () =>
      budgetFor(chargedLedger, async () => {
        charged += 1;
        return new Response("unavailable", { status: 500 });
      }).complete(messages),
    (error: unknown) => error instanceof CapStop,
  );
  assert.equal(charged, 1);
  assert.equal(chargedLedger.attempts, 1);
  assert.ok(chargedLedger.totalMicroUsd >= one);
  assert.ok(chargedLedger.totalMicroUsd >= 0);

  let plain = 0;
  const plainLedger = await ledgerFor(usdToMicro(10_000_000));
  await assert.rejects(
    () =>
      budgetFor(plainLedger, async () => {
        plain += 1;
        throw new TypeError("Cannot read properties of undefined");
      }).complete(messages),
    /Cannot read properties/,
  );
  assert.equal(plain, 1);
  assert.equal(plainLedger.attempts, 1);
  assert.ok(plainLedger.totalMicroUsd >= plainLedger.worstMicro(worst));
  assert.ok(plainLedger.totalMicroUsd >= 0);
});

test("a response, timeout, or later drop is still charged", async () => {
  const messages = [{ role: "user" as const, content: "hello" }];
  const prices = { inputUsdPerMillion: 1_000_000, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 1_000_000 };
  const worst = worstCaseUse(messages, 8);
  const ledgerFor = async () =>
    LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-charged-")), "ledger.json"), {
      totalMicroUsd: usdToMicro(10_000_000),
      invocationMicroUsd: usdToMicro(10_000_000),
      warnMicroUsd: usdToMicro(10_000_000),
    }, prices);
  const run = async (fetch: typeof globalThis.fetch) => {
    const ledger = await ledgerFor();
    let calls = 0;
    const logs: string[] = [];
    const previousError = console.error;
    console.error = (line?: unknown) => {
      logs.push(String(line));
    };
    try {
      await assert.rejects(() =>
        new BudgetedModel(
          new AzureChatModel({
            endpoint: "https://example.openai.azure.com/",
            apiKey: KEY,
            deployment: "deployment-under-test",
            apiVersion: "v1",
            maxOutputTokens: 8,
            timeoutMs: 1_000,
            fetch: async () => {
              calls += 1;
              return fetch("https://example.openai.azure.com/", { method: "POST" });
            },
          }),
          ledger,
          {
            maxOutputTokens: 8,
            maxTokensPerMinute: 0,
            maxRequestsPerMinute: 0,
            stopAtWarn: false,
            secrets: [KEY],
            sleep: async () => undefined,
          },
        ).complete(messages),
      );
    } finally {
      console.error = previousError;
    }
    const reservation = ledger.worstMicro(worst);
    assert.ok(calls >= 1);
    assert.equal(ledger.totalMicroUsd, reservation * ledger.attempts);
    assert.ok(ledger.totalMicroUsd >= reservation);
    assert.ok(ledger.invocationMicroUsd >= 0);
    assert.equal(logs.some((line) => line.startsWith("released hold")), false);
    assert.equal(logs.join("\n").includes(KEY), false);
    return calls;
  };

  assert.equal(await run(async () => new Response("timeout", { status: 408 })), 1);
  assert.equal(await run(async () => new Response("unavailable", { status: 503 })), 4);
  assert.equal(
    await run(async () => {
      const stream = new ReadableStream({
        pull(controller) {
          const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
          controller.error(Object.assign(new TypeError("fetch failed"), { cause }));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    }),
    1,
  );
  assert.equal(await run(async () => {
    throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
  }), 4);
  assert.equal(await run(async () => {
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  }), 4);
  assert.equal(await run(async () => {
    throw Object.assign(new Error("headers timed out"), { name: "HeadersTimeoutError", code: "UND_ERR_HEADERS_TIMEOUT" });
  }), 4);
  assert.equal(await run(async () => {
    throw Object.assign(new Error("body timed out"), { name: "BodyTimeoutError", code: "UND_ERR_BODY_TIMEOUT" });
  }), 4);
  assert.equal(await run(async () => {
    throw new TypeError("Cannot read properties of undefined");
  }), 1);
});

test("a mid-request drop is charged an estimate", async () => {
  const messages = [{ role: "user" as const, content: "hello" }];
  const prices = { inputUsdPerMillion: 1_000_000, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 1_000_000 };
  const maxOutput = 4_096;
  const worst = worstCaseUse(messages, maxOutput);
  const estimate = droppedAttemptUse(worst, maxOutput);
  const estimateMicro = liveCostMicroUsd(estimate, prices);
  const usage = { input: 2, output: 1, cached: 0 };
  const billed = liveCostMicroUsd(usage, prices);
  const okBody = {
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
    usage: { input_tokens: 2, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } },
  };
  assert.equal(estimate.output, DROPPED_ATTEMPT_OUTPUT_TOKENS);
  assert.ok(estimateMicro > 0);
  const reservation = liveCostMicroUsd(worst, prices);
  assert.ok(estimateMicro < reservation);

  const ledgerFor = async (cap: number) =>
    LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-estimate-")), "ledger.json"), {
      totalMicroUsd: cap,
      invocationMicroUsd: cap,
      warnMicroUsd: cap,
    }, prices);
  const budgetFor = (
    ledger: LiveLedger,
    fetch: typeof globalThis.fetch,
    output = maxOutput,
    allowance?: number,
  ) =>
    new BudgetedModel(
      new AzureChatModel({
        endpoint: "https://example.openai.azure.com/",
        apiKey: KEY,
        deployment: "deployment-under-test",
        apiVersion: "v1",
        maxOutputTokens: output,
        timeoutMs: 1_000,
        fetch,
      }),
      ledger,
      {
        maxOutputTokens: output,
        maxTokensPerMinute: 0,
        maxRequestsPerMinute: 0,
        stopAtWarn: false,
        secrets: [KEY],
        sleep: async () => undefined,
        ...(allowance === undefined ? {} : { droppedOutputTokens: allowance }),
      },
    );
  const failures = [
    () => {
      const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      return Object.assign(new TypeError("fetch failed"), { cause });
    },
    () => {
      const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
      return Object.assign(new TypeError("fetch failed"), { cause });
    },
    () => {
      const cause = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
      return Object.assign(new TypeError("fetch failed"), { cause });
    },
    () => Object.assign(new Error("socket hang up"), { name: "TypeError" }),
    () => new TypeError("fetch failed"),
  ];
  for (const fail of failures) {
    const ledger = await ledgerFor(usdToMicro(10_000_000));
    const logs: string[] = [];
    const previousError = console.error;
    console.error = (line?: unknown) => {
      logs.push(String(line));
    };
    let calls = 0;
    try {
      await assert.rejects(() =>
        budgetFor(ledger, async () => {
          calls += 1;
          throw fail();
        }).complete(messages),
      );
    } finally {
      console.error = previousError;
    }
    assert.equal(calls, 4);
    assert.equal(ledger.attempts, 4);
    assert.equal(ledger.totalMicroUsd, estimateMicro * 4);
    assert.ok(ledger.totalMicroUsd > 0);
    assert.ok(ledger.totalMicroUsd < reservation * 4);
    assert.ok(ledger.invocationMicroUsd >= 0);
    assert.equal(logs.some((line) => line.startsWith("released hold")), false);
    assert.equal(logs.join("\n").includes(KEY), false);
  }

  let drops = 0;
  const mixed = await ledgerFor(usdToMicro(10_000_000));
  await budgetFor(mixed, async () => {
    drops += 1;
    if (drops <= 3) {
      const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      throw Object.assign(new TypeError("fetch failed"), { cause });
    }
    return new Response(JSON.stringify(okBody), { status: 200 });
  }).complete(messages);
  assert.equal(drops, 4);
  assert.equal(mixed.calls, 1);
  assert.equal(mixed.totalMicroUsd, estimateMicro * 3 + billed);
  assert.ok(mixed.totalMicroUsd >= 0);

  const smallOutput = 32;
  const smallWorst = worstCaseUse(messages, smallOutput);
  const cappedEstimate = droppedAttemptUse(smallWorst, smallOutput);
  assert.equal(cappedEstimate.output, smallOutput);
  assert.ok(cappedEstimate.output < DROPPED_ATTEMPT_OUTPUT_TOKENS);
  const smallLedger = await ledgerFor(usdToMicro(10_000_000));
  let smallCalls = 0;
  await assert.rejects(() =>
    budgetFor(smallLedger, async () => {
      smallCalls += 1;
      const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      throw Object.assign(new TypeError("fetch failed"), { cause });
    }, smallOutput).complete(messages),
  );
  assert.equal(smallCalls, 4);
  assert.equal(smallLedger.totalMicroUsd, liveCostMicroUsd(cappedEstimate, prices) * 4);
  assert.ok(smallLedger.invocationMicroUsd >= 0);

  const custom = 7;
  const customEstimate = droppedAttemptUse(worst, maxOutput, custom);
  assert.equal(customEstimate.output, custom);
  const customLedger = await ledgerFor(usdToMicro(10_000_000));
  await assert.rejects(() =>
    budgetFor(
      customLedger,
      async () => {
        const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        throw Object.assign(new TypeError("fetch failed"), { cause });
      },
      maxOutput,
      custom,
    ).complete(messages),
  );
  assert.equal(customLedger.totalMicroUsd, liveCostMicroUsd(customEstimate, prices) * 4);

  const one = (await ledgerFor(1)).worstMicro(worst);
  assert.ok(estimateMicro < one);
  let cappedCalls = 0;
  const cappedLedger = await ledgerFor(one);
  await assert.rejects(
    () =>
      budgetFor(cappedLedger, async () => {
        cappedCalls += 1;
        const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        throw Object.assign(new TypeError("fetch failed"), { cause });
      }).complete(messages),
    (error: unknown) => error instanceof CapStop,
  );
  assert.equal(cappedCalls, 1);
  assert.equal(cappedLedger.totalMicroUsd, estimateMicro);
  assert.ok(cappedLedger.totalMicroUsd >= 0);
  assert.ok(cappedLedger.invocationMicroUsd >= 0);
});

test("a retry uses a fresh connection and the pool closes when the run ends", async () => {
  const messages = [{ role: "user" as const, content: "hello" }];
  const prices = { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 1 };
  const okBody = {
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
    usage: { input_tokens: 2, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } },
  };
  const ledger = await LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-pool-")), "ledger.json"), {
    totalMicroUsd: 5_000_000,
    invocationMicroUsd: 5_000_000,
    warnMicroUsd: 5_000_000,
  }, prices);
  const seen: Array<{ closed: boolean }> = [];
  const logs: string[] = [];
  const previousError = console.error;
  console.error = (line?: unknown) => {
    logs.push(String(line));
  };
  const azure = new AzureChatModel({
    endpoint: "https://example.openai.azure.com/",
    apiKey: KEY,
    deployment: "deployment-under-test",
    apiVersion: "v1",
    maxOutputTokens: 8,
    timeoutMs: 5_000,
    fetch: async (_url, init) => {
      const dispatcher = init?.dispatcher;
      assert.ok(dispatcher);
      seen.push(dispatcher);
      const options = dispatcherOptions(dispatcher);
      assert.equal(options.keepAliveTimeout, 1_000);
      assert.equal(options.keepAliveMaxTimeout, 1_000);
      assert.equal(options.headersTimeout, 5_000);
      assert.equal(options.bodyTimeout, 5_000);
      if (seen.length === 1) {
        const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        const socket = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET", cause: reset });
        throw Object.assign(new TypeError("fetch failed"), { cause: socket });
      }
      return new Response(JSON.stringify(okBody), { status: 200 });
    },
  });
  try {
    await new BudgetedModel(azure, ledger, {
      maxOutputTokens: 8,
      maxTokensPerMinute: 0,
      maxRequestsPerMinute: 0,
      stopAtWarn: false,
      secrets: [KEY],
      sleep: async () => undefined,
    }).complete(messages);
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0], seen[1]);
    assert.equal(seen[0]?.closed, false);
    assert.equal(seen[1]?.closed, true);
    assert.deepEqual(logs, ["retrying after UND_ERR_SOCKET ECONNRESET 1/4"]);
    assert.match(logs[0] ?? "", /UND_ERR_SOCKET/);
    assert.match(logs[0] ?? "", /ECONNRESET/);
    assert.equal(logs.join("\n").includes("released hold"), false);
    assert.equal(logs[0]?.includes("other side closed"), false);
    assert.equal(logs.join("\n").includes(KEY), false);
    assert.equal(ledger.attempts, 2);
    assert.equal(ledger.calls, 1);
  } finally {
    console.error = previousError;
    await azure.close();
  }
  assert.equal(seen[0]?.closed, true);
});

function dispatcherOptions(dispatcher: object): {
  keepAliveTimeout?: number;
  keepAliveMaxTimeout?: number;
  headersTimeout?: number;
  bodyTimeout?: number;
} {
  const symbol = Object.getOwnPropertySymbols(dispatcher).find((item) => item.description === "options");
  assert.ok(symbol);
  const options = (dispatcher as unknown as Record<symbol, unknown>)[symbol];
  assert.equal(typeof options, "object");
  assert.ok(options);
  return options as {
    keepAliveTimeout?: number;
    keepAliveMaxTimeout?: number;
    headersTimeout?: number;
    bodyTimeout?: number;
  };
}

test("an unbilled rejection releases the reservation and a response with usage is charged", async () => {
  const messages = [{ role: "user" as const, content: "hello" }];
  const prices = { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 1 };
  const usage = { input: 2, output: 1, cached: 0 };
  const ledger = await LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-unbilled-")), "ledger.json"), {
    totalMicroUsd: 5_000_000,
    invocationMicroUsd: 5_000_000,
    warnMicroUsd: 5_000_000,
  }, prices);
  let calls = 0;
  const model = new AzureChatModel({
    endpoint: "https://example.openai.azure.com/",
    apiKey: KEY,
    deployment: "deployment-under-test",
    apiVersion: "v1",
    maxOutputTokens: 8,
    timeoutMs: 1_000,
    fetch: async () => {
      calls += 1;
      return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
    },
  });
  const budget = new BudgetedModel(model, ledger, {
    maxOutputTokens: 8,
    maxTokensPerMinute: 0,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: [KEY],
    sleep: async () => undefined,
  });
  await assert.rejects(() => budget.complete(messages), /HTTP 429/);
  assert.equal(calls, 4);
  assert.equal(ledger.totalMicroUsd, 0);
  assert.equal(ledger.attempts, 4);
  assert.equal(ledger.rejectedAttempts, 4);

  const dropped = await LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-drop-")), "ledger.json"), {
    totalMicroUsd: 50_000_000,
    invocationMicroUsd: 50_000_000,
    warnMicroUsd: 50_000_000,
  }, prices);
  const dropModel = new AzureChatModel({
    endpoint: "https://example.openai.azure.com/",
    apiKey: KEY,
    deployment: "deployment-under-test",
    apiVersion: "v1",
    maxOutputTokens: 8,
    timeoutMs: 1_000,
    fetch: async () => {
      throw Object.assign(new Error("socket hang up"), { name: "TypeError" });
    },
  });
  const dropBudget = new BudgetedModel(dropModel, dropped, {
    maxOutputTokens: 8,
    maxTokensPerMinute: 0,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: [KEY],
    sleep: async () => undefined,
  });
  await assert.rejects(() => dropBudget.complete(messages), /socket hang up/);
  assert.equal(dropped.attempts, 4);
  assert.ok(dropped.totalMicroUsd >= dropped.worstMicro(worstCaseUse(messages, 8)) * 4);
  assert.ok(dropped.invocationMicroUsd >= 0);

  const bare = await LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-notext-")), "ledger.json"), {
    totalMicroUsd: 5_000_000,
    invocationMicroUsd: 5_000_000,
    warnMicroUsd: 5_000_000,
  }, prices);
  const bareModel = new AzureChatModel({
    endpoint: "https://example.openai.azure.com/",
    apiKey: KEY,
    deployment: "deployment-under-test",
    apiVersion: "v1",
    maxOutputTokens: 8,
    timeoutMs: 1_000,
    fetch: async () =>
      new Response(
        JSON.stringify({
          status: "completed",
          output: [],
          usage: { input_tokens: usage.input, output_tokens: usage.output, input_tokens_details: { cached_tokens: 0 } },
        }),
        { status: 200 },
      ),
  });
  const bareBudget = new BudgetedModel(bareModel, bare, {
    maxOutputTokens: 8,
    maxTokensPerMinute: 0,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: [KEY],
    sleep: async () => undefined,
  });
  await assert.rejects(() => bareBudget.complete(messages), /did not contain text/);
  assert.equal(bare.attempts, 1);
  assert.equal(bare.calls, 0);
  assert.equal(bare.totalMicroUsd, liveCostMicroUsd(usage, prices));
  assert.ok(bare.totalMicroUsd < bare.worstMicro(worstCaseUse(messages, 8)));

  const billed = await LiveLedger.open(join(await mkdtemp(join(tmpdir(), "appworld-billed-")), "ledger.json"), {
    totalMicroUsd: 5_000_000,
    invocationMicroUsd: 5_000_000,
    warnMicroUsd: 5_000_000,
  }, prices);
  const ok = new AzureChatModel({
    endpoint: "https://example.openai.azure.com/",
    apiKey: KEY,
    deployment: "deployment-under-test",
    apiVersion: "v1",
    maxOutputTokens: 800,
    timeoutMs: 1_000,
    fetch: async () =>
      new Response(
        JSON.stringify({
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
          usage: { input_tokens: usage.input, output_tokens: usage.output, input_tokens_details: { cached_tokens: 0 } },
        }),
        { status: 200 },
      ),
  });
  const reservation = worstCaseUse(messages, 800);
  const needed = reservation.input + reservation.output + usage.input + usage.output;
  const limit = Math.ceil(needed / 0.9) + 10;
  const sleeps: number[] = [];
  let now = 0;
  const paced = new BudgetedModel(ok, billed, {
    maxOutputTokens: 800,
    maxTokensPerMinute: limit,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: [KEY],
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });
  await paced.complete(messages);
  await paced.complete(messages);
  assert.deepEqual(sleeps, []);
  assert.equal(billed.totalMicroUsd, liveCostMicroUsd(usage, prices) * 2);
  assert.ok(billed.totalMicroUsd < billed.worstMicro(reservation));
});

test("executed code cannot forge a protocol reply", async () => {
  const bridge = join(repoRoot(import.meta.url), "benchmarks/appworld/bridge.py");
  const spoken = await speak(bridge, [{ id: 1, op: "worker-probe" }], {
    ...process.env,
    LOOPITER_BRIDGE_TEST: "1",
    CANARY_PARENT: "parent-canary",
  });
  assert.match(spoken.proto, /"forged": false/);
  assert.match(spoken.proto, /"fd3": false/);
  assert.equal(spoken.proto.includes('"pwned": true'), false);
  assert.equal(spoken.proto.includes("parent-canary"), false);
});

test("runArms with a baseline arm and a playbook arm warns once", async () => {
  resetHarnessSecretOptOutWarning();
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  const directory = await mkdtemp(join(tmpdir(), "appworld-warn-once-"));
  const challengeIds = Array.from({ length: 12 }, (_, index) => `ch${index}_1`);
  try {
    await runArms({
      env: new FakeEnv(
        { train: ["demo_000"], dev: ["dev_000"], test_normal: ["normal_000"] },
        () => ({ instruction: "Complete the task.", successOnComplete: true }),
        undefined,
        "test_challenge",
        challengeIds,
      ),
      model: bulletModel(false),
      seed: 1,
      arms: ["baseline", "playbook"],
      source: "test_challenge",
      challengeSizes: { train: 1, validation: 5, audit: 5, heldOut: 1 },
      maxSteps: 1,
      concurrency: 1,
      demoTokenBudget: 100,
      reportDir: directory,
      reactPromptText: "baseline instructions",
      prices: TEST_PRICES,
      secrets: [],
    });
    assert.equal(
      warnings.filter((line) => line.includes(HARNESS_SECRET_OPT_OUT_WARNING)).length,
      1,
    );
  } finally {
    console.warn = original;
  }
});

test("runArms redacts a harness secret when secrets is omitted", async () => {
  const secret = "harness-configured-secret-value";
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = secret;
  const challengeIds = Array.from({ length: 12 }, (_, index) => `ch${index}_1`);
  const sizes = { train: 1, validation: 5, audit: 5, heldOut: 1 };
  const world = () => {
    const env = new FakeEnv(
      { train: ["demo_000"], dev: ["dev_000"], test_normal: ["normal_000"] },
      () => ({ instruction: "Complete the task.", successOnComplete: true }),
      undefined,
      "test_challenge",
      challengeIds,
    );
    const exec = env.exec.bind(env);
    env.exec = async (sessionId, code) => {
      const result = await exec(sessionId, code);
      return { ...result, output: `${result.output}\n${secret}` };
    };
    return env;
  };
  const model = () =>
    new FakeChatModel((messages) => {
      const blob = messages.map((message) => message.content).join("\n");
      if (blob.includes("You are the reflector")) return "Paginate list calls.";
      if (blob.includes("You are the curator")) return "[]";
      return `\`\`\`python\nprint("${secret}")\n\`\`\``;
    });
  try {
    const directory = await mkdtemp(join(tmpdir(), "appworld-default-secrets-"));
    await runArms({
      env: world(),
      model: model(),
      seed: 1,
      arms: ["baseline", "playbook"],
      playbookSeed: "strong",
      source: "test_challenge",
      challengeSizes: sizes,
      maxSteps: 1,
      concurrency: 1,
      demoTokenBudget: 100,
      reportDir: directory,
      reactPromptText: "baseline instructions",
      prices: TEST_PRICES,
    });
    const rows = await readEpisodes(join(directory, "episodes.jsonl"));
    const train = rows.filter((row) => row.split === "train");
    assert.ok(train.length > 0);
    const stored = JSON.stringify(train);
    assert.equal(stored.includes(secret), false);
    assert.match(stored, /\[redacted\]/);
    assert.equal((await readFile(join(directory, "episodes.jsonl"), "utf8")).includes(secret), false);

    const overrideDir = await mkdtemp(join(tmpdir(), "appworld-secret-override-"));
    await runArms({
      env: world(),
      model: model(),
      seed: 1,
      arms: ["baseline", "playbook"],
      playbookSeed: "strong",
      source: "test_challenge",
      challengeSizes: sizes,
      maxSteps: 1,
      concurrency: 1,
      demoTokenBudget: 100,
      reportDir: overrideDir,
      reactPromptText: "baseline instructions",
      prices: TEST_PRICES,
      secrets: [],
    });
    const overridden = JSON.stringify(
      (await readEpisodes(join(overrideDir, "episodes.jsonl"))).filter((row) => row.split === "train"),
    );
    assert.equal(overridden.includes(secret), true);

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    const pooledDir = await mkdtemp(join(tmpdir(), "appworld-pool-opt-out-"));
    const pooledEnv = world();
    const pooledClose = pooledEnv.close.bind(pooledEnv);
    pooledEnv.close = async (sessionId) => {
      const score = await pooledClose(sessionId);
      return { ...score, closeWarning: secret };
    };
    try {
      await runArms({
        env: pooledEnv,
        model: model(),
        seed: 1,
        arms: ["baseline"],
        source: "test_challenge",
        challengeSizes: sizes,
        maxSteps: 1,
        concurrency: 1,
        demoTokenBudget: 100,
        reportDir: pooledDir,
        reactPromptText: "baseline instructions",
        prices: TEST_PRICES,
        secrets: [],
      });
      const pooled = await readFile(join(pooledDir, "episodes.jsonl"), "utf8");
      assert.equal(pooled.includes(secret), true);
      assert.ok(warnings.some((line) => line.includes("disables harness-secret redaction")));
    } finally {
      console.warn = originalWarn;
    }
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
});

test("the bridge child env does not receive model credentials", async () => {
  const parent = {
    ...process.env,
    AZURE_OPENAI_API_KEY: KEY,
    AZURE_OPENAI_ENDPOINT: "https://example.openai.azure.com/",
    PATH: process.env.PATH,
    HOME: process.env.HOME,
  };
  const child = bridgeChildEnv(parent, "/tmp/appworld-root");
  assert.equal(child.AZURE_OPENAI_API_KEY, undefined);
  assert.equal(child.AZURE_OPENAI_ENDPOINT, undefined);
  assert.equal(child.APPWORLD_ROOT, "/tmp/appworld-root");
  assert.equal(child.LOOPITER_BRIDGE_TEST, undefined);
});

test("a hung bridge is restarted and the episode is an infra error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-hang-"));
  const script = join(directory, "sleep.py");
  await writeFile(script, "import time\ntime.sleep(30)\n");
  const env = new PythonEnv("python3", script, directory, 1, process.env, 200);
  await assert.rejects(() => env.split("train"), /timed out/);
  await assert.rejects(() => env.split("train"), /timed out/);
  await env.closeAll();
});

test("resume does not rewrite episode rows already on disk", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-old-rows-"));
  const options = {
    env: new FakeEnv(catalog()),
    model: new FakeChatModel(() => "```python\napis.supervisor.complete_task()\n```"),
    seed: 1,
    arms: ["baseline"] as const,
    maxSteps: 1,
    concurrency: 1,
    demoTokenBudget: 100,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    prices: TEST_PRICES,
  };
  await runArms(options);
  const path = join(directory, "episodes.jsonl");
  const marker = ["prior", "row", "marker"].join("-");
  const lines = (await readFile(path, "utf8")).trim().split("\n");
  const first = JSON.parse(lines[0] ?? "") as { error: string | null };
  first.error = marker;
  lines[0] = JSON.stringify(first);
  const stamped = `${lines.join("\n")}\n`;
  await writeFile(path, stamped);
  await runArms({ ...options, env: new FakeEnv(catalog()), resume: true });
  assert.equal(await readFile(path, "utf8"), stamped);
});

test("a second run does not append duplicate episode rows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-resume-"));
  const options = {
    env: new FakeEnv(catalog()),
    model: new FakeChatModel(() => "```python\napis.supervisor.complete_task()\n```"),
    seed: 1,
    arms: ["baseline"] as const,
    maxSteps: 1,
    concurrency: 2,
    demoTokenBudget: 100,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    prices: TEST_PRICES,
  };
  await runArms(options);
  const first = await readEpisodes(join(directory, "episodes.jsonl"));
  await assert.rejects(() => runArms({ ...options, env: new FakeEnv(catalog()) }), /--resume/);
  const resumed = await runArms({ ...options, env: new FakeEnv(catalog()), resume: true });
  const second = await readEpisodes(join(directory, "episodes.jsonl"));
  assert.equal(second.length, first.length);
  assert.equal(resumed.report.arms[0]?.successes, first.length);
});

test("an aborted signal writes an incomplete report before any model call", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-stop-"));
  const model = new FakeChatModel(() => "```python\nprint(1)\n```");
  const result = await runArms({
    env: new FakeEnv(catalog()),
    model,
    seed: 1,
    arms: ["baseline"],
    maxSteps: 1,
    concurrency: 1,
    demoTokenBudget: 100,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    prices: TEST_PRICES,
    signal: AbortSignal.abort(),
  });
  assert.equal(result.stopped, true);
  assert.equal(result.report.complete, false);
  assert.equal(result.report.stopped?.reason, "interrupted");
  assert.equal(model.calls.length, 0);
});

test("a scenario with an infrastructure error is not counted as passed", () => {
  const report = armReport(
    "baseline",
    [
      {
        taskId: "normal_000",
        scenarioId: "normal",
        arm: "baseline",
        split: "held-out",
        success: true,
        incomplete: false,
        steps: 1,
        inputTokens: 1,
        outputTokens: 1,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        reused: false,
        stopReason: "completed",
        capReason: null,
        error: null,
        runId: "r",
        candidateHash: "h",
        passCount: 1,
        failCount: 0,
        numTests: 1,
        difficulty: null,
      },
      {
        taskId: "normal_001",
        scenarioId: "normal",
        arm: "baseline",
        split: "held-out",
        success: false,
        incomplete: true,
        steps: 1,
        inputTokens: 1,
        outputTokens: 1,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        reused: false,
        stopReason: "error",
        capReason: null,
        error: "down",
        runId: "r",
        candidateHash: "h",
        passCount: null,
        failCount: null,
        numTests: null,
        difficulty: null,
      },
    ],
    null,
    false,
  );
  assert.equal(report.scenarios, 0);
  assert.equal(report.scenariosExcluded, 1);
  assert.equal(report.scenarioGoalCompletion, null);
});

test("resume refuses a different configuration and keeps a finished gate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-gate-resume-"));
  const base = {
    seed: 1,
    arms: ["baseline", "playbook"] as const,
    maxSteps: 1,
    concurrency: 1,
    demoTokenBudget: 100,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    prices: TEST_PRICES,
    perCallTokens: 8_000,
  };
  const firstModel = bulletModel(true);
  await runArms({ ...base, env: new FakeEnv(catalog()), model: firstModel });
  const before = (await readEpisodes(join(directory, "episodes.jsonl"))).length;
  await assert.rejects(
    () => runArms({ ...base, env: new FakeEnv(catalog()), model: bulletModel(true), maxSteps: 2, resume: true }),
    /configuration does not match/,
  );
  const second = bulletModel(true);
  const resumed = await runArms({ ...base, env: new FakeEnv(catalog()), model: second, resume: true });
  const after = (await readEpisodes(join(directory, "episodes.jsonl"))).length;
  assert.equal(after, before);
  assert.equal(second.calls.length, 0);
  assert.equal(resumed.report.playbook?.state, "completed");
  await writeFile(join(directory, "playbook-gate.json"), "{}\n");
  const third = bulletModel(true);
  const rerun = await runArms({ ...base, env: new FakeEnv(catalog()), model: third, resume: true });
  const grown = (await readEpisodes(join(directory, "episodes.jsonl"))).length;
  assert.ok(grown > before);
  assert.ok(third.calls.length > 0);
  assert.ok(rerun.report.spend.totalMicroUsd > 0);
});

test("each arm keeps its own output directory and evaluator counts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-outputs-"));
  const script = join(directory, "bridge.py");
  await writeFile(
    script,
    [
      "import json, os, sys",
      "root = os.environ.get('APPWORLD_ROOT', '.')",
      "nonce = None",
      "proto = os.fdopen(3, 'w', buffering=1)",
      "def emit(payload):",
      "    proto.write('LOOPITER ' + nonce + ' ' + json.dumps(payload) + '\\n')",
      "    proto.flush()",
      "for line in sys.stdin:",
      "    request = json.loads(line)",
      "    op = request.get('op')",
      "    rid = request.get('id')",
      "    try:",
      "        if op == 'auth':",
      "            nonce = request['nonce']",
      "            emit({'id': rid, 'ok': True, 'result': {'authenticated': True}})",
      "            continue",
      "        if op == 'open':",
      "            task_id = str(request.get('task_id', ''))",
      "            name = str(request.get('experiment_name', '')) or 'loopiter'",
      "            folder = os.path.join(root, 'experiments', 'outputs', name, 'tasks', task_id)",
      "            os.makedirs(folder, exist_ok=True)",
      "            with open(os.path.join(folder, 'report.md'), 'w', encoding='utf-8') as handle:",
      "                handle.write(task_id)",
      "            index = task_id.rfind('_')",
      "            scenario = task_id[:index] if index > 0 else task_id",
      "            emit({'id': rid, 'ok': True, 'result': {",
      "                'session': 's1', 'task_id': task_id, 'instruction': task_id,",
      "                'supervisor': {'first_name': 'Ada', 'last_name': 'Lovelace', 'email': 'ada@example.com', 'phone_number': '555-0100'},",
      "                'app_descriptions': {'supervisor': 'task'}, 'scenario_id': scenario,",
      "            }})",
      "            continue",
      "        if op == 'exec':",
      "            emit({'id': rid, 'ok': True, 'result': {'output': 'ok', 'completed': True}})",
      "            continue",
      "        if op == 'close':",
      "            emit({'id': rid, 'ok': True, 'result': {'success': True, 'pass_count': 3, 'fail_count': 1, 'num_tests': 4, 'difficulty': 2}})",
      "            continue",
      "        raise RuntimeError('Unknown bridge operation.')",
      "    except Exception as error:",
      "        if nonce:",
      "            emit({'id': rid, 'ok': False, 'error': str(error)})",
      "",
    ].join("\n"),
  );
  const env = new PythonEnv("python3", script, directory, 2, process.env, 5_000);
  try {
    const episodes = await Promise.all(
      (["baseline", "playbook"] as const).map((arm) =>
        runEpisode({
          env,
          model: new FakeChatModel(() => "```python\napis.supervisor.complete_task()\n```"),
          taskId: "alpha_001",
          arm,
          split: arm === "playbook" ? "train" : "held-out",
          maxSteps: 2,
          runId: "run/1",
          messagesFor: async () => [{ role: "user", content: "go" }],
        }),
      ),
    );
    const baselineDir = join(directory, "experiments", "outputs", experimentName("run/1", "baseline"), "tasks", "alpha_001");
    const playbookDir = join(directory, "experiments", "outputs", experimentName("run/1", "playbook"), "tasks", "alpha_001");
    assert.notEqual(baselineDir, playbookDir);
    assert.equal(await readFile(join(baselineDir, "report.md"), "utf8"), "alpha_001");
    assert.equal(await readFile(join(playbookDir, "report.md"), "utf8"), "alpha_001");
    for (const episode of episodes) {
      assert.equal(episode.passCount, 3);
      assert.equal(episode.failCount, 1);
      assert.equal(episode.numTests, 4);
      assert.equal(episode.difficulty, 2);
    }
    const report = armReport("baseline", episodes.filter((episode) => episode.arm === "baseline"), null, false);
    assert.equal(report.evaluation.knownTasks, 1);
    assert.equal(report.evaluation.passCount, 3);
  } finally {
    await env.closeAll();
  }
});

test("older episode rows leave evaluator counts unknown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-old-rows-"));
  const path = join(directory, "episodes.jsonl");
  await writeFile(
    path,
    `${JSON.stringify({
      taskId: "alpha_001",
      scenarioId: "alpha",
      arm: "baseline",
      split: "held-out",
      success: true,
      incomplete: false,
    })}\n`,
  );
  const [row] = await readEpisodes(path);
  assert.ok(row);
  assert.equal(row.passCount, null);
  assert.equal(row.failCount, null);
  assert.equal(row.numTests, null);
  assert.equal(row.difficulty, null);
  const report = armReport("baseline", [row], null, false);
  assert.equal(report.evaluation.knownTasks, 0);
  assert.equal(report.evaluation.passCount, null);
});

test("a close warning stays on the episode without changing the score", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-close-warning-"));
  const path = join(directory, "episodes.jsonl");
  await writeFile(
    path,
    `${JSON.stringify({
      taskId: "alpha_001",
      scenarioId: "alpha",
      arm: "baseline",
      split: "held-out",
      success: true,
      incomplete: false,
      stopReason: "completed",
      passCount: 2,
      failCount: 1,
      numTests: 3,
      closeWarning: "Operation not permitted",
    })}\n${JSON.stringify({
      taskId: "beta_002",
      scenarioId: "beta",
      arm: "baseline",
      split: "held-out",
      success: false,
      incomplete: false,
      stopReason: "completed",
      closeWarning: "Operation not permitted",
    })}\n${JSON.stringify({
      taskId: "train_003",
      scenarioId: "train",
      arm: "baseline",
      split: "train",
      success: true,
      incomplete: false,
      stopReason: "completed",
      closeWarning: "Operation not permitted",
    })}\n`,
  );
  const rows = await readEpisodes(path);
  assert.equal(rows[0]?.success, true);
  assert.equal(rows[0]?.passCount, 2);
  assert.equal(rows[0]?.closeWarning, "Operation not permitted");
  const report = armReport("baseline", rows, null, false);
  assert.deepEqual(report.closeWarnings, { count: 2, taskIds: ["alpha_001", "beta_002"] });
  assert.equal(closeWarningSummary([report]), "baseline close warnings: 2 (alpha_001, beta_002)");
});

test("concurrent bridge processes keep their own sessions and scenarios", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-sessions-"));
  const script = join(directory, "bridge.py");
  await writeFile(
    script,
    [
      "import json, os, sys",
      "nonce = None",
      "next_session = 0",
      "sessions = {}",
      "proto = os.fdopen(3, 'w', buffering=1)",
      "def emit(payload):",
      "    proto.write('LOOPITER ' + nonce + ' ' + json.dumps(payload) + '\\n')",
      "    proto.flush()",
      "def scenario(task_id):",
      "    index = task_id.rfind('_')",
      "    return task_id[:index] if index > 0 else task_id",
      "for line in sys.stdin:",
      "    request = json.loads(line)",
      "    op = request.get('op')",
      "    rid = request.get('id')",
      "    try:",
      "        if op == 'auth':",
      "            nonce = request['nonce']",
      "            emit({'id': rid, 'ok': True, 'result': {'authenticated': True}})",
      "            continue",
      "        if op == 'open':",
      "            next_session += 1",
      "            session = 's%d' % next_session",
      "            task_id = str(request.get('task_id', ''))",
      "            sessions[session] = task_id",
      "            emit({'id': rid, 'ok': True, 'result': {",
      "                'session': session,",
      "                'task_id': task_id,",
      "                'instruction': task_id,",
      "                'supervisor': {'first_name': 'Ada', 'last_name': 'Lovelace', 'email': 'ada@example.com', 'phone_number': '555-0100'},",
      "                'app_descriptions': {'supervisor': 'task'},",
      "                'scenario_id': scenario(task_id),",
      "            }})",
      "            continue",
      "        if op == 'exec':",
      "            session = str(request.get('session', ''))",
      "            if session not in sessions:",
      "                raise RuntimeError('Unknown environment session.')",
      "            done = 'complete_task' in str(request.get('code', ''))",
      "            emit({'id': rid, 'ok': True, 'result': {'output': 'ok', 'completed': done}})",
      "            continue",
      "        if op == 'close':",
      "            session = str(request.get('session', ''))",
      "            if sessions.pop(session, None) is None:",
      "                raise RuntimeError('Unknown environment session.')",
      "            emit({'id': rid, 'ok': True, 'result': {'success': True, 'pass_count': 1, 'fail_count': 0, 'num_tests': 1, 'difficulty': 1}})",
      "            continue",
      "        raise RuntimeError('Unknown bridge operation.')",
      "    except Exception as error:",
      "        if nonce:",
      "            emit({'id': rid, 'ok': False, 'error': str(error)})",
      "",
    ].join("\n"),
  );
  const env = new PythonEnv("python3", script, directory, 2, process.env, 5_000);
  try {
    const opened = await Promise.all([env.open("alpha_010"), env.open("beta_010")]);
    assert.equal(opened[0].scenarioId, "alpha");
    assert.equal(opened[1].scenarioId, "beta");
    assert.notEqual(opened[0].sessionId, opened[1].sessionId);
    await Promise.all(
      opened.map((task) => env.exec(task.sessionId, "apis.supervisor.complete_task()")),
    );
    const closed = await Promise.all(opened.map((task) => env.close(task.sessionId)));
    assert.deepEqual(
      closed.map((score) => score.scenarioId),
      ["alpha", "beta"],
    );
    const taskIds = ["alpha_011", "beta_011", "gamma_002", "alpha_012"];
    const episodes = await Promise.all(
      taskIds.map((taskId) =>
        runEpisode({
          env,
          model: new FakeChatModel(() => "```python\napis.supervisor.complete_task()\n```"),
          taskId,
          arm: "baseline",
          split: "held-out",
          maxSteps: 2,
          messagesFor: async () => [{ role: "user", content: "go" }],
        }),
      ),
    );
    assert.deepEqual(
      episodes.map((episode) => [episode.taskId, episode.scenarioId, episode.incomplete, episode.error]),
      taskIds.map((taskId) => [taskId, taskId.slice(0, taskId.lastIndexOf("_")), false, null]),
    );
  } finally {
    await env.closeAll();
  }
});

test("sandbox profile denies the home directory and escapes paths", () => {
  const home = "/Users/person";
  const profile = sandboxProfile({
    appworldRoot: `${home}/appworld`,
    pythonRoots: ["/opt/homebrew/Cellar/python@3.12/3.12.1"],
    bridgePath: `/tmp/bridge "quote".py`,
    home,
    tempDir: "/private/var/folders/xx",
    writableRoots: [`${home}/appworld/experiments/outputs/loopiter-run-baseline`],
  });
  const output = "/Users/person/appworld/experiments/outputs/loopiter-run-baseline";
  assert.match(profile, /\(allow default\)\n\(deny file-write\*\)/);
  assert.match(profile, /\(deny file-read\* \(subpath "\/"\)\)/);
  assert.match(profile, /\(deny file-write\*/);
  assert.match(profile, /\(allow file-read\* file-map-executable \(literal "\/"\)\)/);
  assert.match(profile, /subpath "\/Users\/person"/);
  assert.match(profile, /subpath "\/Users\/person\/\.ssh"/);
  assert.match(profile, /allow file-read\* file-map-executable \(subpath "\/Users\/person\/appworld"\)/);
  assert.match(profile, /allow file-read\* file-map-executable \(subpath "\/opt\/homebrew\/Cellar\/python@3\.12\/3\.12\.1"\)/);
  assert.match(profile, /deny file-write\* \(subpath "\/opt\/homebrew\/Cellar\/python@3\.12\/3\.12\.1"\)/);
  assert.match(profile, /deny file-write\* \(subpath "\/Users\/person\/appworld\/data"\)/);
  const outputAllow = profile.lastIndexOf(`(allow file-read* file-write* (subpath "${output}"))`);
  const dataDeny = profile.lastIndexOf('(deny file-write* (subpath "/Users/person/appworld/data"))');
  const pythonDeny = profile.lastIndexOf(
    '(deny file-write* (subpath "/opt/homebrew/Cellar/python@3.12/3.12.1"))',
  );
  assert.ok(outputAllow >= 0 && dataDeny > outputAllow && pythonDeny > outputAllow);
  const pythonAllow = profile
    .split("\n")
    .find((line) => line.includes("Cellar/python") && line.includes("(allow"));
  assert.ok(pythonAllow && !pythonAllow.includes("file-write"));
  assert.match(profile, /bridge \\"quote\\"\.py/);
  const sysctlAllow = profile.indexOf("(allow sysctl-read)");
  const procargsDeny = profile.lastIndexOf("kern.procargs2");
  assert.ok(sysctlAllow >= 0 && procargsDeny > sysctlAllow);
  assert.equal(sbplString('a"b\\c'), '"a\\"b\\\\c"');
  assert.equal(
    sbplRegex("/tmp/a(b){c}+d?e|f.txt"),
    '(regex #"^/tmp/a\\(b\\)\\{c\\}\\+d\\?e\\|f\\.txt/.*")',
  );
});

test("experiment names stay unchanged by the output-path sanitizer", () => {
  const bridge = join(repoRoot(import.meta.url), "benchmarks/appworld/bridge.py");
  const cases: [string, string][] = [
    ["run/1", "baseline"],
    ["  spaced  ", "strong"],
    ["...", "icl"],
    ["a/b\\\\c", "playbook"],
    ["üñícode", "baseline"],
    ["x".repeat(300), "playbook"],
    ["---", "strong"],
    ["", "icl"],
  ];
  const names = cases.map(([runId, arm]) => experimentName(runId, arm));
  const unstable = `${"a".repeat(110)}!${"b".repeat(10)}`;
  const extra = ["a b", "---", experimentName(unstable, "baseline"), experimentName(unstable, "playbook")];
  const script = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('bridge', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "print(json.dumps([mod.sanitize_experiment_name(name) for name in json.loads(sys.argv[2])]))",
  ].join("\n");
  const ran = spawnSync("python3", ["-c", script, bridge, JSON.stringify([...names, ...extra])], {
    encoding: "utf8",
  });
  assert.equal(ran.status, 0, ran.stderr);
  const sanitized = JSON.parse(ran.stdout) as string[];
  assert.deepEqual(sanitized.slice(0, names.length), names);
  assert.deepEqual(
    sanitized.slice(names.length),
    extra.map((name) => sanitizeExperimentName(name)),
  );
  assert.notEqual(sanitizeExperimentName(experimentName(unstable, "baseline")), experimentName(unstable, "baseline"));
});

test("an unstable run id is rejected before the environment starts", async () => {
  const runId = `${"a".repeat(110)}!${"b".repeat(10)}`;
  const env = new FakeEnv(catalog());
  const reportDir = await mkdtemp(join(tmpdir(), "appworld-unstable-"));
  let started = false;
  env.split = async () => {
    started = true;
    throw new Error("environment was started");
  };
  await assert.rejects(
    () =>
      runArms({
        env,
        model: new FakeChatModel(() => "unused"),
        seed: 1,
        arms: ["baseline"],
        maxSteps: 1,
        concurrency: 1,
        demoTokenBudget: 100,
        reportDir,
        reactPromptText: "baseline instructions",
        prices: TEST_PRICES,
        runId,
      }),
    /stable output directory/,
  );
  assert.equal(started, false);
});

test("the resume fingerprint changes when the invocation changes", () => {
  const base = {
    arms: ["baseline"],
    seed: 1,
    lockSha256: "lock",
    maxSteps: 4,
    demoTokenBudget: 100,
    deployment: "deployment-a",
    prices: TEST_PRICES,
    hardCapUsd: "3",
    warnUsd: "1",
    maxOutputTokens: 128,
    reasoning: "low",
    promptSha256: "prompt",
    sandbox: true,
    source: "official" as const,
  };
  const legacy = sha256Text(
    JSON.stringify({
      arms: [...base.arms],
      seed: base.seed,
      lockSha256: base.lockSha256,
      maxSteps: base.maxSteps,
      demoTokenBudget: base.demoTokenBudget,
      deployment: base.deployment,
      prices: base.prices,
      hardCapUsd: base.hardCapUsd,
      warnUsd: base.warnUsd,
      maxOutputTokens: base.maxOutputTokens,
      reasoning: base.reasoning,
      promptSha256: base.promptSha256,
      sandbox: base.sandbox,
    }),
  );
  const first = fingerprintOf(base);
  assert.equal(first, legacy);
  for (const patch of [
    { deployment: "deployment-b" },
    { hardCapUsd: "4" },
    { warnUsd: "2" },
    { maxOutputTokens: 256 },
    { droppedOutputTokens: 32 },
    { reasoning: "high" },
    { sandbox: false },
    { source: "test_challenge" as const },
    { playbookSeed: "strong", playbookSeedHash: "seeded" },
  ]) {
    assert.notEqual(fingerprintOf({ ...base, ...patch }), first);
  }
  assert.equal(fingerprintOf(base), first);
  const dual = { ...base, playbookPrices: { ...TEST_PRICES, inputUsdPerMillion: 5 } };
  assert.notEqual(fingerprintOf(dual), fingerprintOf({ ...dual, playbookPrices: TEST_PRICES }));
  assert.notEqual(fingerprintOf(dual), fingerprintOf({ ...dual, prices: dual.playbookPrices }));
  assert.throws(
    () => resolveSandbox({ platform: "linux", noSandbox: false, sandboxExec: false }),
    /--no-sandbox/,
  );
  assert.equal(resolveSandbox({ platform: "darwin", noSandbox: false, sandboxExec: true }).enabled, true);
});

test("round train schedules are validated and later rounds prefer fresh scenarios", () => {
  assert.equal(parseRounds(undefined), 1);
  assert.equal(parseRoundTrainSchedule(undefined, 1), undefined);
  assert.throws(() => parseRounds("0"), /--rounds/);
  assert.throws(() => parseRounds("1.5"), /--rounds/);
  assert.throws(() => parseRoundTrainSchedule("30", 1), /--train-scenarios/);
  assert.throws(() => parseRoundTrainSchedule(undefined, 3), /required/);
  assert.throws(() => parseRoundTrainSchedule("30,20", 3), /3 positive integers/);
  assert.throws(() => parseRoundTrainSchedule("30,,10", 3), /3 positive integers/);
  assert.throws(() => parseRoundTrainSchedule("30,0,10", 3), /positive integer/);
  assert.throws(() => parseRoundTrainSchedule("30,-2,10", 3), /positive integer/);
  assert.deepEqual(parseRoundTrainSchedule("30, 20, 10", 3), [30, 20, 10]);
  assert.throws(
    () => assertRoundRequest(3, [1, 1, 1], true, ["baseline", "playbook"]),
    /cannot be resumed/,
  );
  assert.throws(() => assertRoundRequest(2, [1, 1], false, ["baseline"]), /playbook arm/);

  const pool = ["a_1", "a_2", "b_1", "c_1", "d_1", "e_1"];
  const fresh = assignRoundTrain(pool, [2, 2, 1]);
  assert.deepEqual(fresh.map((round) => round.scenarios), [
    ["a", "b"],
    ["c", "d"],
    ["e"],
  ]);
  assert.deepEqual(fresh.map((round) => round.scenarios.length), [2, 2, 1]);
  assert.deepEqual(fresh[0]?.taskIds, ["a_1", "a_2", "b_1"]);
  const seen = new Set<string>();
  for (const round of fresh) {
    assert.equal(round.reused.length, 0);
    for (const scenario of round.scenarios) {
      assert.equal(seen.has(scenario), false);
      seen.add(scenario);
    }
  }
  const reused = assignRoundTrain(pool, [3, 3]);
  assert.deepEqual(reused[0]?.scenarios, ["a", "b", "c"]);
  assert.deepEqual(reused[1]?.scenarios, ["d", "e", "a"]);
  assert.deepEqual(reused[1]?.reused, ["a"]);
  assert.throws(() => assignRoundTrain(pool, [6, 1]), /seeded pool has 5/);
  const blocked = new Set(["a", "b", "c", "d", "e"]);
  for (const id of ["v_1", "u_1", "h_1"]) assert.equal(blocked.has(scenarioId(id)), false);
});

test("one playbook round keeps the single-cycle report", async () => {
  const shared = {
    seed: 1,
    arms: ["baseline", "playbook"] as const,
    maxSteps: 1,
    concurrency: 1,
    demoTokenBudget: 100,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
    runId: "round-default",
  };
  const plainDir = await mkdtemp(join(tmpdir(), "appworld-rounds-plain-"));
  const explicitDir = await mkdtemp(join(tmpdir(), "appworld-rounds-one-"));
  const plain = await runArms({
    ...shared,
    env: new FakeEnv(catalog()),
    model: bulletModel(true),
    reportDir: plainDir,
  });
  const explicit = await runArms({
    ...shared,
    env: new FakeEnv(catalog()),
    model: bulletModel(true),
    reportDir: explicitDir,
    rounds: 1,
  });
  assert.equal(explicit.report.playbook?.state, plain.report.playbook?.state);
  assert.equal(explicit.report.playbook?.reason, plain.report.playbook?.reason);
  assert.equal(explicit.report.playbook?.servedBaseline, plain.report.playbook?.servedBaseline);
  assert.equal(explicit.report.playbook?.bulletCount, plain.report.playbook?.bulletCount);
  assert.equal(explicit.report.playbook?.servedBaseline, false);
  assert.equal("rounds" in (plain.report.playbook ?? {}), false);
  assert.equal("rounds" in (explicit.report.playbook ?? {}), false);
  assert.equal(explicit.report.arms.length, plain.report.arms.length);
  const plainEpisodes = await readEpisodes(join(plainDir, "episodes.jsonl"));
  const explicitEpisodes = await readEpisodes(join(explicitDir, "episodes.jsonl"));
  assert.equal(explicitEpisodes.length, plainEpisodes.length);
  const once = estimatePlan({ seedCount: 1, arms: ["baseline", "strong", "icl", "playbook"] });
  const named = estimatePlan({ seedCount: 1, arms: ["baseline", "strong", "icl", "playbook"], rounds: 1 });
  assert.equal(once.episodeCount, 304);
  assert.equal(named.episodeCount, once.episodeCount);
  assert.equal(named.reflectorCalls, once.reflectorCalls);
  assert.equal(named.episodes.generator, once.episodes.generator);
  assert.equal(renderEstimate({ plan: once, prices: TEST_PRICES, maxSteps: 50, deployment: "deployment-under-test" }).includes("Playbook rounds"), false);
});

test("three playbook rounds use disjoint train scenarios and keep only accepted bullets", async () => {
  const secret = "round-secret-value";
  const sizes = { train: 3, validation: 6, audit: 6, heldOut: 1 };
  const ids = [
    ...Array.from({ length: 3 }, (_, index) => `t${index}_1`),
    ...Array.from({ length: 6 }, (_, index) => `v${index}_1`),
    ...Array.from({ length: 6 }, (_, index) => `a${index}_1`),
    "h0_1",
  ];
  const plan = planChallengeSplits(ids, 1, sizes);
  const validationMiss = plan.validation[plan.validation.length - 1] ?? "";
  const auditMiss = plan.audit[plan.audit.length - 1] ?? "";
  const directory = await mkdtemp(join(tmpdir(), "appworld-rounds-"));
  const model = new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the curator")) {
      if (blob.includes("Do not repeat"))
        return JSON.stringify({ operations: [{ type: "ADD", section: "lessons", text: "lesson-worse" }] });
      if (blob.includes("lesson-one"))
        return JSON.stringify({ operations: [{ type: "ADD", section: "lessons", text: "lesson-bad" }] });
      return JSON.stringify({ operations: [{ type: "ADD", section: "lessons", text: "lesson-one" }] });
    }
    if (blob.includes("You are the reflector")) return "Keep the useful step.";
    if (blob.includes("lesson-bad") || blob.includes("lesson-worse")) return "```python\nprint(1)\n```";
    if (blob.includes("lesson-one")) {
      if (blob.includes(validationMiss) || blob.includes(auditMiss)) return "```python\nprint(1)\n```";
      return "```python\napis.supervisor.complete_task()\n```";
    }
    return `\`\`\`python\nprint("${secret}")\n\`\`\``;
  });
  const result = await runArms({
    env: new FakeEnv(
      catalog(),
      (taskId) => ({ instruction: taskId, successOnComplete: true }),
      undefined,
      "test_challenge",
      ids,
    ),
    model,
    seed: 1,
    source: "test_challenge",
    challengeSizes: sizes,
    arms: ["baseline", "playbook"],
    maxSteps: 1,
    concurrency: 1,
    demoTokenBudget: 100,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
    rounds: 3,
    roundTrainScenarios: [1, 1, 1],
    secrets: [secret],
    runId: "rounds-three",
  });
  assert.equal(result.report.complete, true);
  assert.equal(result.stopped, false);
  const rounds = result.report.playbook?.rounds ?? [];
  assert.equal(rounds.length, 3);
  assert.deepEqual(rounds.map((round) => round.trainCount), [1, 1, 1]);
  assert.deepEqual(rounds.map((round) => round.verdict), ["accepted", "rejected", "rejected"]);
  assert.equal(rounds[0]?.gate, "accepted");
  assert.notEqual(rounds[1]?.gate, "accepted");
  assert.equal(rounds.every((round) => round.stopReason === "rounds_complete"), true);
  const scenarios = rounds.flatMap((round) => round.scenarios);
  assert.equal(new Set(scenarios).size, 3);
  const assigned = assignRoundTrain(plan.optimization, [1, 1, 1]);
  assert.deepEqual(scenarios, assigned.flatMap((round) => round.scenarios));
  const blocked = new Set([...plan.validation, ...plan.audit, ...plan.heldOut].map((id) => scenarioId(id)));
  for (const scenario of scenarios) assert.equal(blocked.has(scenario), false);
  assert.equal(result.report.playbook?.bulletCount, 1);
  assert.equal(result.report.playbook?.servedBaseline, false);
  const decision = JSON.parse(await readFile(join(directory, "playbook-decision.json"), "utf8")) as {
    rounds?: { verdict: string }[];
    audit: { paired: unknown[] } | null;
  };
  assert.equal(decision.rounds?.length, 3);
  assert.ok(decision.audit);
  const heldOut = result.report.arms.find((arm) => arm.arm === "playbook");
  assert.equal(heldOut?.tasks, 1);
  const stored = await readFile(join(directory, "episodes.jsonl"), "utf8");
  assert.equal(stored.includes(secret), false);
  assert.equal(JSON.stringify(result.report).includes(secret), false);
  const candidate = JSON.parse(await readFile(join(directory, "playbook-candidate.json"), "utf8")) as {
    bullets: { text: string }[];
  };
  assert.deepEqual(candidate.bullets.map((bullet) => bullet.text), ["lesson-one"]);
});

test("the spend ledger stops a multi-round session before later rounds", async () => {
  const sizes = { train: 3, validation: 1, audit: 1, heldOut: 1 };
  const ids = ["t0_1", "t1_1", "t2_1", "v0_1", "a0_1", "h0_1"];
  const directory = await mkdtemp(join(tmpdir(), "appworld-rounds-cap-"));
  const ledger = await LiveLedger.open(
    join(directory, "ledger.json"),
    { totalMicroUsd: 50_000_000, invocationMicroUsd: 50_000_000, warnMicroUsd: 50_000_000 },
    TEST_PRICES,
  );
  const inner = new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the curator")) return "{\"operations\":[]}";
    if (blob.includes("You are the reflector")) return "No change.";
    return "```python\nprint(1)\n```";
  });
  const model = new BudgetedModel(inner, ledger, {
    maxOutputTokens: 32,
    maxTokensPerMinute: 0,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: [KEY],
  });
  const original = ledger.allow.bind(ledger);
  let remaining = 4;
  ledger.allow = (tokens, stopAtWarn) => {
    if (remaining <= 0) {
      ledger.stopReason = "total_cap";
      return false;
    }
    const allowed = original(tokens, stopAtWarn);
    if (allowed) remaining -= 1;
    return allowed;
  };
  const result = await runArms({
    env: new FakeEnv(catalog(), undefined, undefined, "test_challenge", ids),
    model,
    seed: 1,
    source: "test_challenge",
    challengeSizes: sizes,
    arms: ["baseline", "playbook"],
    maxSteps: 1,
    concurrency: 1,
    demoTokenBudget: 100,
    reportDir: directory,
    reactPromptText: "baseline instructions",
    perCallTokens: 8_000,
    prices: TEST_PRICES,
    rounds: 3,
    roundTrainScenarios: [1, 1, 1],
    runId: "rounds-cap",
  });
  assert.equal(result.stopped, true);
  assert.equal(result.report.complete, false);
  assert.equal(result.report.stopped?.reason, "total_cap");
  const rounds = result.report.playbook?.rounds ?? [];
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0]?.verdict, "no_op");
  assert.equal(rounds[0]?.trainCount, 1);
  assert.equal(rounds[0]?.stopReason, "total_cap");
  assert.equal(result.report.playbook?.state, "failed");
  assert.equal(inner.calls.length, 4);
  const stored = await readFile(join(directory, "episodes.jsonl"), "utf8");
  assert.equal(stored.includes(KEY), false);
});

test("playbook estimate scales with rounds and the train schedule", () => {
  const single = estimatePlan({ seedCount: 1, arms: ["baseline", "playbook"] });
  const triple = estimatePlan({
    seedCount: 1,
    arms: ["baseline", "playbook"],
    rounds: 3,
    roundTrainTasks: [90, 60, 30],
  });
  assert.equal(triple.episodes.generator, 180);
  assert.equal(triple.episodes.generator, single.episodes.generator * 6);
  assert.equal(triple.reflectorCalls, 3);
  assert.equal(triple.curatorCalls, 3);
  assert.equal(triple.episodes.validationPlaybook, single.episodes.validationPlaybook * 3);
  assert.equal(triple.episodes.validationBaseline, single.episodes.validationBaseline);
  assert.equal(triple.episodes.auditPlaybook, single.episodes.auditPlaybook);
  assert.equal(triple.episodes.auditBaseline, single.episodes.auditBaseline);
  assert.equal(triple.episodes.playbookHeldOut, single.episodes.playbookHeldOut);
  assert.equal(triple.episodeCount > single.episodeCount, true);
  const text = renderEstimate({
    plan: triple,
    prices: TEST_PRICES,
    maxSteps: 8,
    deployment: "deployment-under-test",
  });
  assert.match(text, /Playbook rounds: 3/);
  assert.match(text, /Train tasks by round: 90, 60, 30/);
  assert.throws(() => estimatePlan({ seedCount: 1, arms: ["playbook"], rounds: 2, roundTrainTasks: [4] }), /one count per round/);
  const root = repoRoot(import.meta.url);
  const estimate = spawnSync(
    process.execPath,
    [
      "dist/benchmarks/appworld/run.js",
      "--estimate",
      "--seeds",
      "1",
      "--source",
      "test_challenge",
      "--arms",
      "baseline,playbook",
      "--rounds",
      "3",
      "--round-train-scenarios",
      "30,20,10",
    ],
    { cwd: root, encoding: "utf8", env: { ...process.env, ...PRICE_ENV } },
  );
  assert.equal(estimate.status, 0, estimate.stderr);
  assert.match(estimate.stdout, /Playbook rounds: 3/);
  assert.match(estimate.stdout, /Train tasks by round: 90, 60, 30/);
  assert.match(estimate.stdout, /Reflector calls: 3/);
  assert.match(estimate.stdout, /Curator calls: 3/);
  assert.match(estimate.stdout, /No provider calls were made/);
  const invalid = spawnSync(
    process.execPath,
    [
      "dist/benchmarks/appworld/run.js",
      "--estimate",
      "--seeds",
      "1",
      "--arms",
      "baseline,playbook",
      "--rounds",
      "3",
      "--round-train-scenarios",
      "30,20",
    ],
    { cwd: root, encoding: "utf8", env: { ...process.env, ...PRICE_ENV } },
  );
  assert.notEqual(invalid.status, 0);
  assert.match(`${invalid.stdout}${invalid.stderr}`, /3 positive integers/);
  const oneRound = spawnSync(
    process.execPath,
    [
      "dist/benchmarks/appworld/run.js",
      "--estimate",
      "--seeds",
      "1",
      "--arms",
      "playbook,baseline",
      "--rounds",
      "1",
      "--round-train-scenarios",
      "30",
    ],
    { cwd: root, encoding: "utf8", env: { ...process.env, ...PRICE_ENV } },
  );
  assert.notEqual(oneRound.status, 0);
  assert.match(`${oneRound.stdout}${oneRound.stderr}`, /--train-scenarios/);
  const official = spawnSync(
    process.execPath,
    [
      "dist/benchmarks/appworld/run.js",
      "--estimate",
      "--seeds",
      "1",
      "--arms",
      "baseline,playbook",
      "--rounds",
      "2",
      "--round-train-scenarios",
      "2,1",
    ],
    { cwd: root, encoding: "utf8", env: { ...process.env, ...PRICE_ENV } },
  );
  assert.notEqual(official.status, 0);
  assert.match(`${official.stdout}${official.stderr}`, /requires --source test_challenge/);
});

test("a train schedule larger than the pool is refused before any episode", async () => {
  const model = new FakeChatModel(() => "```python\nprint(1)\n```");
  const directory = await mkdtemp(join(tmpdir(), "appworld-rounds-pool-"));
  await assert.rejects(
    () =>
      runArms({
        env: new FakeEnv(catalog()),
        model,
        seed: 1,
        arms: ["baseline", "playbook"],
        maxSteps: 1,
        concurrency: 1,
        demoTokenBudget: 100,
        reportDir: directory,
        reactPromptText: "baseline instructions",
        prices: TEST_PRICES,
        rounds: 2,
        roundTrainScenarios: [2, 1],
      }),
    /seeded pool has 1/,
  );
  assert.equal(model.calls.length, 0);
});

async function speak(
  bridge: string,
  requests: readonly Record<string, unknown>[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ proto: string; stdout: string }> {
  const nonce = "nonce-test-value";
  const child: ChildProcess = spawn("python3", [bridge], {
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    env: { ...env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  const proto = child.stdio[3];
  if (!child.stdin || !child.stdout || !proto || !("on" in proto))
    throw new Error("bridge pipes were not created");
  let protoText = "";
  let stdout = "";
  (proto as Readable).setEncoding("utf8");
  child.stdout.setEncoding("utf8");
  proto.on("data", (chunk: string) => {
    protoText += chunk;
  });
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stdin.write(`${JSON.stringify({ id: 0, op: "auth", nonce })}\n`);
  for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  child.stdin.end();
  const status = await new Promise<number>((resolve) => {
    child.once("exit", (code) => resolve(code ?? 1));
  });
  assert.equal(status, 0);
  return { proto: protoText, stdout };
}

test("model reservations reconcile retries and cached input against their originating cards", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "appworld-cards-")), "ledger.json");
  const caps = { totalMicroUsd: 100000, invocationMicroUsd: 100000, warnMicroUsd: 100000 };
  const ledger = await LiveLedger.open(path, caps, TEST_PRICES);
  const rates = { inputUsdPerMillion: 5, cachedInputUsdPerMillion: 2, outputUsdPerMillion: 7 };
  const messages = [{ role: "user" as const, content: "hello" }];
  const options = { maxOutputTokens: 16, maxRequestsPerMinute: 0, maxTokensPerMinute: 0,
    stopAtWarn: false, secrets: [], sleep: async () => {} };
  const agent = new BudgetedModel(new FakeChatModel(() => "ok"), ledger, options);
  let attempts = 0;
  const inner = new AzureChatModel({
    endpoint: "https://example.invalid/", apiKey: KEY, deployment: "fixture", apiVersion: "v1",
    maxOutputTokens: 16, timeoutMs: 1000,
    fetch: async () => {
      attempts++;
      if (attempts === 1) return new Response("", { status: 500 });
      if (attempts === 2) return new Response("", { status: 429 });
      return Response.json({
        output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 20, output_tokens: 10, input_tokens_details: { cached_tokens: 4 } },
      });
    },
  });
  try {
    const playbook = new BudgetedModel(inner, ledger, { ...options, rateCard: { id: "playbook", prices: rates } });
    await Promise.all([agent.complete(messages), playbook.complete(messages)]);
    const usage = { input: 20, output: 10, cached: 4 };
    const expected = { agent: liveCostMicroUsd(usage, TEST_PRICES),
      playbook: liveCostMicroUsd(usage, rates) + ledger.worstMicro(worstCaseUse(messages, 16), rates) };
    assert.deepEqual(ledger.invocationByCard, expected);
    assert.equal(ledger.totalMicroUsd, expected.agent + expected.playbook);
    assert.equal(ledger.attempts, 4);
    assert.equal(ledger.rejectedAttempts, 1);
    const restored = await LiveLedger.open(path, caps, TEST_PRICES);
    assert.deepEqual(restored.byCardMicroUsd, expected);
  } finally {
    await inner.close();
  }
});

test("concurrent models share one cap while holding differently priced reservations", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "appworld-cap-cards-")), "ledger.json");
  const rates = { inputUsdPerMillion: 4, cachedInputUsdPerMillion: 2, outputUsdPerMillion: 8 };
  const messages = [{ role: "user" as const, content: "hello" }];
  const worst = worstCaseUse(messages, 8);
  const limit = liveCostMicroUsd(worst, rates);
  const ledger = await LiveLedger.open(path, { totalMicroUsd: limit, invocationMicroUsd: limit,
    warnMicroUsd: limit }, TEST_PRICES);
  const options = { maxOutputTokens: 8, maxRequestsPerMinute: 0, maxTokensPerMinute: 0,
    stopAtWarn: false, secrets: [] };
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const sending = new Promise<void>((resolve) => { started = resolve; });
  const playbook = new BudgetedModel({ async complete() {
    started();
    await wait;
    return { text: "ok", inputTokens: 3, cachedInputTokens: 2, outputTokens: 1, reasoningTokens: 0 };
  } }, ledger, { ...options, rateCard: { id: "playbook", prices: rates } });
  const agent = new BudgetedModel(new FakeChatModel(() => "ok"), ledger, options);
  const pending = playbook.complete(messages);
  await sending;
  try {
    assert.equal(ledger.totalMicroUsd, limit);
    await assert.rejects(agent.complete(messages), CapStop);
  } finally {
    release();
    await pending;
  }
  assert.deepEqual(ledger.byCardMicroUsd, { agent: 0, playbook: 16 });
});

test("playbook price triplet uses the agent price validation rules", () => {
  const key = "LOOPITER_BENCH_PLAYBOOK_PRICE_";
  const rates = { [key + "INPUT_PER_1M"]: "3", [key + "CACHED_INPUT_PER_1M"]: "0", [key + "OUTPUT_PER_1M"]: "6" };
  assert.equal(playbookPricesFromEnv({}), undefined);
  assert.throws(() => playbookPricesFromEnv({ [key + "INPUT_PER_1M"]: "1" }), /Missing/);
  assert.throws(() => playbookPricesFromEnv({ ...rates, [key + "OUTPUT_PER_1M"]: "0" }), /greater than zero/);
  const parsed = playbookPricesFromEnv(rates);
  assert.deepEqual(parsed, { inputUsdPerMillion: 3, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 6 });
  assert.doesNotThrow(() => assertPlaybookModelRateCard("A", "B", false, parsed));
  assert.throws(() => assertPlaybookModelRateCard("A", "B", true, parsed), /either/);
});
