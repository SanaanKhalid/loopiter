# Benchmarks

`kb-qa/` is the synthetic offline and live harness. `ifbench/` and `hotpotqa/`
are public-dataset siblings. `appworld/` drives the AppWorld code-agent
benchmark through a local Python bridge and adds a playbook candidate. They
reuse the kb-qa live-safety helpers and do not change that harness. Their
READMEs describe the pins and the arms. Results are internal.

## Public acceptance gate

HotpotQA and IFBench keep a candidate when the lower bound of a two-sided
paired bootstrap interval on (candidate − incumbent), over the same items, is
above `minimumEffect`. The default effect is 0. The default confidence is
0.90, which uses the same cutoff as a one-sided 95% bound. The default resample
count is 2000, the maximum is 100000, and the resample seed is fixed. Items are
sorted by id before resampling. Validation and audit use that rule. A
`minimumItems` guard can require more items before the interval is used; the
default is 0. A confidence policy also requires a minimum number of decisive
items, rows where the two scores differ. That default is 5 at confidence 0.90, the smallest unanimous decisive
count whose one-sided sign-test tail falls under the interval tail. A
confidence policy cannot set a lower decisive minimum.
Fewer decisive items is `insufficient`: the candidate is not served and the
failure stop is not incremented. `compare()` also requires the policy's
validation and audit unit counts, which must be at least that floor.
`decisiveFloor: "headroom"` caps the decisive count at the items the incumbent
has not solved. The sign-test count stays the ceiling. A short headroom whose
bootstrap upper bound is still at or above `minimumEffect` stays insufficient.
An upper bound below `minimumEffect` is a rejection. A decisive count below
the headroom requirement is also a rejection when the point estimate is a net
loss, even when that upper bound only ties `minimumEffect`. `maxRegressions` rejects
a candidate that makes more solved items worse than that count. The public
benchmark policy leaves both unset, so its call plan is unchanged. The AppWorld
playbook sets the headroom cap and a regression limit, and its decision file
keeps the ledger of rejected edits.
The public benchmark harness does not enable the optional noise floor yet.
Its call plan and reservations stay the two-score validation and audit passes.
It also does not enable retention. That check needs no extra model calls, but
it is not wired here, so a benchmark decision log does not record it. `explain`
shows `not_measured` when a decision has no retention result.

The benchmark opts in with `objective.acceptance: "confidence"`. That is
intended. Immediate mode still requires the paired point estimate to meet
`minimumImprovement`. That check is not applied to the confidence interval's
lower bound; the lower bound still has to clear `minimumEffect`. The product
default, including onboarding, keeps the fixed margin for policies that do
not opt into `confidence`. `confidence` is valid only for an immediate
rollout with no custom audit method. Canary observation is unchanged and
still compares its lower bound with `minimumImprovement`.

Paired items take precedence when a caller also passes unpaired counts.
Unpaired counts are the path for aggregate reports that have no item scores.

If a one-shot rewrite exists, it is the first controller candidate. Its audit
rows are the first half of the audit split, sorted by id. An odd count gives
the one-shot the extra row (`ceil(n / 2)`); the follow-up scores the rest, so
those rows are not reused. Each phase's minimum audit count is the half it
scores. Both candidates go through the controller's unit counts, guardrails,
and budget ledger. The served prompt is the accepted candidate with the highest
paired effect on its audit round. An equal effect keeps the earlier round, then
the id in byte order. A rejected round does not replace it. A production
rollback drops the candidate that was undone and serves the best one that
remains. A decision log that only records `rolled_back`, without those ids,
still drops the latest accepted candidate.

`--validation-rows` and `--audit-rows` override those two sizes on `--live`,
`--estimate`, and `--fixtures`. See the flags table. Held-out is not
configurable. `--rows` and `--smoke` still cap every split after those sizes
are chosen. The run stops before any model call when the pool cannot supply
the requested optimization, validation, audit, and production rows disjoint
from held-out.

The harness writes a decision log beside a report when `--out` is set
(`report.json` produces `report.decisions.json`). Each seed records, per
round, the candidate id, a prompt hash, the split, per-item scores for the
candidate and the incumbent, the rule parameters, the confidence decision,
and the point-estimate margin check. It also records the split sizes, the
controller transitions with timestamps, and the cause of a production
rollback. `previous_version_restored` remains the rollback outcome. This
harness also stores the prompt text beside the hash. The published SDKs do
not expose that switch, and `explain` reads the rounds either way.

