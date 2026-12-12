# AppWorld benchmark

One-seed harness for [AppWorld](https://github.com/stonybrooknlp/appworld). An agent writes Python against local app APIs. AppWorld scores the final database state. This module does not change the SDK.

The harness does not download task data and it does not call a model unless you start a live run. Tests use a fake model and a fake environment. Do not commit AppWorld data, API docs, ground-truth solutions, or prompt text. The license requires encrypted redistribution of that material.

## Setup

Python 3.11 or newer. No Docker.

```sh
python -m pip install "appworld==0.1.3.post1"
export APPWORLD_ROOT="$HOME/loopiter-appworld"
export APPWORLD_PYTHON="$HOME/loopiter-appworld/.venv/bin/python"
appworld install
appworld download data
```

Task files live at `$APPWORLD_ROOT/data`. The bridge reads the train, dev, and normal test splits. A challenge-source run opens challenge tasks only. An official run does not open challenge tasks.

The baseline arm loads AppWorld's ReAct instructions at runtime from the install, or from `--react-prompt` when you pass a path. The text stays outside this repository.

## Arms

1. `baseline`. The official ReAct prompt, up to `--max-steps`. The model writes a Python block, the bridge executes it, and the observation goes back on the next turn.
2. `strong`. A hand-written prompt: read API docs through `apis`, take credentials from the supervisor app, paginate list calls, and finish with `complete_task`.
3. `icl`. The baseline prompt plus train ground-truth solutions, packed until `--demo-token-budget`. Solutions are loaded only for train ids.
4. `playbook`. One controller cycle, unless `--rounds` is greater than 1. Propose runs the baseline agent on the train optimization ids, then a reflector and a curator. The reflector sees every optimization task, including successes. For each task the prompt includes the agent's code, the environment output, and the requirement checks with their pass or fail result and failure message. A long trace keeps its head and tail. The system text and the user text together stay within a character cap, and failed tasks get a larger share of that cap. The default cap is `DEFAULT_REFLECTOR_PROMPT_CHARS`. `runPlaybookGate` accepts `reflectorPromptChars` to change it. Train episodes store that trace and those checks so a reused optimization row still has them. Stored actions, outputs, requirements, failure messages, and labels are redacted with the harness secret list before they are written or shown to the reflector. Labels are length-capped. The curator returns ADD, EDIT, and REMOVE operations. The harness merges those operations onto the current bullets and does not replace the list. Each bullet has an id, a section, text, and helpful and harmful counters. A stored list of strings is loaded as bullets in that order. An ADD or EDIT whose text matches an existing bullet after Unicode NFC, collapsed whitespace, and lowercasing is skipped. A merge that removes more than half of the current bullets is discarded. `runPlaybookGate` accepts `maxRemovalFraction` to change that share. Seeded bullets stay unless an operation edits or removes them. The stored candidate is the merged playbook as text. It is not subject to the shared prompt cap. The same merge is in the Node and Python SDKs. See [Playbook curator](../../docs/playbook-curator.md). The controller gates it on the dev split. Held-out reuses the baseline result only when the served candidate is the baseline itself. `--playbook-seed strong` starts that list from the strong arm's rules, one bullet per rule. The gate then compares the candidate with the strong arm, and a rejected candidate keeps the strong arm's held-out result. Propose reuses optimization episodes the baseline arm already ran in the same run. The report pairs the seeded playbook with the strong arm and also records the other held-out pairs. The report directory keeps `playbook-candidate.json` and `playbook-decision.json` beside `report.json`, and the report names those files. They record the proposed bullets, the seed, the reflector and curator text, and the gate decision. The decision also keeps a ledger of rejected edits. The gate caps its decisive-item count at the items the incumbent has not solved, and it rejects a candidate that breaks more solved items than the configured limit. A later run in the same directory does not submit an edit already in that ledger. Resume leaves the files in place and refuses a run whose seed does not match.
5. `gepa`. Named extension point. Selecting it stops the process. It is not implemented.

## Splits

Optimization ids are a seeded sample of the train split. Demos use train only. The dev split is divided into validation and audit by sorted id. Held-out is a seeded sample of the normal test split.

The sample seed is `--seed`. `--seeds` must be 1. `--source official` is the default and uses the train, dev, and normal-test lists. `--source test_challenge` draws every evaluation and optimization split from the challenge list. Tasks that share a scenario stay in one split. `--train-scenarios`, `--validation-scenarios`, `--audit-scenarios`, and `--held-out-scenarios` change those scenario counts when they fit. In-context demos always come from the official train split. `gepa` stays refused. Before any model call the runner writes the held-out lock in `--report-dir` (ids, seed, source, and the SHA-256 of the id list). A lock from a different source or id list stops the run. Lock files and reports are not committed. Pass `--resume` to continue a report directory that already has episode rows; a second run without it is refused. `--estimate --source test_challenge` prints the plan without a model call.

Held-out ids are not passed to propose, reflect, or curate.

`--rounds` defaults to 1. A value greater than 1 runs that many playbook rounds through `improvePlaybook` instead of the single controller cycle. `--round-train-scenarios` lists one positive scenario count per round, for example `30,20,10`, and the list length must equal `--rounds`. The counts do not have to shrink. Any positive integers of that length are accepted. With one round, omit it and keep using `--train-scenarios`. Each count is sampled from the seeded train split and does not overlap validation, audit, or held-out. Later rounds take scenarios that earlier rounds did not use. When the unused remainder is smaller than the next count, that round continues from the start of the same seeded order, so a scenario can be trained again. A count larger than the train pool is rejected before any episode is scored. On a challenge-source run the pool is `--train-scenarios`. Raise that pool to at least the sum of the schedule when every round should be fresh. Each round reflects and curates from its own train traces and gates the candidate against the current best on the validation set. Only an accepted playbook is the base for the next round. After the last round, audit and held-out run once on the playbook those rounds kept, against the same baseline comparison as a single cycle. The report lists each finished round's train count, verdict, gate decision, and stop reason. `--resume` cannot continue a multi-round playbook run. Start a new report directory. A multi-round run does not load rejected edits from an earlier decision file.

The reflector prompt default is 96,000 code points, with a per-task floor of 1,200 when the budget can hold it. The reflector is asked for JSON: an error, a root cause, a correct approach, a key insight, and a helpful, harmful, or neutral tag for each playbook bullet the task used. Evaluator-only lines are removed before that text is shown to the curator. The curator prompt asks for ADD-only rules. A lint drops bullets that name a task id, mention evaluator-only fields, copy a literal id or amount, tell the agent to write tests, or tell the agent to withhold a final answer. Dropped bullets are stored on the decision. At most 8 bullets are added (`--max-adds`). Bullets whose harmful count exceeds the helpful count are removed.

`--playbook-placement system` is the default and appends the bullets to the system turn. `user` puts the same bullets in a user-turn notes block. Both include a line that says to read the playbook first and apply the matching sections. `--step-ratio` defaults to 0.9. A candidate whose validation mean steps fall below that ratio times the baseline mean is not served, and the ratio is stored on the decision. `--playbook-model` selects the reflector and curator deployment. When it is omitted, those calls use the agent model. The agent uses the `LOOPITER_BENCH_PRICE_*` card. To price a separate playbook model, set all three variables `LOOPITER_BENCH_PLAYBOOK_PRICE_INPUT_PER_1M`, `LOOPITER_BENCH_PLAYBOOK_PRICE_CACHED_INPUT_PER_1M`, and `LOOPITER_BENCH_PLAYBOOK_PRICE_OUTPUT_PER_1M`. Alternatively, `--playbook-model-same-rate-card` confirms a different deployment uses the agent rates. Use only one pricing option. Both models share the hard cap. The ledger attributes reservations and reconciled spend to their respective cards, and resume checks the configured rates.

`--train` and `--dev` select official train and dev tasks. The value is `all` or a positive count. They are only used with `--source official`. When both are omitted, the pilot split is unchanged.

`--cross-fit` splits a task pool into two folds by scenario. It runs the baseline on every task for `--baseline-repeats` (default 2, minimum 1), learns one playbook from the other fold's baseline rollouts, and scores that playbook on the held-out fold with system placement for `--system-repeats` (default 2) and user placement for `--user-repeats` (default 0). When the system arm runs, each fold records a shadow acceptance decision without using it to choose the playbook. Spend still goes through `--hard-cap-usd`, `--warn-usd`, and the price variables. Episodes, the report, and `cross-fit.json` are written under `--report-dir`.

Set `--system-repeats 0` to skip the full arm when at least one other treatment arm has positive repeats, for example `--anchored-profile --jit-repeats 3`. Fold and pooled analyses then omit the full arm and its contrasts. Each fold records `shadow`, `stepGuard` and `scenarioCluster` as `null`.

With `--cross-fit --anchored-profile`, the reflector sees short requirement summaries and failure categories. Each failed episode reserves space for action and output excerpts, prioritizing recent steps and errors. The curator may add up to four lessons. Each needs an observable trigger and a public API name from the training tasks. A fold can produce an empty book.

| Arm | Repeat flag | What the agent sees |
| --- | --- | --- |
| Baseline | `--baseline-repeats` | Original prompt |
| Full | `--system-repeats` | Every bullet in the system turn |
| Retrieved | `--retrieval-repeats` | Up to two bullets ranked by how many tagged apps the initial instruction names, with ties broken by bullet ID. Tags come from API references and sections that name those apps. Matches ignore case and allow spaces or no separator for underscores. Only apps listed for the task count, excluding `supervisor` and `api_docs`. No matches yield no bullets. |
| Placebo | `--placebo-repeats` | Neutral filler in the full book's system wrapper and position |
| User | `--user-repeats` | Every bullet in a user turn |
| JIT | `--jit-repeats` | Notes appended to the observation after a matching API documentation lookup |
| JIT placebo | `--jit-placebo-repeats` | Neutral filler matching the formatted notes in character length at the same triggers |

Retrieval and placebo repeats default to zero and require the anchored profile when positive. The placebo matches the rendered full block using the harness estimate of UTF-8 bytes divided by four, rounded up. Empty blocks contribute zero tokens. Each fold records the reflector's trace and check shares. When the full or placebo arm runs, the fold also records both block hashes and lengths. Fold and pooled reports give success rates, step ratios against baseline and paired scenario-cluster intervals for retrieved-minus-baseline and placebo-minus-baseline. Running the full arm adds the primary full-minus-baseline contrast and full-minus-placebo.

Both JIT arms default to zero repeats and require `--anchored-profile` when enabled. They start with the original prompt. Each bullet can appear once per episode, triggered by a tracked `show_api_doc` request for an API it cites in the training catalog. Unscoped bullets never appear. Recorded traces keep injected notes separate from the actions and outputs used for reflection.

The optional `--admission-gate` tests each scoped bullet alone on training tasks that looked up a cited API. It uses the first `--admission-repeats` scored baseline repeats per task as references. The default and minimum are two, and the count cannot exceed `--baseline-repeats`. Tasks with too few scores are excluded. A strict majority of passes makes a task a control. Other tasks are targets. Each fold records the evidence in `admission` and lists the admitted IDs in `jitBulletIds`. Both JIT arms use this selection. The estimate assumes every candidate applies to every training task.

Fold and pooled reports compare each enabled JIT arm with baseline and compare JIT with JIT placebo when both run. The `noNoteShown` A/A comparison selects treatment episodes with no block or appended note before grouping by task, including empty groups with zero episodes and a null comparison. Each task mean uses every scored repeat in the group and all scored baseline repeats for that task.

The scenario bootstrap uses the full task means. For McNemar, `exact-binomial-matched-majority` sorts each side by repeat index and keeps as many repeats as the shorter side has. A strict majority passes. A tie on either side counts as concordant. A single repeat therefore compares with the first scored repeat of the other arm. `repeatsCompared` records the common count or `varies`. Legacy pairs without repeat bits use the original mean threshold of at least half (`exact-binomial`). Reports with both methods use `exact-binomial-mixed`.

Cross-fit episode rows record the arm, repeat, served bullet IDs, per-call tokens, output tokens by step, stop point and documentation call count. The bridge counts documentation requests during execution when the request log is available. Otherwise it counts direct call sites in the submitted action. Add `--record-heldout-traces` to retain redacted held-out actions, outputs and requirement checks. Reflection takes only training baseline rows from the complementary fold.

```sh
node dist/benchmarks/appworld/run.js \
  --source official \
  --cross-fit \
  --train all \
  --dev all \
  --baseline-repeats 2 \
  --system-repeats 2 \
  --user-repeats 1 \
  --hard-cap-usd <usd> \
  --warn-usd <usd> \
  --report-dir <report-dir>
```

`--bundle-reports --report-dir <report-dir>` writes `<report-dir>.tar.gz` next to that directory. Pass `--bundle-path` to choose the archive path. The archive is the way to copy `episodes.jsonl` and the other report files off a machine.

## Commands

Estimate, no model calls and no task data. Prices come from the environment:

```sh
export LOOPITER_BENCH_PRICE_INPUT_PER_1M=...
export LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M=...
export LOOPITER_BENCH_PRICE_OUTPUT_PER_1M=...
npm run build
node dist/benchmarks/appworld/run.js --estimate --seeds 1 --arms baseline,strong,icl,playbook
```

The estimate prints episode counts and a low, likely, and high cost. High uses `--max-steps`.

Several playbook rounds, still with no model calls:

```sh
node dist/benchmarks/appworld/run.js \
  --estimate \
  --seeds 1 \
  --source test_challenge \
  --arms baseline,playbook \
  --rounds 3 \
  --round-train-scenarios 30,20,10
```

The estimate counts each round's train tasks, validation scoring, reflector call, and curator call. Audit and held-out stay one pass. A multi-round estimate requires `--source test_challenge`, because the official train list is not loaded and one scenario can hold more than one task. On that source each scheduled scenario counts as three tasks, the same as the rest of a challenge estimate. The default challenge train pool is 30 scenarios, so this schedule reuses scenarios after the first round. Pass `--train-scenarios 60` when the three rounds should be disjoint.

Live run:

```sh
export APPWORLD_ROOT="$HOME/loopiter-appworld"
export APPWORLD_PYTHON="$HOME/loopiter-appworld/.venv/bin/python"
export AZURE_OPENAI_ENDPOINT="<endpoint>"
export AZURE_OPENAI_API_KEY="<key>"
export LOOPITER_BENCH_PRICE_INPUT_PER_1M=<usd-per-million>
export LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M=<usd-per-million>
export LOOPITER_BENCH_PRICE_OUTPUT_PER_1M=<usd-per-million>
npm run build
node dist/benchmarks/appworld/run.js \
  --seeds 1 \
  --arms baseline,strong,icl,playbook \
  --hard-cap-usd <usd> \
  --warn-usd <usd> \
  --report-dir <report-dir> \
  --ledger-dir <ledger-dir> \
  --deployment "$AZURE_OPENAI_DEPLOYMENT"
```

`--hard-cap-usd` and `--warn-usd` are required, and so are the three price variables. A live run does not fill in prices on its own. The key is not printed or written, and it is not passed to the bridge. Live runs use sandboxed execution. On macOS that is the default. Elsewhere pass `--no-sandbox`. The macOS profile lets the interpreter start, then limits file reads to the interpreter, the bridge script, the AppWorld data, and the system paths needed to start. File writes are denied, then opened only for that run's output directory and a temporary directory. Interpreter packages, the bridge script, and AppWorld task data stay read-only. Shared databases are copied into that run's output directory before a task opens them, outside the folder a task start clears, and that copy is removed when the task closes. Per-task copy paths are validated. A score is kept when closing the task reports an error after evaluation. The report and the run summary list those tasks. The home directory and the checkout stay closed. Set `--deployment` or `AZURE_OPENAI_DEPLOYMENT`. The client calls the Azure Responses endpoint the same way the other live harnesses do, with free-text turns instead of a JSON schema.

`--calibrate N` writes the held-out lock, then runs N train tasks with the baseline only and prints measured tokens per step, reasoning tokens, cache hit rate, and spend.

`--bridge-timeout-seconds` bounds each bridge request. A timed-out or dead bridge is replaced. The episode in flight is recorded as an infrastructure error, not as a task failure.

## Cost cap

Every model call, including reflector, curator, and retried calls, goes through the shared spend ledger and the request and token pacers. `--hard-cap-usd` and `--warn-usd` limit this run, including every round's train, validation, reflector, and curator calls and the final audit and held-out evaluation. Resume continues spend already recorded for that report. Resume is refused when the report exists and that spend is missing. Starting again without resume is refused when spend for this run is already recorded. A new run with no recorded spend starts at zero. The shared ledger still records the cumulative total. The pacer reads `LOOPITER_BENCH_MAX_RPM` and `LOOPITER_BENCH_MAX_TPM`. Unset means pacing is off. Before each attempt the ledger reserves the worst case for that call. A sent attempt that fails is charged that reservation, unless the provider rejected it before billing or the connection failed before the request was written. Failures that provably happen before a request is sent are not charged; connection drops mid-request are charged a conservative estimate; any request that receives a response is charged as before. A response that includes usage is charged that usage. When the reservation would pass this run's hard cap, the run stops, writes the episodes it already finished, marks the report incomplete, and exits non-zero. Retries are logged without the request. A dropped connection is retried the same way as a timeout, on a fresh connection from this run's own pool. Episodes are appended to `episodes.jsonl` as they finish. `--stop-at-warn` also stops at this run's warning threshold. Without that flag the warning is recorded and the run continues until the hard cap.

SIGINT and SIGTERM stop new calls and write the partial report before the process exits.

The playbook proposal is one controller step when `--rounds` is 1. A longer run repeats train, reflect, curate, and the validation gate once per round, then audits and scores held-out once. Held-out scoring uses `--concurrency` (default 4, maximum 16).

## Reports

`report.json` has a success rate per arm, a separate infrastructure-error count, a scenario completion rate, a count of tasks whose close reported an error after evaluation, and a paired bootstrap interval plus an exact McNemar test against the baseline. Infrastructure errors stay out of those rates. An interim report is written as episodes finish. A run that hits the cap or is interrupted keeps `complete: false`. Each report and episode row carries a run id.

## Redaction

Stored train traces, requirement checks, close warnings, and episode errors are redacted before they are written. When `secrets` is omitted, the harness secret list is used. An explicit list replaces that default. `secrets: []` disables harness-secret redaction and the harness prints a warning. Declared task credentials are still redacted. Those credentials are read again when the episode closes, because they can change or appear during the episode, and the full set is applied before the row is saved.

A declared credential is removed everywhere it appears in a stored trace, including when that value is an ordinary word. That is accepted. A single newline, carriage return, tab, or CRLF between two adjacent characters of a declared credential is covered at every split position. A doubled break at one position is not. Base64 of the credential itself is covered. Base64 of a larger text that only contains the credential is not. The credential walk stops at six container levels. Only dict keys are secret names, so a string nested deeper than that is not collected. A `ghp_` token glued to a letter, a Bearer scheme glued to a letter, an `sk-` key glued to a letter, an access key glued to an uppercase letter, and a password field followed by a Bearer scheme can still remain. An `sk-` key is still removed when the letter before it is only an escape, including a short key and a unicode escape written as text. An access key followed by a digit is still removed. Close-time credentials are flushed before the worker reply, so a broken result pipe still delivers them. Credentials returned by earlier exec calls are still applied if the worker dies at close. A password that first appears after the last exec reply is missing if the worker dies before that flush.

Rows already in `episodes.jsonl` are not rewritten. A row saved before this redaction is not retro-redacted. A reused row is redacted again only when it is fed back into a prompt.

`.gitignore` keeps `experiments/outputs/` out of git. Raw logs there, including `environment_io.md` and `api_calls.jsonl`, are not harness artifacts. `APPWORLD_ROOT` is required. The bridge does not use the current directory when it is unset.
