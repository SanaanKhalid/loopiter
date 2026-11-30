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

Task files live at `$APPWORLD_ROOT/data`. The bridge reads `data/datasets/{train,dev,test_normal}.txt` and refuses `test_challenge`.

The baseline arm loads AppWorld's ReAct instructions at runtime from `$APPWORLD_ROOT/experiments/prompts/react_code_agent/instructions.txt`, or from `experiments/prompts/react.txt` when that is the file the install ships. Pass `--react-prompt` when neither file is present. The text stays outside this repository.

## Arms

1. `baseline`. The official ReAct prompt, up to `--max-steps` (default 50). The model writes a Python block, the bridge executes it, and the observation goes back on the next turn.
2. `strong`. A hand-written prompt: read API docs through `apis`, take credentials from the supervisor app, paginate list calls, and finish with `complete_task`.
3. `icl`. The baseline prompt plus train ground-truth solutions, packed until `--demo-token-budget` (default 4000). Solutions are loaded only for train ids.
4. `playbook`. One controller cycle. Propose runs the baseline agent on a fixed 30 train ids, then a reflector and a curator. The candidate is a JSON list of bullets stored as text. It is not subject to the 8000-character prompt cap. The controller gates it on dev: the first 28 sorted ids are validation and the other 29 are audit. The point-estimate margin is 0.05, the same immediate confidence rule as the other benchmarks. Held-out reuses the baseline result only when the served candidate is the baseline itself.
5. `gepa`. Named extension point. Selecting it stops the process. It is not implemented.

## Splits

| Role | Source | Size |
| --- | --- | ---: |
| Optimization | seeded sample of sorted train ids | 30 |
| Demos | train only | token budget |
| Validation | first 28 sorted dev ids | 28 |
| Audit | remaining sorted dev ids | 29 |
| Held-out | seeded sample of sorted test_normal ids | 40 |

The sample seed is `--seed` (default 1). `--seeds` must be 1. Before any model call the runner writes `held-out.lock.json` in `--report-dir` with the ids, the seed, and the SHA-256 of the id list. A different lock already in that directory stops the run. Lock files and reports are not committed.

Held-out ids are not passed to propose, reflect, or curate.

## Commands

Estimate, no model calls and no task data:

```sh
npm run build
node dist/benchmarks/appworld/run.js --estimate --seeds 1 --arms baseline,strong,icl,playbook
```

The estimate prints episode counts and a low, likely, and high cost. High uses `--max-steps`. Prices default to 4.00 USD per million input tokens, 0.40 for cached input, and 20.00 for output. Override them with `LOOPITER_BENCH_PRICE_INPUT_PER_1M`, `LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M`, and `LOOPITER_BENCH_PRICE_OUTPUT_PER_1M`.

Live run:

```sh
export APPWORLD_ROOT="$HOME/loopiter-appworld"
export APPWORLD_PYTHON="$HOME/loopiter-appworld/.venv/bin/python"
export AZURE_OPENAI_ENDPOINT="https://example.openai.azure.com/"
export AZURE_OPENAI_API_KEY="..."
npm run build
node dist/benchmarks/appworld/run.js \
  --seeds 1 \
  --arms baseline,strong,icl,playbook \
  --max-steps 50 \
  --concurrency 4 \
  --hard-cap-usd <usd> \
  --warn-usd <usd> \
  --report-dir reports/appworld-live \
  --ledger-dir reports/appworld-live \
  --deployment "$AZURE_OPENAI_DEPLOYMENT"
```

`--hard-cap-usd` and `--warn-usd` are required. The key is not printed or written. Set `--deployment` or `AZURE_OPENAI_DEPLOYMENT`. The client calls the Azure Responses endpoint the same way the other live harnesses do, with free-text turns instead of a JSON schema.

`--calibrate N` writes the held-out lock, then runs N train tasks with the baseline only and prints measured tokens per step, reasoning tokens, cache hit rate, and recorded calls.

## Cost cap

Every model call, including reflector and curator calls, goes through the kb-qa spend ledger and the request and token pacers. The pacer reads `LOOPITER_BENCH_MAX_RPM` and `LOOPITER_BENCH_MAX_TPM`. Unset means pacing is off. Before a call the ledger reserves the worst case for that call (one input token per request byte, plus the output bound, with no cache discount). When that reservation would pass the hard cap, the run stops, writes the episodes it already finished, marks the report incomplete, and exits non-zero. Episodes are appended to `episodes.jsonl` as they finish. `--stop-at-warn` also stops at the warning threshold. Without that flag the warning is recorded and the run continues until the hard cap.

The playbook proposal is one controller step. The controller step cannot exceed two hours, so a live proposal has to finish inside that window. Held-out scoring uses `--concurrency` (default 4).

## Reports

`report.json` has a success rate per arm, a scenario completion rate (every scored task in the scenario passed), and a paired bootstrap interval plus an exact McNemar test against the baseline. An interim report is written after each held-out arm. A run that hits the cap keeps `complete: false`.
