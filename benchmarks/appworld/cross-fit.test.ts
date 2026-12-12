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
import { formatScopedNotes, loadPlaybook } from "../../src/playbook.js";
import { blockRecord, observationMessage, placePlaybook, placeboBullets, playbookBlock, retrieveBullets } from "./messages.js";
import { runEpisode, type EpisodeResult } from "./react.js";
import { assembleReflectorPrompt } from "./reflector.js";
import { runCrossFit, trainingReflectionRows } from "./cross-fit.js";
import { FakeEnv } from "./env.js";
import { BudgetedModel, FakeChatModel, pricesFromEnv } from "./model.js";
import { appendEpisode, readEpisodes } from "./report.js";
import { assertPlaybookModelRateCard, main } from "./run.js";
import { splitScenarioFolds } from "./splits.js";

const tasks = ["alpha_1", "alpha_2", "beta_1", "beta_2"];

test("McNemar uses sorted equal-length prefixes while the bootstrap keeps every repeat", () => {
  const bits = (values: string) => [...values].map((v, i) => ({ repeat: i + 1, passed: v === "1" })).reverse();
  const rate = (values: string) => bits(values).filter((bit) => bit.passed).length / values.length;
  const pair = (a: string, b: string) => ({
    scenarioId: "fixture", baseline: rate(a), candidate: rate(b), baselineSteps: 1, candidateSteps: 1,
    baselineRepeats: bits(a), candidateRepeats: bits(b),
  });
  const baseline = ["00", "11", "10", "01"];
  for (const treatment of [["110", "001", "100", "011"], ["1", "0", "1", "0"]]) {
    const compare = (a: string[], b: string[]) => scenarioClusterReport(
      a.map((v, i) => pair(v, b[i]!)), { samples: 100 },
    )!;
    for (const result of [compare(baseline, treatment), compare(treatment, baseline)]) {
      assert.ok(Math.abs(result.delta.mean) < 1e-12);
      assert.equal(result.mcnemar.method, "exact-binomial-matched-majority");
      assert.equal(result.mcnemar.repeatsCompared, Math.min(2, treatment[0]!.length));
      assert.equal(result.mcnemar.treatmentOnly, 1);
      assert.equal(result.mcnemar.referenceOnly, 1);
      assert.equal(result.mcnemar.concordant, 2);
    }
    const win = compare(["00"], [treatment[0]!]);
    const loss = compare([treatment[0]!], ["00"]);
    assert.equal(win.mcnemar.treatmentOnly, 1);
    assert.equal(win.mcnemar.treatmentOnly, loss.mcnemar.referenceOnly);
    assert.equal(win.mcnemar.referenceOnly, loss.mcnemar.treatmentOnly);
    assert.equal(win.delta.mean, rate(treatment[0]!));
    assert.equal(loss.delta.mean, -win.delta.mean);
  }
  assert.equal(scenarioClusterReport([pair("10", "0")])!.mcnemar.referenceOnly, 1);
  assert.equal(scenarioClusterReport([pair("10", "000")])!.mcnemar.concordant, 1);
});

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
  assert.deepEqual(Object.keys(report.pooled!.arms), ["baseline", "full", "retrieved", "placebo", "user"]);
  assert.equal("jitRepeats" in report, false);
  assert.equal("admission" in report.folds[0]!, false);
  assert.equal(report.complete, true);
  const train = new Set(report.folds[0]?.trainTasks);
  for (const id of report.folds[0]?.evalTasks ?? []) assert.equal(train.has(id), false);
  const kept = report.folds[0]?.bullets.map((bullet) => bullet.text) ?? [];
  assert.deepEqual(kept, ["Page through list endpoints until a page comes back empty."]);
  assert.ok((report.folds[0]?.dropped.length ?? 0) >= 2);
  assert.ok(report.folds[0]?.shadow?.reason);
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
    assert.equal(analysis.contrasts.fullMinusBaseline?.mcnemar.repeatsCompared, 2);
    assert.equal(analysis.contrasts.placeboMinusBaseline?.mcnemar.repeatsCompared, 1);
    for (const arm of ["full", "retrieved", "placebo"])
      assert.deepEqual(analysis.noNoteShown[arm], { episodes: 0, vsBaseline: null });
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
  for (const flag of ["--retrieval-repeats", "--placebo-repeats", "--jit-repeats", "--jit-placebo-repeats"]) {
    assert.match((await cli([flag, "0"])).output, /only used with --cross-fit/);
    assert.match((await cli(["--cross-fit", flag, "1"])).output, /require --anchored-profile/);
    assert.match((await cli(["--cross-fit", flag, "-1"])).output, /non-negative integer/);
  }
  const accepted = await cli(["--cross-fit", "--train", "2", "--dev", "2", "--baseline-repeats", "2", "--system-repeats", "3",
    "--retrieval-repeats", "3", "--placebo-repeats", "1", "--user-repeats", "0", "--anchored-profile"]);
  assert.equal(accepted.status, 0, accepted.output);
  assert.match(accepted.output, /Retrieved episodes: 12/);
  assert.match(accepted.output, /Placebo episodes: 4/);
  assert.doesNotMatch(accepted.output, /JIT|Admission/);
  const base = ["--cross-fit", "--train", "2", "--dev", "2", "--anchored-profile"];
  assert.deepEqual(await cli(base), await cli([...base, "--system-repeats", "2"]));
  assert.deepEqual(await cli(base), await cli([...base, "--jit-repeats", "0", "--jit-placebo-repeats", "0"]));
  const noSystem = [...base, "--system-repeats", "0"];
  for (const flag of ["--user-repeats", "--retrieval-repeats", "--placebo-repeats", "--jit-repeats", "--jit-placebo-repeats"]) {
    const result = await cli([...noSystem, flag, "3", "--concurrency", "16"]);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /System placement episodes: 0/);
    if (flag === "--jit-repeats") assert.match(result.output, /JIT episodes: 12/);
  }
  const noTreatment = await cli([...noSystem, "--admission-gate"]);
  assert.equal(noTreatment.status, 2);
  assert.match(noTreatment.output, /at least one other treatment arm/);
  assert.match((await cli([...base, "--baseline-repeats", "0"])).output, /positive integer/);
  const tooMany = await cli([...base, "--concurrency", "17"]);
  assert.equal(tooMany.status, 2);
  assert.match(tooMany.output, /--concurrency must be at most 16/);
  assert.match((await cli(["--admission-gate"])).output, /only used with --cross-fit/);
  assert.match((await cli(["--cross-fit", "--admission-gate"])).output, /require --anchored-profile/);
  const gated = [...base, "--jit-repeats", "2", "--jit-placebo-repeats", "1", "--admission-gate"];
  assert.match((await cli([...gated, "--admission-repeats", "1"])).output, /at least 2/);
  assert.match((await cli([...gated, "--baseline-repeats", "1"])).output, /cannot exceed/);
  const estimate = await cli([...gated, "--max-adds", "2"]);
  assert.equal(estimate.status, 0, estimate.output);
  assert.match(estimate.output, /JIT episodes: 8/);
  assert.match(estimate.output, /JIT placebo episodes: 4/);
  assert.match(estimate.output, /Admission replay episodes \(maximum\): 16/);
  assert.match(estimate.output, /input tokens, \d+ output tokens/);
});