Replay that log with no model calls:

```sh
node dist/benchmarks/public/replay.js path/to/report.decisions.json
```

It prints the served candidate and the baseline for each seed, and exits
non-zero if a recomputed decision differs from the log.

`rescore.js` reads a saved aggregate report and prints Wilson and Newcombe
bounds from the per-seed totals. That is an aggregate sanity check. It is not
a replay of the acceptance gate. The run report stores per-question outcomes
and the paired headline from the analysis plan. Rescore does not recompute
that headline.

## Eval lock

HotpotQA and IFBench each commit a lock for the fixture eval split, next to
the fixture train and eval files. Those files are produced from the fixture
builders in this repository. The offline harness checks the lock after it
loads the fixtures and before it scores anything. A drifted fixture split
stops the process there.

The full pinned rows are not stored in the repository. HotpotQA commits
`pinned-eval.lock.json` for its 1000-row sample. Cache load requires that file
and stops before returning the rows when it is missing or the loaded split
differs. IFBench checks `pinned-eval.lock.json` only when that file is present.
The check does not change the call plan, the reservations, or the budget.

CI runs `loopiter eval verify` and `loopiter eval leakage` on the fixture
files, and the same commands through `python -m loopiter`. Leakage compares
the fixture train file with the fixture eval file. Verify exits nonzero on
drift. Leakage exits nonzero on overlap.

## Analysis plan

HotpotQA and IFBench reports follow [analysis-plan.md](analysis-plan.md). The
plan is fixed before a run. It names the primary metric, the arms, the paired
bootstrap and the exact McNemar test, alpha 0.05, and the headline rule. A
result is an improvement, a regression, no difference, or safe, never
regresses. Safe, never regresses means the paired CI lower bound is at or
above the non-inferiority margin of −0.01. The report generator applies that
rule. It does not choose a different one from the results.

The headline collapses each question across completed seeds, then resamples
question ids. n is the question count. The three secondary comparisons use a
Holm correction. The per-seed bootstrap stays on each arm as a secondary
interval. Each held-out question is stored per arm
and per seed with its id, a correct bit, and a failure bit. Each arm also
reports network, timeout, 5xx, refusal, and parse counts. The prompt-sensitivity
score is the range of pooled held-out accuracy across the prompt arms. The
plan defines that score.

A live run writes its report when paired analysis fails. The headline,
comparisons, and prompt sensitivity are null, and `analysisError` is the
message. The process logs that failure and exits non-zero. Raw held-out items
are also saved after every seed, including a seed that fails, to
`<out>.questions.json`. That file is written to a temporary file in the same
directory and renamed into place, so a crash does not leave a partial file.

The arms are the frozen baseline, a hand-written strong prompt, the one-shot
rewrite, and the served controller prompt. The strong prompt is scored on the
same held-out items and seeds. HotpotQA held-out is 1000 rows from the same
validation shuffle. IFBench held-out stays the official test set.

The controller arm scores a held-out prompt once. When the served prompt hash
matches the frozen baseline, that seed reuses the baseline held-out result and
records `servedReused`. The ungated prompt does the same when its hash matches,
and records `ungatedReused`. A reused arm pairs identically with the baseline,
so the paired difference on each question is zero. A prompt that differs is
scored on its own. The call plan still counts a candidate that differs from
the baseline, which is the larger case. The benchmark harness is Node-only.

# Offline benchmark

Phase 0 compares a **frozen baseline** (no improvement) with an **autonomous candidate**
on one synthetic task. The candidate is the SDK `ImprovementController` in
`autonomous` mode with `selfImproving: true`. Its normal validation, audit, and
observation gates decide whether a change is kept.

The harness makes no network calls and does not spend money. Model calls are
seeded mocks with fixed token footprints. A configurable price table turns those
tokens into simulated USD so a later run can plug in real rates.

Python has the same controller, but this harness is Node-only. A Python port of
the same protocol is a follow-up; it is not running in CI.

This directory is part of the repository. It is not included in the published
npm package.

## Task

Internal knowledge-base QA, in the same style as the autonomous prompt example.

