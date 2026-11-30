import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateChange } from "../../src/improvement-evidence.js";
import { LiveLedger } from "../kb-qa/live.js";
import { PROMPT_CAP } from "../public/constants.js";
import { repoRoot } from "../public/paths.js";
import {
  AUDIT_COUNT,
  FORBIDDEN_SPLIT,
  HELD_OUT_COUNT,
  OPTIMIZATION_COUNT,
  PLAYBOOK_BULLETS_MAX,
  VALIDATION_COUNT,
  assertAllowedSplit,
  type AllowedSplit,
} from "./constants.js";
import { FakeEnv } from "./env.js";
import { estimatePlan, renderEstimate } from "./estimate.js";
import { extractPython } from "./messages.js";
import type { ChatMessage } from "./messages.js";
import {
  AzureChatModel,
  BudgetedModel,
  FakeChatModel,
  azureResponsesUrl,
  pricesFromEnv,
  secretValues,
  usdToMicro,
} from "./model.js";
import { decodeBullets, encodeBullets, playbookPolicy } from "./playbook.js";
import { runEpisode } from "./react.js";
import { parseArms, runArms } from "./run.js";
import { ensureHeldOutLock, heldOutLock, planSplits, splitDev } from "./splits.js";

const KEY = "super-secret-key-value";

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
      return accept ? JSON.stringify(["Always paginate list calls."]) : "[]";
    if (blob.includes("You are the reflector")) return "Paginate list endpoints.";
    if (blob.includes("Always paginate list calls."))
      return "```python\napis.supervisor.complete_task()\n```";
    return "```python\nprint(1)\n```";
  });
}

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
    invocationMicroUsd: 1,
    warnMicroUsd: 1,
  }, pricesFromEnv({}, false));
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

test("a playbook bullet is not bound by the prompt cap", () => {
  const policy = playbookPolicy({ perCallTokens: 8_000, maxSteps: 1 });
  const bullet = "y".repeat(PROMPT_CAP + 32);
  const change = encodeBullets([bullet]);
  assert.ok([...change.bullets].length > PROMPT_CAP);
  assert.ok([...change.bullets].length <= PLAYBOOK_BULLETS_MAX);
  validateChange(change, policy.changeSchema);
  assert.equal(policy.objective.minimumImprovement, 0.05);
  assert.equal(policy.objective.acceptance, "confidence");
  assert.deepEqual(decodeBullets(change), [bullet]);
});

test("the challenge split and the gepa arm are refused", () => {
  assert.throws(() => assertAllowedSplit(FORBIDDEN_SPLIT), /challenge/);
  assert.throws(() => parseArms("baseline,gepa"), /extension point/);
  assert.deepEqual(parseArms("playbook,baseline,strong"), ["baseline", "strong", "playbook"]);
});

test("the bridge refuses the challenge split without importing AppWorld", () => {
  const bridge = join(repoRoot(import.meta.url), "benchmarks/appworld/bridge.py");
  const compiled = spawnSync("python3", ["-m", "py_compile", bridge], {
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(compiled.status, 0, compiled.stderr);
  const input = `${JSON.stringify({ id: 1, op: "ping" })}\n${JSON.stringify({ id: 2, op: "split", name: FORBIDDEN_SPLIT })}\n`;
  const child = spawnSync("python3", [bridge], {
    input,
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /"pong": true/);
  assert.match(child.stdout, /challenge split/);
  assert.equal(child.stdout.includes("appworld"), false);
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
  }, pricesFromEnv({}, false));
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
      env: { ...process.env, AZURE_OPENAI_API_KEY: KEY },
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
    prices: pricesFromEnv({}, false),
    maxSteps: 50,
    deployment: "deployment-under-test",
  });
  assert.match(text, /low:/);
  assert.match(text, /likely:/);
  assert.match(text, /high:/);
});