test("cross-fit reports JIT comparisons without running or scoring the system arm", async () => {
  const reportDir = await mkdtemp(join(tmpdir(), "jit-only-"));
  const episodes: EpisodeResult[] = [];
  const input = {
    env: new FakeEnv({ train: tasks, dev: [], test_normal: [] }),
    model: new FakeChatModel(() => "```python\napis.supervisor.complete_task()\n```"),
    playbookModel: new FakeChatModel(() => JSON.stringify({ operations: [] })),
    taskIds: tasks, seed: 4, concurrency: 1, maxSteps: 2, reportDir,
    anchoredProfile: true, systemRepeats: 0,
    baselineMessages: () => [{ role: "user" as const, content: "Task" }],
    onEpisode: (row: EpisodeResult) => { episodes.push(row); },
  };
  await assert.rejects(runCrossFit(input), /at least one other treatment arm/);
  assert.equal(episodes.length, 0);
  const report = await runCrossFit({ ...input, jitRepeats: 3, jitPlaceboRepeats: 2 });
  assert.equal(episodes.some((row) => row.crossFitArm === "full"), false);
  const json = JSON.stringify(report, (key, value: unknown) => {
    if (typeof value === "number") assert.ok(Number.isFinite(value), key);
    return value;
  });
  const saved = JSON.parse(await readFile(join(reportDir, "report.json"), "utf8")) as typeof report;
  assert.deepEqual(saved, JSON.parse(json));
  assert.equal(saved.complete, true);
  assert.equal(saved.systemRepeats, 0);
  assert.equal(saved.folds.length, 2);
  assert.equal(saved.pooled?.noNoteShown.jit?.episodes, tasks.length * 3);
  assert.equal(saved.pooled?.noNoteShown["jit-placebo"]?.episodes, tasks.length * 2);
  for (const fold of saved.folds) {
    assert.equal(fold.placeboMatch, undefined);
    assert.equal(fold.shadow, null);
    assert.equal(fold.stepGuard, null);
    assert.equal(fold.scenarioCluster, null);
  }
  for (const { arms, noNoteShown, contrasts } of [saved.pooled!, ...saved.folds.map((fold) => fold.analysis)]) {
    assert.ok(!("full" in arms) && !("full" in noNoteShown));
    assert.ok(!("fullMinusBaseline" in contrasts) && !("fullMinusPlacebo" in contrasts));
    for (const arm of ["baseline", "jit", "jit-placebo"])
      assert.deepEqual(arms[arm], { successRate: 1, stepRatio: 1 });
    for (const contrast of [contrasts.jitMinusBaseline, contrasts.jitPlaceboMinusBaseline, contrasts.jitMinusJitPlacebo]) {
      assert.equal(contrast?.delta.mean, 0);
      assert.doesNotMatch(JSON.stringify(contrast), /:null/);
    }
  }
});

