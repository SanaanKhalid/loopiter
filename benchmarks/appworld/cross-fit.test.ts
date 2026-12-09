import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LiveLedger } from "../kb-qa/live.js";
import { repoRoot } from "../public/paths.js";
import { scenarioClusterReport, scenarioKey } from "./cluster.js";
import { runCrossFit } from "./cross-fit.js";
import { FakeEnv } from "./env.js";
import { BudgetedModel, FakeChatModel, pricesFromEnv } from "./model.js";
import { appendEpisode, readEpisodes } from "./report.js";
import { assertPlaybookModelRateCard } from "./run.js";
import { splitScenarioFolds } from "./splits.js";

const tasks = ["alpha_1", "alpha_2", "beta_1", "beta_2"];

test("scenario folds stay inside one scenario and a cluster bootstrap is seeded", () => {
  const [left, right] = splitScenarioFolds(tasks, 3);
  const leftScenarios = new Set(left.map(scenarioKey));
  const rightScenarios = new Set(right.map(scenarioKey));
  for (const scenario of leftScenarios) assert.equal(rightScenarios.has(scenario), false);
  assert.equal(left.length + right.length, tasks.length);
  const report = scenarioClusterReport(
    [
      { scenarioId: "alpha", baseline: 0, candidate: 1, baselineSteps: 4, candidateSteps: 2 },
      { scenarioId: "alpha", baseline: 0, candidate: 1, baselineSteps: 4, candidateSteps: 2 },
      { scenarioId: "beta", baseline: 1, candidate: 1, baselineSteps: 3, candidateSteps: 3 },
    ],
    { samples: 200, seed: 3 },
  );
  assert.ok(report);
  assert.equal(report.scenarios, 2);
  assert.equal(report.delta.samples, 200);
  assert.equal(report.delta.seed, 3);
  assert.equal(report.delta.confidence, 0.95);
  assert.equal(report.mcnemar.method, "exact-binomial");
  assert.ok(report.stepRatio !== null && report.stepRatio < 1);
  const again = scenarioClusterReport(
    [
      { scenarioId: "alpha", baseline: 0, candidate: 1, baselineSteps: 4, candidateSteps: 2 },
      { scenarioId: "alpha", baseline: 0, candidate: 1, baselineSteps: 4, candidateSteps: 2 },
      { scenarioId: "beta", baseline: 1, candidate: 1, baselineSteps: 3, candidateSteps: 3 },
    ],
    { samples: 200, seed: 3 },
  );
  assert.deepEqual(again?.delta, report.delta);
});

test("cross-fit learns from the other fold and writes the report under the report directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-cross-fit-"));
  const env = new FakeEnv({
    train: tasks,
    dev: ["gamma_1"],
    test_normal: ["delta_1"],
  });
  const model = new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the reflector")) {
      return JSON.stringify({
        tasks: [
          {
            taskId: "alpha_1",
            error: "The list call stopped after one page.",
            rootCause: "The next page was not requested.",
            correctApproach: "Request the next page until a page comes back empty.",
            keyInsight: "List calls are paginated.",
            bullets: [],
          },
        ],
      });
    }
    if (blob.includes("You are the curator")) {
      return JSON.stringify({
        operations: [
          { type: "ADD", section: "lists", text: "Page through list endpoints until a page comes back empty." },
          {
            type: "ADD",
            section: "finish",
            text: "Only pass an answer to complete_task when the task expects one.",
          },
          { type: "ADD", section: "notes", text: "Task face123 should be retried." },
        ],
      });
    }
    if (blob.includes("Playbook:")) return "```python\napis.supervisor.complete_task()\n```";
    return "```python\nprint(1)\n```";
  });
  const episodesPath = join(directory, "episodes.jsonl");
  const report = await runCrossFit({
    env,
    model,
    taskIds: tasks,
    seed: 2,
    maxSteps: 2,
    concurrency: 1,
    baselineRepeats: 1,
    systemRepeats: 1,
    userRepeats: 1,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    reportDir: directory,
    runId: "cross",
    secrets: [],
    onEpisode: (episode) => appendEpisode(episodesPath, episode),
  });
  assert.equal(report.folds.length, 2);
  assert.equal(report.complete, true);
  const train = new Set(report.folds[0]?.trainTasks);
  for (const id of report.folds[0]?.evalTasks ?? []) assert.equal(train.has(id), false);
  const kept = report.folds[0]?.bullets.map((bullet) => bullet.text) ?? [];
  assert.deepEqual(kept, ["Page through list endpoints until a page comes back empty."]);
  assert.ok((report.folds[0]?.dropped.length ?? 0) >= 2);
  assert.ok(report.folds[0]?.shadow.reason);
  assert.ok(report.folds[0]?.stepGuard);
  assert.ok(report.folds[0]?.scenarioCluster);
  const written = JSON.parse(await readFile(join(directory, "report.json"), "utf8")) as { mode: string };
  assert.equal(written.mode, "cross-fit");
  const rows = await readEpisodes(episodesPath);
  assert.ok(rows.some((row) => row.arm === "baseline"));
  assert.ok(rows.some((row) => row.arm === "playbook" && row.split === "held-out"));
  const userRows = rows.filter((row) => row.candidateHash.startsWith("user:"));
  assert.ok(userRows.length > 0);
});