- The artifact is a short KB fragment (`id=passage` lines). That fragment is the
  only thing the loop is allowed to change.
- Retrieval is a frozen keyword lookup. It does not read the artifact. A hit
  returns the named passage and a distractor. Near-miss facts are similar
  entities with different values (staff vacation versus contractor vacation).
  Multi-hop questions need two passages. Some questions miss retrieval or are
  out of scope; the fragment cannot make those correct.
- Train rows are the controller's optimization partition (the proposer sees these).
- Dev rows are the validation and audit partitions. Audit is a pre-deploy gate,
  not the final score.
- The held-out test split is scored only after the loop finishes. It is not passed
  to `dataset`, `propose`, or `evaluate`.

The mock proposer writes train labels into the passages a hit actually names.
It leaves misses and out-of-scope rows alone. The mock answerer reads those
passages, then sometimes slips. The slip is a seeded draw: same seed and
question always slip the same way, and a different seed does not. A slip uses
the distractor or returns only the first fact of a multi-hop question. Because
some rows are unfixable and the mock is imperfect, held-out success stays below
the ceiling. The rates are whatever that mixture produces.

Default seeds are 1 through 5. Latency and token bills are deterministic. The
per-seed success rates are not.

## Run locally

From the repository root, with Node.js 22 or 24:

```sh
npm ci
npm run benchmark:offline
```

That builds the SDK and runs five seeds. The process exits non-zero if the
regression check or the budget check fails.

Write a report:

```sh
npm run build
node dist/benchmarks/kb-qa/run.js --seeds 5 --out reports/offline-kb-qa.json
```

Useful flags:

| Flag | Default | Meaning |
| --- | --- | --- |
| `--seeds` | `5` | Number of seeds, starting at `--seed-start` (default `1`) |
| `--per-run-usd` | `1` | Simulated cap for one arm of one seed |
| `--total-usd` | `5` | Simulated cap for the whole comparison |
| `--tolerance` | `0` | Allowed held-out drop below the baseline, in rate points |
| `--bootstrap` | `2000` | Bootstrap resamples |
| `--bootstrap-seed` | `17` | Bootstrap RNG seed |
| `--out` | stdout | JSON path. A `.md` summary is written beside it |
| `--validation-rows` | `150` | HotpotQA and IFBench validation rows on `--live`, `--estimate`, and `--fixtures`. An integer from 1 to 10000. Omitted, a full run stays at 150 and a fixtures run keeps its fixture split. Held-out is not configurable |
| `--audit-rows` | `300` | HotpotQA and IFBench audit rows for those same modes. An integer from 2 to 10000. Omitted, a full run stays at 300. The one-shot rewrite scores the first `ceil(n / 2)` audit rows by id; the follow-up scores the rest |