test("JIT appends fresh notes only to observations and keeps both reflector modes isolated", async () => {
  const env = new FakeEnv({ train: tasks, dev: [], test_normal: [] });
  const login = { app: "mail", api: "login" };
  const list = { app: "mail", api: "list" };
  const book = loadPlaybook(["Unique 🎵 reminder.", "Second reminder.", "Unscoped."]);
  book.bullets[0]!.scope = ["mail.login", "mail.list"];
  book.bullets[1]!.scope = ["mail.list"];
  const run = async (placebo: boolean) => {
    const lookups = [[login, login], [list, login], [list], []];
    env.exec = async () => ({ output: "raw result", completed: false, docLookups: lookups.shift()! });
    const model = new FakeChatModel(() => "```python\nprint(1)\n```");
    const row = await runEpisode({
      taskId: tasks[0]!, env, model, split: "train", arm: "playbook", maxSteps: 4,
      jit: { bullets: book.bullets, placebo },
      messagesFor: () => [{ role: "system", content: "Original" }, { role: "user", content: "Task" }],
    });
    assert.equal(row.notesShown, 2);
    assert.deepEqual(row.servedBulletIds, ["b-00001", "b-00002"]);
    assert.equal(row.trace![2]!.injectedNotes, undefined);
    for (const [index, messages] of model.calls.entries()) {
      assert.equal(messages[0]!.content, "Original");
      assert.doesNotMatch(JSON.stringify(messages), /playbook|Unscoped/i);
      if (index) assert.equal(messages.at(-1)!.content,
        observationMessage("raw result") + (row.trace![index - 1]!.injectedNotes ?? ""));
    }
    assert.ok(row.trace!.every((step) => step.output === "raw result"));
    for (const sanitizeChecks of [true, false]) {
      const prompt = assembleReflectorPrompt([row], { sanitizeChecks });
      assert.match(prompt.user, /raw result/);
      assert.doesNotMatch(prompt.user, /reminder|Notes for this API|Quartz/);
    }
    return row.trace!;
  };
  const real = await run(false);
  const placebo = await run(true);
  assert.deepEqual(await run(true), placebo);
  for (const index of [0, 1]) {
    const text = real[index]!.injectedNotes!;
    const inert = placebo[index]!.injectedNotes!;
    assert.equal(text, formatScopedNotes([book.bullets[index]!]));
    assert.equal(inert.length, text.length);
    assert.equal([...inert].length, [...text].length);
    assert.doesNotMatch(inert, /reminder|Notes for this API|b-000/);
  }
});

