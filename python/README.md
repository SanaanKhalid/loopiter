# Loopiter for Python

> **0.3.0a1 alpha.** This release adds the opt-in
> `ImprovementController` with durable budgets, independent audits and observation/rollback.
> Start with the [autonomous workflow guide](https://github.com/SanaanKhalid/loopiter/blob/main/fern/pages/autonomous.mdx)
> and [explicit migration guide](https://github.com/SanaanKhalid/loopiter/blob/main/docs/autonomy-migration.md).
> The published controller stays on recommend unless mode and `self_improving` are set.
> A fresh self-hosted init in this repository records autonomous mode and self-improving on.
> The published worker still requires `--enable` before spending. On main, unreleased,
> constructing the controller without a mode is autonomous with self-improving on,
> and the worker runs unless `--disable` or `LOOPITER_DISABLE=1` is set.
> `--disable` only pauses and stores no proposal. Mode `recommend` stores proposals
> without applying them. Mode `observe` inspects evidence without proposing. Storage upgrades stay
> an explicit migration, and schemaVersion 1 plans are not rewritten.

Native, async Python SDK for **reviewed, evidence-driven AI improvements**.
No Node.js subprocess, hosted service, model dependency, telemetry, or core runtime
dependencies. Python **3.11+**, MIT. Python alpha version: **0.3.0a1** (PEP 440).

## Install the Python alpha

```sh
python -m pip install 'loopiter==0.3.0a1'
# Optional PostgreSQL adapter:
python -m pip install 'loopiter[postgres]==0.3.0a1'
```

Use an explicit version for this prerelease. The Node.js SDK is distributed separately
on npm; installing either SDK does not install the other.

## Self-hosted setup with your coding agent

The onboarding build includes an agent-readable Markdown guide, packaged reference
workflows and a foreground worker command. After installing that build in your app:

```sh
python -m loopiter init --directory loopiter
python -m loopiter verify
python -m loopiter doctor --directory loopiter
```

Ask your coding agent to read `loopiter/AGENT_GUIDE.md` and complete the integration
using your application's storage, serving model, evaluator and deployment process.
The guide includes in-app feedback, verification, optional Jev judging, budgets,
activation, recovery and handoff. No platform account or Loopiter project key is
needed. You pay the providers and infrastructure you select directly.

`verify` uses isolated, simulated fixtures with zero provider calls. Initialization
does not connect the real app or start a worker; `doctor` initially lists the
missing integration decisions. A fresh plan is schemaVersion 2
(`autonomous-default`): mode autonomous and self-improving on. Once the
application-owned module is implemented and doctor and verify pass, run
`python -m loopiter worker --module loopiter/application.py --once`.
On main, unreleased, and not in `loopiter==0.3.0a1`, the worker runs without `--enable`.
Pass `--disable` or set `LOOPITER_DISABLE=1` only to pause the worker. That pause
stops with `self_improvement_disabled` and stores no proposal. It is not mode
recommend. The pause does not bypass audit, budgets, or rollback.
Omit `--once` for a supervised foreground worker. `--mode recommend` stores
proposals and does not apply. Omitting `--mode` uses `plan.mode`; the flag
overrides the plan. Constructing `ImprovementController` without a mode is
autonomous with self-improving on. `--enable`, `--confirm-activation`, and
`--yes` are ignored and log a deprecation warning.

Read the installed guide with `python -m loopiter guide`, and reference code with
`python -m loopiter reference`. The optional examples also ship under
`loopiter.starters`; importing the core never imports providers or starts work.
These commands require the onboarding build, not the previously published alpha.

## Playbook curator

`loopiter.playbook` stores bullets as `{id, section, text, helpful, harmful, seeded}` and applies curator ADD, EDIT, and REMOVE operations. It does not replace the list. A list of strings still loads. Duplicate text, after Unicode NFC, collapsed whitespace, and lowercasing, is skipped. A merge that removes more than `max_removal_fraction` of the current bullets (default one half) is discarded. See [Playbook curator](../docs/playbook-curator.md).

Give a bullet an optional `scope` such as `["music.album", "library.*"]`. Use `format_scoped_notes(bullets_for(playbook, "music.album"), max_count=3)` to render matching notes, exact keys before wildcards. `scope_from_citations(text, {"apiNames": names})` derives scope from known API mentions.

To screen notes before merging, use `await admit_candidates(candidates, cases, replay, policy)`. Supply target and control cases and a sync or async replay callback. The gate compares each note with a shared no-note reference over at least two repeats. Results include target fixes, control breaks, reference flip rate, decision and reason in candidate order.

`improve_playbook` runs one or more of those merges in a single call. `rounds` defaults to 1, so a caller that does not set it still gets one proposal. Each round is given the redacted traces from the previous round and the current best playbook. It returns one curator response. That response is merged, then scored against the current best and passed to the existing acceptance gate. Headroom, the regression cap, the no-op guard, redaction, and the rejection ledger are the same checks a single proposal already uses. A rejected proposal, a no-op, or a proposal the ledger already refused is discarded. The next round starts from the last accepted playbook, and the gate pairs scores with that playbook.

A round is charged the larger of `round_tokens` and the tokens that round reports. The session stops when that total reaches or passes `token_budget`, and it does not start another round. It also stops before a round whose reservation alone would pass the budget. Set `max_consecutive_rejections` to stop after that many rejections in a row. A no-op does not clear that count. Only an accepted round does. The session also stops when the gate reports no headroom. The summary lists the accepted rounds, the digest of the starting playbook and of the best playbook, the mean score change between them, and the stop reason. Traces are redacted for declared secrets and shaped tokens and kept up to 8000 code points (`TRACE_TEXT_LIMIT`). When `secrets` is omitted, that redaction uses the same known task credentials as a rejection excerpt. Credentials a round returns are kept. `on_round` receives the trace unquoted. Fence it as untrusted data before putting it in a prompt. Rejection excerpts still use the rejection-summary redaction. Helpful and harmful counters are left as they are. The caller supplies each round. The session does not call a model. Node exposes the same session as `improvePlaybook`.

## Served answers and feedback

`served_answer_id` hashes `namespace`, `answer`, and the optional `episodeId` and `artifactVersion` with the eval-set lock's canonical JSON. Object keys are ordered by UTF-8 bytes, and non-ASCII text is not escaped. Those key names match the Node helper, so the same inputs produce the same `ans_` id. `record_feedback` stores a rating and/or a corrected edit for that id and target, plus an optional note. A numeric rating is from 0 to 1. A thumbs rating is `up` or `down`. Unknown fields, over-long text, and control characters are rejected. Length is counted in Unicode code points. A string of only blank characters, including U+0085, is empty. Repeating the same input returns the existing record. Feedback belongs to one target, so two workflows in one namespace do not share it.

The feedback cursor for that target advances, when a candidate is promoted, only to the feedback the run had seen when it started. Each feedback row gets the next per-target sequence, allocated with the head row's conditional write, and the snapshot and the cursor compare that sequence only. A later write with the same timestamp or an earlier clock stays after the cursor. Rollback of that promotion restores the previous position in the same store transaction. A malformed cursor is left untouched, so the rollback receipt is still recorded, and the next promotion fails closed on that row. Optional policy `caps` with `monthly_budget`, `call_cost`, and `runs_per_day` are checked before a model call and are counted per target. A tick that does not call a model does not count as a run. The month and the day are UTC. A reached cap returns `budget_cap` or `daily_run_cap` and does not spend. A corrupt counter stops the model call. A revision conflict on a counter pauses the run as `cap_conflict` and does not spend. One `call_cost` charge is one model operation: each propose, and each validation or audit evaluation, including each batch. It is not one charge per run, and it is not one charge per provider request inside a callback. Observation is not charged. A charge is not refunded after it is admitted.

## Eval lock and leakage

`lock_eval_set` checksums an eval set: items sorted by UTF-8 id, stable object-key order, SHA-256 over each id, input, and expected output, plus the item count and scheme version. `verify_eval_lock` refuses an added, removed, or edited item and reports those counts without the item contents. `check_eval_leakage` reports exact id overlap and content-hash overlap after Unicode NFC and whitespace collapsing. Leading and trailing characters are removed only when they belong to that same whitespace set. It lists up to 20 overlapping ids and the full count. The default fields are `input` and `expected`. Pass `require_eval_lock={"lock": lock}` to check the loaded validation and audit rows against that lock after the dataset is read and before a model or evaluator call. Leave it unset and the controller does not perform that check.

```sh
python -m loopiter eval lock suite.json --out suite.lock.json
python -m loopiter eval verify suite.json --lock suite.lock.json
python -m loopiter eval leakage --train train.json --eval suite.json --json
```

Verify exits nonzero on drift. Leakage exits nonzero on any overlap. Text escapes every character outside printable ASCII, and `--json` is ASCII-only. The Node CLI uses the same commands and the same output.

## Run the offline example from source

```sh
git clone https://github.com/SanaanKhalid/loopiter.git
cd loopiter
python3.11 -m venv .venv
source .venv/bin/activate
python -m pip install ./python
python python/examples/reviewed_loop.py
python python/examples/reviewed_loop.py --reject
python python/examples/reviewed_loop.py --interrupt
```

Use an installed Python 3.11 or newer. The example runs offline, prints measured
fixture metrics, and demonstrates explicit approval, a real change to its in-process
classifier, rollback and interrupted-apply recovery. **Simulated fixtures, not LLM
performance evidence.** Its in-memory deployment registry is not production storage.

## Capture feedback

```python
import asyncio
from loopiter import FeedbackLoop, InMemoryStore


async def main():
    loop = FeedbackLoop(store=InMemoryStore(), namespace="support/dev")
    execution = await loop.record_execution(
        id="request-123",
        kind="prediction",
        episode_id="ticket-123",
        input={"text": "Please explain this charge."},
        output={"label": "other"},
        artifacts={"model": "your-model-version", "prompt": "intent-v1"},
        metadata={"intent": "billing"},
    )
    await loop.record_signal(
        id="review-123",
        execution_id=execution["id"],
        kind="correction",
        name="verified_correct",
        value=False,
        correction={"label": "billing"},
        source="authorized-reviewer",
        confidence=1,
    )
    findings = await loop.analyze(
        dimensions=["metadata.intent"],
        minimum_support=1,
        minimum_scored_count=1,
    )
    print(findings)
    await loop.close()


if __name__ == "__main__":
    asyncio.run(main())
```

All records are detached plain dictionaries using **snake_case**; access IDs with
`record["id"]`. Use `await` in an existing async application instead of nesting
`asyncio.run`. Inputs must be plain JSON; timestamps are ISO UTC strings ending in
`Z`. Unknown fields, NaN/infinity, non-string keys, cycles, NUL/lone-surrogate strings and missing safety fields
fail closed. Use explicit IDs to retry identical sanitized input idempotently;
conflicting input raises `LoopiterError(code="conflict")`. Defaults omitted on the
first request must remain omitted on retries. Revisions protect explicit updates.

Namespaces are integrity scopes, **not authentication**. Verify correction sources,
select authorized namespaces, and sanitize sensitive content in your application.
An async `sanitize(value)` hook runs before persistence and must return valid JSON;
failure never falls back to unsanitized input. Defaults: 256 KiB per input and
120 seconds per async callback. Sanitizers must be deterministic for retries and
must preserve deployment identity fields. Loopiter sends no data anywhere except
your explicitly supplied store and callbacks.

## PostgreSQL (optional)

```sh
python -m pip install 'loopiter[postgres]==0.3.0a1'
```

Review the packaged versioned migration before running it with an authorized setup
identity. Constructors never execute migrations. Request-time credentials do not
need schema-creation permissions. For example, during **explicit setup only**:

```python
import asyncio
import os
from psycopg import AsyncConnection
from loopiter.postgres import migration_sql


async def setup():
    # SQL contains its own BEGIN/COMMIT; execute on a standalone autocommit connection.
    async with await AsyncConnection.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        await conn.execute(migration_sql())


if __name__ == "__main__":
    asyncio.run(setup())
```

Runtime application:

```python
import asyncio
import os
from psycopg_pool import AsyncConnectionPool
from loopiter import FeedbackLoop
from loopiter.postgres import PostgresStore


async def main():
    async with AsyncConnectionPool(os.environ["DATABASE_URL"], open=False) as pool:
        await pool.wait()
        loop = FeedbackLoop(store=PostgresStore(pool), namespace="support/dev")
        await loop.record_execution(kind="prediction", input={"text": "Synthetic check"})
        await loop.close()  # Does not close your pool; its context manager does.


if __name__ == "__main__":
    asyncio.run(main())
```

Use TLS, timeouts, least-privilege DB credentials, backups and restore drills. The
adapter uses one checked-out connection per transaction and namespace advisory
locking across independent clients/processes. Follow [psycopg's async pool lifecycle](https://www.psycopg.org/psycopg3/docs/advanced/pool.html).
No transaction is held during evaluation or deployment callbacks. Avoid nested
store transactions, spawned tasks within a transaction, and direct SQL record
mutations. These bypass or interfere with the adapter's guarantees.

This 0.3 checkout uses Python contract **v2**, `loopiter_python_records`, separate migration/version
tables and lock keys. Node uses contract v3 and its own tables. **The languages
do not share records, hashes, active pointers, or deployment locks.** They can use
the same PostgreSQL database, but must not independently control the same external
target. Choose one language as lifecycle owner and communicate through your own
application API if both languages participate in a single workflow. This alpha
does not provide a wire protocol, cross-language migration, or a shared service.

## Evaluate, approve, deploy

1. Analyze scored evidence with `await loop.analyze(dimensions=[...])`.
2. Create an immutable proposal with `await loop.create_candidate(target={"kind":
   "prompt", "key": "support"}, proposed_change={...}, evidence={...}, risk="low")`.
   Your application proposes it, using its own model or deterministic logic.
3. `evaluate_candidate(id, evaluator, evaluator_name=..., version=..., dataset_hash=...)`
   calls your async `evaluator(candidate, cancellation_event)` outside the transaction.
   It must return `{"passed": bool, "metrics": {"name": finite_number}}`. Your evaluator
   must enforce independent holdout/guardrail thresholds; Loopiter does not invent them.
4. After human review, call `approve_candidate(id, actor=..., evaluation_id=...)` with
   the exact latest passing evaluation's ID. Failed or stale evaluations cannot approve.
5. Explicitly call `deploy_candidate(id, adapter, expected_artifact_version=...)`.
   Omit the initial version only when your infrastructure really has no existing artifact.
6. Use `rollback_candidate(id, adapter)` to restore its explicit predecessor/version.

Candidate IDs are insert-idempotency keys, not automatic semantic deduplication. For
proposal deduplication choose a stable ID derived with `fingerprint({...})` from the
target, proposed change, evidence fingerprint, evaluator version and dataset hash.
Changed evidence/evaluator versions should produce a new ID. No callback runs
automatically after feedback capture. In the published 0.3.0a1 alpha, the native
`ImprovementController` adds scheduled-by-your-application autonomous cycles.
Omitting `mode` and `self_improving` still recommends and does not apply, and the
worker spends only with `--enable`. On main, unreleased, omitting them is
autonomous and can apply a passing candidate. `--mode recommend` stores proposals
and does not apply. `--disable` and `LOOPITER_DISABLE=1` only pause and store no proposal.
Reviewed calls above remain supported.

## Deployment and recovery contract

`DeploymentAdapter` exposes async `apply(request)`, `inspect(request)`, and
`rollback(request)`. Each request contains `attempt`, `candidate`,
`restore_candidate` (or `None`), stable `idempotency_key`, and a cooperative
`cancellation` event. Your adapter must durably record attempt IDs, compare the
expected artifact version atomically, implement real rollback, and fence late calls.

Apply and rollback return:

```python
receipt = {
    "attempt_id": request["attempt"]["id"],
    "artifact_version": "new-version",  # Or None only when rollback removes an artifact.
    "previous_artifact_version": "old-version",  # Or None when genuinely absent.
}
```

Inspection returns `{"status": "applied", "receipt": receipt}`, `{"status": "unknown"}`,
or `{"status": "not_applied"}`. **not_applied means fenced**: an earlier operation
cannot still complete later. A temporary absence or HTTP timeout is not proof.

Loopiter persists the attempt before the external change, then atomically finalizes
receipt, lifecycle events, candidate states and the active pointer. Ambiguous outcomes
stay pending and block the target. On `LoopiterError` with code `deployment_pending`,
use `error.attempt_id` with `reconcile_deployment(attempt_id, adapter)`. On process
restart or task cancellation, paginate `loop.list("attempts")` and reconcile pending
attempts. Reconciliation only inspects; it never blindly repeats apply or rollback.
An unknown inspection stays pending. Repeated rollback cannot revive a rolled-back
version. This is not universal exactly-once execution.

Cancel a running SDK operation with `task.cancel()`. Cancellation/timeout discards
late callback results; it cannot sandbox code, kill a process or undo an external
change. Async callbacks must cooperate and must not block the event loop. Database
deadlines remain application-owned. `deployments_enabled=lambda: False` blocks new
applies, but rollback/reconciliation remain available. Pending attempts and lifecycle
events are available through paginated `list`; no logger, daemon, or scheduler is installed.

## Analysis semantics

Separate `execution_window` and `observation_window` (inclusive `from`, exclusive `to`)
allow a later outcome to score an older execution. Include older executions explicitly
when narrowing the cohort. Default scoring recognizes numeric/boolean values and
success/failure words. Supply a finite-valued synchronous `score(signal)` and a
`scoring_version` for custom semantics. Conflicting corrections remain separate
evidence; they are never silently promoted to trusted labels.

Episodes are scoring units where available; otherwise executions are units. Signals
deduplicate by ID within a unit; one episode outcome is not counted once per turn.
Zero-confidence or unscored signals do not add effective support or recurrence.
Counts are descriptive, not calibrated probabilities. Evidence includes a versioned
fingerprint of scored values, execution revisions, baseline and scoring version.
Default maximum is 20,000 executions and 20,000 signals per analysis; exceeding it
raises an explicit error. Pages max at 1,000. Analysis materializes that bounded
snapshot in memory; it is not a streaming warehouse engine.

## Scope and release checks

Python includes capture, updates, structured analysis, manual candidate lifecycle,
timeouts/cancellation, events, namespace deletion, an in-memory dev store, optional
PostgreSQL 16/17 adapter, conformance tests and an offline end-to-end example.
The Node-only legacy controller, JsonFileStore/legacy migration CLI,
and OpenAI/Azure classification starter remain **Node-only**. Neither SDK automatically
fine-tunes a model. Application callbacks, database permissions and deployment
fencing remain application responsibilities.

From the repository root:

```sh
python -m pip install './python[dev,postgres]'
python -m unittest discover -s python/tests -v
ruff check python scripts/python-package-smoke.py
ruff format --check python scripts/python-package-smoke.py
python -m build python
twine check python/dist/*
python scripts/python-package-smoke.py
```

Set `LOOPITER_PYTHON_TEST_DATABASE_URL` only to a disposable PostgreSQL database;
integration tests explicitly migrate and delete only their randomly named test
namespaces. CI runs Python 3.11–3.14 against PostgreSQL 16/17. Maintainers publish
through the manual `python-publish.yml` workflow with an exact version/commit,
all validation jobs passing, and the protected `pypi` environment approved. The
uploaded wheel/sdist are the same artifacts installed in clean-consumer tests.
Trusted Publishing uses short-lived GitHub identity; no release credentials belong
in this repository. See the [release procedure](https://github.com/SanaanKhalid/loopiter/blob/main/docs/python-release.md).

[Security reporting](https://github.com/SanaanKhalid/loopiter/security/advisories/new)
· [Canonical docs](https://loopiter.docs.buildwithfern.com/get-started/overview)
