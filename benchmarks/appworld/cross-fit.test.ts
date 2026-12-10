import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LiveLedger } from "../kb-qa/live.js";
import { repoRoot } from "../public/paths.js";
import { scenarioClusterReport, scenarioKey } from "./cluster.js";
import { createHash } from "node:crypto";
import { loadPlaybook } from "../../src/playbook.js";
import { blockRecord, placePlaybook, placeboBullets, playbookBlock, retrieveBullets } from "./messages.js";
import type { EpisodeResult } from "./react.js";
import { runCrossFit, trainingReflectionRows } from "./cross-fit.js";
import { FakeEnv } from "./env.js";
import { BudgetedModel, FakeChatModel, pricesFromEnv } from "./model.js";
import { appendEpisode, readEpisodes } from "./report.js";
import { assertPlaybookModelRateCard, main } from "./run.js";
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

test("retrieval ranks apps named in the instruction and uses the app list as a filter", () => {
  const book = loadPlaybook([
    "When ready, use venmo.login.",
    "If needed, use spotify.show_song_library.",
    "After apis.spotify.show_song_library, use venmo.login and check venmo.login responses.",
    "If needed, read apis.api_docs.show_api_doc.",
    "Once ready, call supervisor.complete_task.",
  ]);
  const appDescriptions = { venmo: "", spotify: "", supervisor: "", api_docs: "" };
  const ids = (instruction: string, apps: Record<string, string> = appDescriptions, max?: number) =>
    retrieveBullets(book, { instruction, appDescriptions: apps }, { max }).map((bullet) => bullet.id);
  const multiApp = "Use Spotify and Venmo";
  assert.deepEqual(ids(multiApp), ["b-00003", "b-00001"]);
  book.bullets.reverse();
  assert.deepEqual(ids(multiApp, appDescriptions, 5), ["b-00003", "b-00001"]);
  assert.deepEqual(ids(multiApp, appDescriptions, 1), ["b-00003"]);
  assert.deepEqual(ids(multiApp, appDescriptions, 0), []);
  assert.deepEqual(ids("Look in Spotify"), ["b-00002", "b-00003"]);
  assert.deepEqual(ids(multiApp, { venmo: "" }), ["b-00001", "b-00003"]);
  assert.deepEqual(ids("Use API Docs and supervisor"), []);
  assert.deepEqual(ids("Find the account balance"), []);
});

test("retrieval recognizes multi-word app names and sections that name a tagged app", () => {
  const book = loadPlaybook([
    "When prompted, call simple_note.create_note.",
    "After creating the note, call apis.file_system.write_file.",
    "Once complete, inspect venmo.login.",
  ]);
  book.bullets[1]!.section = "Simple_Note exports";
  book.bullets[2]!.section = "Calendar exports";
  const appDescriptions = { simple_note: "", file_system: "", venmo: "", calendar: "" };
  const ids = (instruction: string) =>
    retrieveBullets(book, { instruction, appDescriptions }).map((bullet) => bullet.id);
  for (const name of ["Simple Note", "simplenote", "SimpleNote", "simple_note"]) {
    assert.deepEqual(ids(`Open ${name}`), ["b-00001", "b-00002"]);
    assert.deepEqual(ids(`Export from ${name} to the file system`), ["b-00002", "b-00001"]);
  }
  assert.deepEqual(ids("Open Calendar"), []);
  assert.deepEqual(ids("Search for simplenotebook and filesystematic"), []);
});

test("placebo uses the full wrapper, position and UTF-8 token estimate", () => {
  for (const full of [[], ["When an input contains 🎵, inspect it.", "Another sentence."]]) {
    const placebo = placeboBullets(full);
    const reference = blockRecord(full);
    const control = blockRecord(placebo);
    assert.equal(reference.tokens, control.tokens);
    assert.equal(control.sha256, createHash("sha256").update(playbookBlock(placebo)).digest("hex"));
    const messages = [{ role: "system" as const, content: "Rules" }, { role: "user" as const, content: "Task" }];
    const rendered = placePlaybook(messages, placebo);
    assert.deepEqual(rendered[1], messages[1]);
    if (full.length) {
      assert.notEqual(reference.sha256, control.sha256);
      assert.equal(rendered[0]?.content, "Rules\n\n" + playbookBlock(placebo));
    } else assert.deepEqual(rendered, messages);
  }
});