test("admission reuses training references and filters the JIT book and its placebo together", async () => {
  const directory = await mkdtemp(join(tmpdir(), "jit-admission-"));
  const path = join(directory, "episodes.jsonl");
  const ids = [...tasks, "alpha_3", "beta_3"];
  const env = new FakeEnv({ train: ids, dev: [], test_normal: [] }, (id) => ({
    instruction: id, successOnComplete: true, apiNames: ["mail.list", `${scenarioKey(id)}.private_to_fold`],
  }));
  const execute = env.exec.bind(env);
  env.exec = async (session, code) => ({
    ...await execute(session, code),
    docLookups: code.includes("lookup") ? [{ app: "mail", api: "list" }] : [],
  });
  const model = new FakeChatModel((messages) => {
    const id = messages[1]!.content;
    if (messages.length === 2) return id.endsWith("_3") ? "```python\nprint(1)\n```" : "```python\nlookup()\n```";
    const solve = id.endsWith("_2") || messages.at(-1)!.content.includes("Use pages");
    return solve ? "```python\napis.supervisor.complete_task()\n```" : "```python\nprint(1)\n```";
  });
  const curator = new FakeChatModel((messages) => {
    if (!messages[0]!.content.includes("curator")) return "Read the next page.";
    return JSON.stringify({ operations: [
      { type: "ADD", section: "mail", text: "Use pages when calling apis.mail.list.", scope: ["*"] },
      { type: "ADD", section: "mail", text: "When using mail.list, check dates." },
    ] });
  });
  const report = await runCrossFit({
    env, model, playbookModel: curator, taskIds: ids, seed: 4, concurrency: 1, maxSteps: 2,
    anchoredProfile: true, admissionGate: true, jitRepeats: 1, jitPlaceboRepeats: 1,
    systemRepeats: 1, recordHeldoutTraces: true, reportDir: directory,
    baselineMessages: (task) => [{ role: "system", content: "Original" }, { role: "user", content: task.taskId }],
    onEpisode: (row) => appendEpisode(path, row),
  });
  assert.equal(report.complete, true);
  const rows = await readEpisodes(path);
  assert.equal(rows.filter((row) => row.arm === "baseline").length, ids.length * 2);
  for (const fold of report.folds) {
    const reflected = curator.calls[fold.fold * 2]![1]!.content;
    const catalog = curator.calls[fold.fold * 2 + 1]![1]!.content;
    for (const id of ids) {
      assert.equal(reflected.includes(id), fold.trainTasks.includes(id));
      assert.equal(catalog.includes(`${scenarioKey(id)}.private_to_fold`), fold.trainTasks.includes(id));
    }
    const replays = rows.filter((row) => row.candidateHash.startsWith(`admission:${fold.fold}:`));
    assert.equal(replays.length, 8);
    for (const row of replays) {
      assert.ok(fold.trainTasks.includes(row.taskId) && !row.taskId.endsWith("_3"));
      assert.equal(row.split, "train");
      assert.deepEqual(row.servedBulletIds, [row.candidateHash.split(":")[2]]);
    }
    assert.deepEqual(fold.bullets.map((bullet) => bullet.scope), [["mail.list"], ["mail.list"]]);
    assert.deepEqual(fold.admission?.map((item) => item.reason), ["admitted", "rejected_no_fix"]);
    assert.deepEqual(fold.jitBulletIds, ["b-00001"]);
    assert.equal(fold.analysis.contrasts.jitMinusJitPlacebo?.mcnemar.treatmentOnly, 1);
    assert.equal(fold.analysis.contrasts.jitPlaceboMinusBaseline?.delta.mean, 0);
  }
  for (const row of rows.filter((row) => row.heldOut && row.crossFitArm?.startsWith("jit"))) {
    const seen = !row.taskId.endsWith("_3");
    assert.equal(row.notesShown, Number(seen));
    assert.deepEqual(row.servedBulletIds, seen ? ["b-00001"] : []);
    if (seen) {
      const injected = row.trace![0]!.injectedNotes!;
      assert.equal(injected.includes("Use pages"), row.crossFitArm === "jit");
      assert.doesNotMatch(injected, /check dates/);
    }
  }
  const interventions = model.calls.filter((call) => call[0]!.content !== "Original");
  assert.equal(interventions.length, ids.length * 2);
  for (const call of interventions) assert.match(call[0]!.content, /Playbook:[\s\S]+check dates/);
  const pooled = report.pooled!;
  assert.equal(pooled.contrasts.jitMinusBaseline?.mcnemar.treatmentOnly, 2);
  for (const arm of ["jit", "jit-placebo"]) {
    assert.equal(pooled.noNoteShown[arm]!.episodes, 2);
    assert.equal(pooled.noNoteShown[arm]!.vsBaseline?.delta.mean, 0);
    assert.equal(pooled.noNoteShown[arm]!.vsBaseline?.mcnemar.concordant, 2);
  }
});