test("a ledger cap during a held-out fold stops the report before it is marked complete", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-cross-fit-cap-"));
  const ledger = await LiveLedger.open(
    join(directory, "ledger.json"),
    { totalMicroUsd: 50_000_000, invocationMicroUsd: 50_000_000, warnMicroUsd: 50_000_000 },
    pricesFromEnv({
      LOOPITER_BENCH_PRICE_INPUT_PER_1M: "1",
      LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M: "0",
      LOOPITER_BENCH_PRICE_OUTPUT_PER_1M: "2",
    }),
  );
  const inner = new FakeChatModel(() => "```python\nprint(1)\n```");
  const model = new BudgetedModel(inner, ledger, {
    maxOutputTokens: 32,
    maxTokensPerMinute: 0,
    maxRequestsPerMinute: 0,
    stopAtWarn: false,
    secrets: [],
  });
  const original = ledger.allow.bind(ledger);
  let remaining = 6;
  ledger.allow = (tokens, stopAtWarn) => {
    if (remaining <= 0) {
      ledger.stopReason = "total_cap";
      return false;
    }
    const allowed = original(tokens, stopAtWarn);
    if (allowed) remaining -= 1;
    return allowed;
  };
  const episodesPath = join(directory, "episodes.jsonl");
  const report = await runCrossFit({
    env: new FakeEnv({ train: tasks, dev: ["gamma_1"], test_normal: ["delta_1"] }),
    model,
    taskIds: tasks,
    seed: 2,
    maxSteps: 1,
    concurrency: 1,
    baselineRepeats: 1,
    systemRepeats: 1,
    userRepeats: 0,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    reportDir: directory,
    runId: "cap",
    secrets: [],
    onEpisode: (episode) => appendEpisode(episodesPath, episode),
  });
  assert.equal(report.complete, false);
  assert.equal(report.stopped?.reason, "total_cap");
  assert.equal(report.folds.length, 0);
  const written = JSON.parse(await readFile(join(directory, "report.json"), "utf8")) as {
    complete: boolean;
    stopped: { reason: string } | null;
  };
  assert.equal(written.complete, false);
  assert.equal(written.stopped?.reason, "total_cap");
  const rows = await readEpisodes(episodesPath);
  assert.ok(rows.length > 0);
  assert.equal(rows.some((row) => row.stopReason === "cap"), true);
  assert.equal(rows.filter((row) => row.arm === "playbook").length, 1);
  const ledgerText = await readFile(join(directory, "ledger.json"), "utf8");
  assert.ok(ledgerText.length > 0);
});

test("an interrupt during a held-out fold leaves the report incomplete", async () => {
  const directory = await mkdtemp(join(tmpdir(), "appworld-cross-fit-stop-"));
  const controller = new AbortController();
  const model = new FakeChatModel((messages) => {
    const blob = messages.map((message) => message.content).join("\n");
    if (blob.includes("You are the curator")) {
      controller.abort();
      return JSON.stringify({ operations: [] });
    }
    return "```python\nprint(1)\n```";
  });
  const episodesPath = join(directory, "episodes.jsonl");
  const report = await runCrossFit({
    env: new FakeEnv({ train: tasks, dev: ["gamma_1"], test_normal: ["delta_1"] }),
    model,
    taskIds: tasks,
    seed: 2,
    maxSteps: 1,
    concurrency: 1,
    baselineRepeats: 1,
    systemRepeats: 1,
    userRepeats: 0,
    baselineMessages: async () => [{ role: "user", content: "baseline" }],
    reportDir: directory,
    runId: "stop",
    secrets: [],
    signal: controller.signal,
    onEpisode: (episode) => appendEpisode(episodesPath, episode),
  });
  assert.equal(report.complete, false);
  assert.equal(report.stopped?.reason, "interrupted");
  assert.equal(report.folds.length, 0);
  const rows = await readEpisodes(episodesPath);
  assert.ok(rows.some((row) => row.arm === "baseline"));
  assert.equal(rows.some((row) => row.stopReason === "interrupted"), true);
});

test("a different playbook model needs an explicit same-rate-card acknowledgement", () => {
  assert.throws(
    () => assertPlaybookModelRateCard("agent-deployment", "other-deployment", false),
    /same-rate-card/,
  );
  assert.doesNotThrow(() =>
    assertPlaybookModelRateCard("agent-deployment", "other-deployment", true),
  );
  assert.doesNotThrow(() => assertPlaybookModelRateCard("agent-deployment", "agent-deployment", false));
  const root = repoRoot(import.meta.url);
  const prices = {
    LOOPITER_BENCH_PRICE_INPUT_PER_1M: "1",
    LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M: "0",
    LOOPITER_BENCH_PRICE_OUTPUT_PER_1M: "2",
  };
  const refused = spawnSync(
    process.execPath,
    [
      "dist/benchmarks/appworld/run.js",
      "--estimate",
      "--seeds",
      "1",
      "--deployment",
      "agent-deployment",
      "--playbook-model",
      "other-deployment",
    ],
    { cwd: root, encoding: "utf8", env: { ...process.env, ...prices } },
  );
  assert.notEqual(refused.status, 0);
  assert.match(`${refused.stdout}${refused.stderr}`, /playbook-model-same-rate-card/);
  const acknowledged = spawnSync(
    process.execPath,
    [
      "dist/benchmarks/appworld/run.js",
      "--estimate",
      "--seeds",
      "1",
      "--deployment",
      "agent-deployment",
      "--playbook-model",
      "other-deployment",
      "--playbook-model-same-rate-card",
    ],
    { cwd: root, encoding: "utf8", env: { ...process.env, ...prices } },
  );
  assert.equal(acknowledged.status, 0, acknowledged.stderr);
  assert.match(acknowledged.stdout, /No provider calls were made/);
});