`--live` does not run unless `LOOPITER_BENCH_ALLOW_LIVE=1` is also set.
`LOOPITER_BENCHMARK_LIVE=1` alone is still refused. The Phase 0 command never
calls a provider. See [Phase 1](#phase-1-live-runbook) for the opt-in path.

Unit tests for the intervals, the spend ledger, and the check rules:

```sh
npm test
```

CI also runs the five-seed harness in the `offline-benchmark` job. A failed
regression check or budget check fails that job.

## How to read the report

The JSON file is the source of truth. The Markdown file is the same result in a
short table.

- `arms.baseline` is the frozen KB, scored on the held-out split.
- `arms.candidate` is whatever artifact is still served after the autonomous loop
  and its gates. Held-out scoring uses that served artifact.
- `heldOutSuccessRate` is the mean of the per-seed rates.
- `bootstrap` is the primary 95% interval. It resamples seeds with replacement and
  takes a percentile interval of the mean (linear interpolation between order
  statistics, the same index rule as NumPy's default percentile). The seed is the
  unit because seeds are the repeated runs. Seed rates differ, so the interval
  has width. An interval collapses to a point only when every seed rate is the
  same.
- `wilsonPooled` is a Wilson score interval on the pooled held-out trials, using
  z = 1.959963984540054. It treats items as i.i.d. Bernoulli trials. That is a
  convenience view of this balanced synthetic set, not a claim about production
  traffic.
- `spend` is simulated tokens times the price table, in integer micro-USD, plus
  the matching simulated latency. It is not a provider invoice. The placeholder
  table prices `gpt-5.4-mini` at $1 per million input tokens and $4 per million
  output tokens.
- `comparisonBudget.adhered` is true when the comparison stayed inside the
  configured caps.
- `passed` is true only when the comparison stayed inside its caps, both checks
  below passed, every autonomous seed finished in `completed`, and the candidate's
  mean held-out rate is above the frozen baseline. This synthetic task is expected
  to improve. A real loss on a later task would be reported the same way and would
  fail the process until the expectation is changed on purpose.

### Regression check

Two injected cases, both required:

1. A deliberately harmful KB (every passage wrong, including passages the baseline
   had right). The validation gate must reject it (`no_improvement` /
   `validation_failed`) so the served artifact stays the baseline. The report also
   scores that harmful fragment off to the side. That counterfactual held-out rate
   has to be worse than the baseline by more than the tolerance, otherwise the
   injection was not actually harmful. The served rate must stay within tolerance
   of the baseline.
2. A candidate that would pass offline gates, with production observation forced
   to fail. The observation guardrail must roll it back (`rolled_back` /
   `previous_version_restored`). The served version must be the baseline version,
   and served held-out success must stay within tolerance of the baseline.

Tolerance is an absolute rate. `0` means the served rate cannot be lower than the
baseline at all.

### Budget check

A separate pair of runs uses caps set from the mock price of a few calls:

- the per-run cap fits the proposal plus two answer calls
- the total cap fits one such run plus a proposal and one more answer call

The first run must stop on `per_run_cap`. The second must stop on `total_cap`.
Charged spend must stay at or under both caps, each run must refuse at least one
further call, and neither run may finish as `completed`. The loop stops because
the mock throws `spend_cap` before recording the call that would exceed the cap.

## Phase 1 live runbook

Phase 1 compares the same two arms as Phase 0, frozen baseline versus the
autonomous candidate, on the same splits. It calls Azure OpenAI through the
Responses API (`/openai/v1/responses`), which is the provider surface already
used by `AzureOpenAIProvider`. The deployment name defaults to `gpt-5.4-mini`.

Results are internal only. Do not publish them, attach them to a release, or
commit them. Reports and the spend ledger are written under `reports/kb-qa-live/`,
which is gitignored.

The default `benchmark:offline` command never calls a provider. A live process
starts only when both `--live` and `LOOPITER_BENCH_ALLOW_LIVE=1` are present.
Missing prices, caps, or credentials refuse the process before any request.
There are no baked-in prices or caps.

### Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `LOOPITER_BENCH_ALLOW_LIVE` | live run | Must be `1` |
| `AZURE_OPENAI_ENDPOINT` | live run | HTTPS resource origin, no path and no credentials |
| `AZURE_OPENAI_API_KEY` | live run | API key. Never printed, logged, or stored |
| `AZURE_OPENAI_DEPLOYMENT` | no | Deployment name. Default `gpt-5.4-mini` |
| `AZURE_OPENAI_API_VERSION` | no | Query value. Default `v1` (the documented Azure OpenAI v1 Responses API) |
| `LOOPITER_BENCH_PRICE_INPUT_PER_1M` | live run and `--estimate` | USD per 1M uncached input tokens |
| `LOOPITER_BENCH_PRICE_OUTPUT_PER_1M` | live run and `--estimate` | USD per 1M output tokens |
| `LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M` | live run | USD per 1M cached input tokens. Required because Responses usage can report them |
| `LOOPITER_BENCH_TOTAL_CAP_USD` | live run | Cumulative cap across invocations. A Phase 1 ceiling of 150 USD is the planned budget |
| `LOOPITER_BENCH_WARN_USD` | live run | Warn once when cumulative spend crosses it. A Phase 1 warning of 100 USD is the planned mark |
| `LOOPITER_BENCH_INVOCATION_CAP_USD` | live run | Cap for this process only |
| `LOOPITER_BENCH_REASONING_EFFORT` | no | `reasoning.effort` on each request. Default `low`. Accepted values: `none`, `minimal`, `low`, `medium`, `high`. `minimal` is for deployments that accept it. `omit` leaves the field off. Anything else refuses to start |
| `LOOPITER_BENCH_PREDICT_MAX_OUTPUT_TOKENS` | no | `max_output_tokens` for an answer. Default `256`. A finite integer greater than zero |
| `LOOPITER_BENCH_PROPOSE_MAX_OUTPUT_TOKENS` | no | `max_output_tokens` for a proposal. Default `1024`. A finite integer greater than zero |
| `LOOPITER_BENCH_MAX_TPM` | no | Tokens per rolling minute, using the realistic reservation (bytes/4 plus the output bound). The pacer uses 90% of this value so a full window is less likely to return HTTP 429. Unset or `0` turns token pacing off. Any other value must be a finite integer greater than zero. Live commands also accept `--max-tpm`, which overrides this variable. The same limit is honored by the KB-QA, HotpotQA, and IFBench live commands |
| `LOOPITER_BENCH_MAX_RPM` | no | Requests per rolling minute, shared by every call in the run and applied with the token pacer. The pacer uses 90% of this value. Unset or `0` leaves request pacing off, which is the previous behavior. Any other value must be a finite integer greater than zero. `--max-rpm` overrides this variable |
| `LOOPITER_BENCH_NETWORK_ATTEMPTS` | no | Sends for one transient network error, timeout, or HTTP 500, 502, 503, or 504, including the first send. Default `4`. A finite integer greater than zero. `--network-attempts` overrides this variable. Each sent attempt is still held at the spend ceiling, and the total and per-invocation caps remain the hard bound |
| `LOOPITER_BENCH_NETWORK_FAILURES` | no | Consecutive calls that exhaust that attempt budget before the run stops. Default `5`. A finite integer greater than zero. `--network-failures` overrides this variable |
| `LOOPITER_BENCH_MAX_RETRY_WAIT_SECONDS` | no | Cap on each 429 wait. Default `60`. A finite integer greater than zero |
| `LOOPITER_BENCH_MAX_429_RETRIES` | no | Extra attempts after HTTP 429. Default `1000`, a fuse. A rate-limited request stops when its wait budget runs out first. A finite integer greater than zero |
| `LOOPITER_BENCH_REQUEST_TIMEOUT_SECONDS` | no | Per-request abort. Default `120`. A timed-out request is retried within the existing attempt limit. A longer timeout may need a smaller `LOOPITER_BENCH_NETWORK_ATTEMPTS` so the reserved sends still fit the controller step cap |
| `LOOPITER_BENCH_MAX_TOTAL_WAIT_SECONDS` | no | Cap on retry wait for one model call. Pace waits are not counted. Default `900`. The run stops with a clear message instead of waiting longer |
| `LOOPITER_BENCH_STALL_MINUTES` | no | Exit if a live run records no attempt, ledger write, or retry for this many minutes. Default `10`. The value must be at least 2 × the 60 second pace window plus the attempt deadline, so one pace wait and one slow request cannot trip it. A shorter value refuses to start. A ref'd watchdog, so a stalled socket cannot silence it |

Do not put the key in the shell history if that is a problem for you, and do
not echo it. The process redacts the key and `api-key` / `Authorization` header
values from errors. It does not log request headers.

### Estimate, then smoke, then the full run

`--estimate` prices the harness call plan and makes no provider calls. It does
not need a key, an endpoint, or the allow flag. It still needs the input and
output prices. It prints the smoke plan (1 seed, 14 rows in each split) and the
full plan (seeds 1–5, every row). Input tokens are `ceil(UTF-8 bytes / 4)` of
each request body, including `reasoning` when it is sent. Output tokens are the
`max_output_tokens` bound sent on that call (256 for an answer, 1024 for a
proposal, unless the output-bound variables override them). `--estimate` uses
those same bounds for the dollar projection and for the wall-time line.
`pace tokens` is that input estimate plus the output bound. `projected wall
minutes` is how long the TPM window needs for those pace tokens when
`LOOPITER_BENCH_MAX_TPM` is set. The projection uses 90% of that cap, matching
the pacer, and `pacing off` when it is not set. The spend
ceiling is still one input token per request byte plus the output bound, and
it is not the wall-time rate. The candidate side of the plan is
about 12× the baseline call count on the full split: one proposal, a paired
validation pass, a paired audit pass, production observation, and held-out
scoring.

```sh
LOOPITER_BENCH_PRICE_INPUT_PER_1M=0.75 \
LOOPITER_BENCH_PRICE_OUTPUT_PER_1M=4.5 \
node dist/benchmarks/kb-qa/run.js --estimate
```

Smoke is the same small plan, actually executed. It is meant to stay around
$5 or below at typical mini-model rates. Set the caps before either live
command. Example caps below are the planned Phase 1 budget, not defaults:

```sh
export LOOPITER_BENCH_ALLOW_LIVE=1
export AZURE_OPENAI_ENDPOINT=https://YOUR_RESOURCE.openai.azure.com/
export AZURE_OPENAI_API_KEY=...
export LOOPITER_BENCH_PRICE_INPUT_PER_1M=0.75
export LOOPITER_BENCH_PRICE_OUTPUT_PER_1M=4.5
export LOOPITER_BENCH_PRICE_CACHED_INPUT_PER_1M=0.075
export LOOPITER_BENCH_TOTAL_CAP_USD=150
export LOOPITER_BENCH_WARN_USD=100
export LOOPITER_BENCH_INVOCATION_CAP_USD=25
npm run build
node dist/benchmarks/kb-qa/run.js --live --smoke
node dist/benchmarks/kb-qa/run.js --live --seeds 5
```

`--rows N` caps every split at N rows. `--seeds N` limits how many seeds run,
starting at `--seed-start` (default 1). `--stop-at-warn` stops before the next
call once cumulative spend has reached `LOOPITER_BENCH_WARN_USD`. A normal run
prints a `WARN` line and records `warn.marker` in the report, then continues
until a hard cap.

Before each request the process prices a worst case: one input token per
request byte, plus the `max_output_tokens` bound, at the higher of the input
and cached prices. If that worst case would pass the total cap or the
per-invocation cap, the call is not sent and the report is partial. Every
attempt, including a retry, is added to the ledger. The ledger is
`reports/kb-qa-live/ledger.json`. A hold for the worst case is written before
the request and replaced with the usage from the response when the response
includes it. Failed attempts without usage keep the worst-case amount so a
retry cannot be free. Each request sets `max_output_tokens` and, unless
`LOOPITER_BENCH_REASONING_EFFORT=omit`, `reasoning.effort` (default `low`).
A reasoning model can spend the whole output bound before it emits the label
and return status `incomplete` with `incomplete_details.reason` of
`max_output_tokens`. The run stops and the report's `stopped.message` includes
that reason. It does not include headers or the API key. Use `minimal` when
the deployment accepts it, or raise the answer bound, if that happens. Each
request is aborted after `LOOPITER_BENCH_REQUEST_TIMEOUT_SECONDS` (default 120).
A timeout counts as a retryable attempt. The controller step that runs
`evaluateBatch` or `observe` is calls × reserved attempts × one send, plus the
retry sleep each call can actually spend. One send is the request timeout plus
two pace windows plus the ledger time. That sleep is the smaller of the
per-call wait cap and `(network retries + 429 retries) × max retry wait`.
Reserved attempts are the network attempt budget plus the 429 retries. The
per-attempt abort stays at least the request timeout plus 60 seconds of pacing
and 15 seconds of ledger time. The controller accepts a step of up to 2 hours.
A plan that still does not fit is refused. The tick deadline covers that step. A per-request timeout,
a transient network failure whose cause is `ECONNRESET`, `ETIMEDOUT`,
`ECONNREFUSED`, `EAI_AGAIN`, or `UND_ERR_SOCKET` (including a socket hang up),
and HTTP 500, 502, 503, and 504
are retried up to `LOOPITER_BENCH_NETWORK_ATTEMPTS` (default 4), with exponential backoff and jitter. A listed server error's
`Retry-After` is honored. HTTP 501, 505, other 5xx, and every 4xx except 429 are not retried. That wait stays inside the per-call wait cap. When
those attempts run out, the current seed fails and later seeds still run. The total and per-invocation spend caps still refuse the next send.
`LOOPITER_BENCH_NETWORK_FAILURES` (default 5) stops the run after that many
calls in a row exhaust this budget, including exhausted 5xx calls, so a real
outage still stops cleanly. HTTP 429 keeps its own retry budget. A bare
`fetch failed`, `ENOTFOUND`, and TLS or certificate errors stop the run. Each retry logs the error class, waits with
the same exponential backoff and jitter as a 429 that has no `Retry-After`,
and is still checked against the spend cap before it is sent. HTTP 4xx other
than 429, and any other error, stop the run. A model refusal or a completed
response with no structured text is thrown as an incomplete output with reason
`refusal` or `empty_output` and no response text. This KB-QA run still stops
on that error. The public benchmarks score the row as 0 and continue. HTTP 429 is retried until a time budget runs out, not for a fixed 6 attempts.
The budget is 10 minutes for an ordinary request and one extra minute per
10,000 reserved tokens, up to 30 minutes, and it is also capped by
`LOOPITER_BENCH_MAX_TOTAL_WAIT_SECONDS`. `LOOPITER_BENCH_MAX_429_RETRIES`
remains a fuse. The wait uses `retry-after-ms`, then `Retry-After` (seconds or
an HTTP date), then the latest `x-ratelimit-reset-*` header. With none of
those, the wait is exponential backoff with full jitter. Each wait is capped
by `LOOPITER_BENCH_MAX_RETRY_WAIT_SECONDS`. The budget sums those waits, so a
wall-clock jump does not consume it, and the stall watchdog treats the planned
backoff as progress. A stop signal interrupts the wait. A 429, and any other
4xx that returns no token usage, releases the pre-call spend reservation and
costs $0. The report counts those rejected attempts. A timeout or a dropped
connection after the request was sent still costs the full ceiling.
Retry wait for a single model call, not including pace waits, is capped by
`LOOPITER_BENCH_MAX_TOTAL_WAIT_SECONDS` (default 900). Crossing that cap stops
the run with a clear message instead of waiting longer. Each attempt also has
a hard deadline covering pace, the ledger write, the request, the body read,
and the retry sleep. If nothing records progress for
`LOOPITER_BENCH_STALL_MINUTES` (default 10), a partial report is written and
the process exits. That setting must be at least two pace windows (60 seconds
each) plus the attempt deadline. A shorter value is refused, because a healthy
pace wait plus one slow request would otherwise look like a stall. The progress
ticker stays referenced so a quiet socket cannot leave it unscheduled. A stall
or signal aborts the run before another attempt starts, and that partial report
is the only report written. The stall clock is monotonic. If wall time jumps more
than about 30 seconds ahead of it, the harness logs `host paused ~N s` and does
not count that jump as a stall. Stopping the run reports the candidate as
cancelled. A callback failure keeps a redacted, truncated message. A failed
candidate that is still serving the baseline is not scored again on the held-out
split; the report says `baseline not re-scored`.
Every attempt, including those retries, is checked against the spend caps and
added to the ledger. The pre-call spend check still uses the worst-case
ceiling (one input token per request byte plus the output bound). If the
rate-limit retries run out, the process stops with a partial report that counts the 429
responses and the total wait. When `LOOPITER_BENCH_MAX_TPM` is set, requests
are delayed so the rolling minute of the realistic reservation (bytes/4 plus
the output bound) stays under 90% of that limit. After the response, the reservation
is settled to the actual input plus output tokens. If actual usage is higher,
the difference is debited in the same window. A single request larger than the
limit is sent only while nothing else is in the window. When `LOOPITER_BENCH_MAX_RPM`
is set, the token reservation is taken first and the request slot is taken immediately before the send, so a token wait does not hold a request slot. The rolling minute stays under 90% of that
request limit. Unset request pacing does not wait.
Progress lines print
every 50 attempts and at least every 2 minutes, including while waiting, with
the call count, spend, state, and, once a call has completed, the HTTP 429
responses per completed call. SIGINT or SIGTERM flushes the ledger and
writes a partial report marked interrupted before the process exits. Waits are
not logged with headers or the API key.

### Reset the ledger

Cumulative spend survives later invocations. To start a new budget, stop the
process and delete the ledger file:

```sh
rm -f reports/kb-qa-live/ledger.json
```

Deleting it resets the recorded total to zero. Do that only when you mean to.
A ledger file that cannot be parsed refuses to start, so a corrupt file is not
silently treated as zero spend.

The JSON report is the source of truth for a live run. `passed` is true only
when every seed finished in `completed`, both arms were fully scored, spend
stayed inside the caps, and the candidate's mean held-out rate is above the
frozen baseline. A stopped run is a failure with a partial report, not a crash
that drops the ledger.