test("no-note A/A selects individual unexposed repeats before computing task means", async () => {
  const env = new FakeEnv({ train: tasks, dev: [], test_normal: [] }, () => ({
    instruction: "Review messages", successOnComplete: true, apiNames: ["mail.list"],
  }));
  const execute = env.exec.bind(env);
  env.exec = async (session, code) => ({
    ...await execute(session, code),
    docLookups: code.includes("lookup") ? [{ app: "mail", api: "list" }] : [],
  });
  let lookUp = false;
  const model = new FakeChatModel((messages) => {
    if (messages.length === 2) {
      lookUp = !lookUp;
      return lookUp ? "```python\nlookup()\n```" : "```python\nprint(1)\n```";
    }
    return messages.at(-1)!.content.includes("Notes for this API")
      ? "```python\napis.supervisor.complete_task()\n```" : "```python\nprint(2)\n```";
  });
  const playbookModel = new FakeChatModel(() => JSON.stringify({
    operations: [{ type: "ADD", section: "mail", text: "When reading mail.list, inspect every page." }],
  }));
  const report = await runCrossFit({
    env, model, playbookModel, taskIds: tasks, seed: 4, concurrency: 1, maxSteps: 2,
    anchoredProfile: true, jitRepeats: 2, retrievalRepeats: 1,
    reportDir: await mkdtemp(join(tmpdir(), "jit-unexposed-")),
    baselineMessages: () => [{ role: "system", content: "Original" }, { role: "user", content: "Task" }],
  });
  const analysis = report.pooled!;
  assert.equal(analysis.arms.jit!.successRate, 0.5);
  const subgroup = analysis.noNoteShown.jit!;
  assert.equal(subgroup.episodes, tasks.length);
  assert.equal(subgroup.vsBaseline!.tasks, tasks.length);
  assert.equal(subgroup.vsBaseline!.delta.mean, 0);
  assert.equal(subgroup.vsBaseline!.mcnemar.repeatsCompared, 1);
  assert.equal(analysis.noNoteShown.retrieved!.episodes, tasks.length);
  assert.deepEqual(analysis.noNoteShown.full, { episodes: 0, vsBaseline: null });
});