test("anchored cross-fit logs the served intervention, usage, contrasts and training boundary", async () => {
  const directory = await mkdtemp(join(tmpdir(), "anchored-folds-"));
  const rows: EpisodeResult[] = [];
  const env = new FakeEnv({ train: tasks, dev: [], test_normal: [] }, () => ({
    instruction: "Review Venmo",
    successOnComplete: true,
    appDescriptions: { venmo: "Payments." },
    apiNames: ["venmo.login"],
  }));
  const model = new FakeChatModel((messages) => {
    const hasBook = messages.some((message) => message.content.includes("Playbook:"));
    return hasBook
      ? "```python\napis.api_docs.show_api_doc()\napis.supervisor.complete_task()\n```"
      : "```python\nprint('training evidence')\n```";
  });
  const curator = new FakeChatModel((messages) => {
    if (messages[0]?.content.includes("curator")) {
      assert.match(messages[1]!.content, /Public APIs:\nvenmo.login/);
      return JSON.stringify({ operations: [{ type: "ADD", section: "auth", text: "If credentials expire, call venmo.login." }] });
    }
    assert.doesNotMatch(messages[1]!.content, /show_api_doc/);
    return "The session expired.";
  });
  const report = await runCrossFit({
    env, model, playbookModel: curator, maxSteps: 2, concurrency: 1, seed: 1, taskIds: tasks,
    anchoredProfile: true, recordHeldoutTraces: true,
    baselineRepeats: 2, systemRepeats: 3, retrievalRepeats: 3, placeboRepeats: 1,
    reportDir: directory, baselineMessages: () => [{ role: "user", content: "Review Venmo" }],
    onEpisode: async (row) => {
      rows.push(row);
      await appendEpisode(join(directory, "episodes.jsonl"), row);
    },
  });
  assert.equal(report.complete, true);
  assert.equal(rows.length, 9 * tasks.length);
  assert.deepEqual(await readEpisodes(join(directory, "episodes.jsonl")), rows);
  for (const row of rows) {
    assert.ok(row.trace && row.checks);
    assert.equal(row.modelCalls?.length, row.steps);
    for (const key of ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningTokens"] as const)
      assert.equal(row.modelCalls!.reduce((sum, call) => sum + call[key], 0), row[key]);
    assert.deepEqual(row.outputTokensPerStep, row.modelCalls!.map((call) => call.outputTokens));
    assert.deepEqual(row.servedBulletIds, ["retrieved", "full"].includes(row.crossFitArm!) ? ["b-00001"] : []);
    assert.equal(row.docLookupCalls, row.heldOut ? 1 : 0);
    assert.deepEqual(row.stopPoint, { step: row.steps, stopReason: row.stopReason, completeTaskCalled: row.heldOut });
  }
  const baseline = rows[0]!;
  assert.equal(baseline.crossFitArm, "baseline");
  assert.equal(baseline.steps, 2);
  const contaminated = [
    { ...baseline, heldOut: true }, { ...baseline, split: "held-out" as const },
    { ...baseline, arm: "playbook" as const }, { ...baseline, taskId: "outside" },
  ];
  assert.deepEqual(trainingReflectionRows(contaminated, [baseline.taskId]), []);
  assert.equal(trainingReflectionRows([baseline], [baseline.taskId]).length, 1);
  for (const analysis of [...report.folds.map((fold) => fold.analysis), report.pooled!]) {
    assert.equal(analysis.contrasts.fullMinusBaseline?.delta.mean, 1);
    assert.equal(analysis.contrasts.retrievedMinusBaseline?.delta.mean, 1);
    assert.equal(analysis.contrasts.placeboMinusBaseline?.delta.mean, 1);
    assert.equal(analysis.contrasts.fullMinusPlacebo?.delta.mean, 0);
    assert.equal(analysis.arms.full!.stepRatio, 0.5);
    assert.equal(analysis.arms.full!.successRate, 1);
  }
  for (const fold of report.folds) {
    assert.ok(fold.reflectorPacking.traceChars > 0);
    assert.equal(fold.placeboMatch?.full.tokens, fold.placeboMatch?.placebo.tokens);
  }
});

test("anchored CLI flags require cross-fit and treatment repeats require the profile", async (t) => {
  let output = "";
  const capture = (value: string | Uint8Array) => { output += value.toString(); return true; };
  t.mock.method(process.stderr, "write", capture);
  t.mock.method(process.stdout, "write", capture);
  const cli = async (flags: string[]) => {
    output = "";
    const status = await main(["--estimate", ...flags], {
      LOOPITER_BENCH_PRICE_INPUT_PER_1M: "1", LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M: "0",
      LOOPITER_BENCH_PRICE_OUTPUT_PER_1M: "2",
    });
    return { status, output };
  };
  for (const flags of [["--anchored-profile"], ["--record-heldout-traces"], ["--placebo-repeats", "0"], ["--retrieval-repeats", "1"]])
    assert.match((await cli(flags)).output, /only used with --cross-fit/);
  for (const flag of ["--retrieval-repeats", "--placebo-repeats"]) {
    assert.match((await cli(["--cross-fit", flag, "1"])).output, /require --anchored-profile/);
    assert.match((await cli(["--cross-fit", flag, "-1"])).output, /non-negative integer/);
  }
  const accepted = await cli(["--cross-fit", "--train", "2", "--dev", "2", "--baseline-repeats", "2", "--system-repeats", "3",
    "--retrieval-repeats", "3", "--placebo-repeats", "1", "--user-repeats", "0", "--anchored-profile"]);
  assert.equal(accepted.status, 0, accepted.output);
  assert.match(accepted.output, /Retrieved episodes: 12/);
  assert.match(accepted.output, /Placebo episodes: 4/);
});
