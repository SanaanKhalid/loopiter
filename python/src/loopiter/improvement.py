"""Application-scheduled, opt-in autonomous improvement. No background worker.

Callbacks are cooperative, not sandboxed. External serving adapters must atomically
fence expected versions and inspect ambiguous operations; database leases do not do that.
"""

import asyncio
import json
import os
import re
import sys
from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path
from types import MappingProxyType
from typing import Any
from uuid import uuid4

from . import _validation as v
from .acceptance_gate import (
    is_rejection_reason,
    ledger_blocks,
    load_rejection_ledger,
    load_retention_ledger,
    next_best_ever,
    rejection_edit,
    rejection_proposal_key,
    remember_rejection,
    remember_retention_decision,
)
from .client import FeedbackLoop, _callback
from .eval_lock import read_eval_lock, verify_eval_lock
from .feedback import is_promotion, promote_feedback_cursor, read_feedback_head
from .improvement_evidence import (
    compare,
    minimum_certifiable_audit_units,
    passes_gates,
    prepare_dataset,
    promotion_retention,
    validate_change,
    validate_policy,
)
from .run_caps import admit_model_call, cap_block

TERMINAL = {"completed", "no_improvement", "failed", "timed_out", "rolled_back"}


def rollback_cause(reason):
    """The trigger that started a rollback. The terminal reason stays previous_version_restored."""
    if reason == "observation_timeout":
        return "watch_timeout"
    if reason == "production_guardrail_failed":
        return "error_rate"
    if reason == "retention_regression":
        return "regression"
    return reason


_DISABLE_OFF = {"0", "false", "no", "off"}


def _eval_lock_splits(splits):
    selected = ["validation", "audit"] if splits is None else splits
    if (
        type(selected) is not list
        or not selected
        or any(name not in ("validation", "audit") for name in selected)
        or len(set(selected)) != len(selected)
    ):
        v.fail("invalid_input", "require_eval_lock splits must be validation or audit.")
    return selected


def _audit_notes(policy, gate):
    if gate["outcome"] == "insufficient":
        return f"Insufficient decisive items ({gate['decisive']} of {gate['required']}); not a rejection."
    if policy.get("audit_method"):
        method = policy["audit_method"]
        return f"Trusted application audit: {method['name']}@{method['version']}"
    if policy["objective"].get("acceptance") == "confidence":
        return "Paired bootstrap lower bound; independent units required."
    return "Fixed-sample paired Hoeffding; independent units required."


def _acceptance_record(split, candidate_id, gate, policy):
    return {
        "split": split,
        "candidate_id": candidate_id,
        "outcome": "insufficient",
        "reason": "insufficient_decisive",
        "decisive": gate["decisive"],
        "required": gate["required"],
        "effect": gate["improvement"],
        "lower": gate["lower"],
        "upper": gate["upper"],
        "threshold": policy["objective"].get("minimum_effect", 0),
    }


def improvement_work_disabled(environment=None):
    """Any non-empty LOOPITER_DISABLE except 0, false, no, or off pauses improvement work."""
    environment = os.environ if environment is None else environment
    raw = environment.get("LOOPITER_DISABLE", "")
    raw = "" if raw is None else str(raw).strip().lower()
    if not raw:
        return False
    return raw not in _DISABLE_OFF


_ambiguous_disable_warned = False


def warn_ambiguous_improvement_disable(environment=None):
    """enable and enabled still disable. Warn once per process so that is not silent."""
    global _ambiguous_disable_warned
    environment = os.environ if environment is None else environment
    shown = environment.get("LOOPITER_DISABLE", "")
    shown = "" if shown is None else str(shown).strip()
    if shown.lower() not in {"enable", "enabled"} or _ambiguous_disable_warned:
        return
    _ambiguous_disable_warned = True
    print(
        f"warning: LOOPITER_DISABLE={shown} disables improvement work. "
        "It does not turn work on. Unset it, or set 0, false, no, or off, "
        "to leave improvement work running.",
        file=sys.stderr,
    )


STATES = (
    "waiting_for_evidence proposing evaluating selected deploying observing completed "
    "no_improvement paused failed timed_out reconciliation_required rolling_back rolled_back"
).split()
DEFAULT_STEP_MS = 120_000
DEFAULT_TICK_MS = 600_000
MAX_STEP_MS = 7_200_000
MAX_TICK_MS = 7_260_000
# First pre-deployment timeout is retried. The next one ends the run as timed_out.
STEP_TIMEOUT_ATTEMPTS = 2


def _load_failure_rules():
    raw = Path(__file__).with_name("failure_detail_rules.json").read_text(encoding="utf-8")
    data = json.loads(raw)
    compiled = []
    for rule in data["rules"]:
        flags = re.ASCII
        if "i" in rule["flags"]:
            flags |= re.IGNORECASE
        replacement = rule["replace"].replace("$", "\\")
        compiled.append((re.compile(rule["pattern"], flags), replacement))
    return data["inputMax"], data["outputMax"], tuple(compiled)


_FAILURE_INPUT_MAX, _FAILURE_OUTPUT_MAX, _FAILURE_RULES = _load_failure_rules()
_FAILURE_SPACE = re.compile("[\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]")


_DETAIL_UNAVAILABLE = "[detail unavailable]"
_CAPTURE_PRIVATE_KEY = re.compile(
    r"-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----",
    re.ASCII,
)
_CAPTURE_BEARER = re.compile(r"\bBearer\s+[A-Za-z0-9+/_.=~-]+", re.IGNORECASE | re.ASCII)
_CAPTURE_BASIC = re.compile(
    r"\b[Bb][Aa][Ss][Ii][Cc]\s+(?![a-z]+\b)[A-Za-z0-9+/_.=~-]+",
    re.ASCII,
)
_CAPTURE_TOKEN = re.compile(
    r"\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b",
    re.ASCII,
)
_CAPTURE_USERINFO = re.compile(r"(https?://)[^\s/@:]+:[^\s/@]+@", re.IGNORECASE | re.ASCII)
_CAPTURE_LABELED = re.compile(
    r"((?:password|api[_-]?key|access[_-]?token|secret)\s*[=:]\s*)[^\s&,;]+",
    re.IGNORECASE | re.ASCII,
)


def _capture_redact_text(value):
    """Apply capture redaction before the error-text rules."""
    value = _CAPTURE_PRIVATE_KEY.sub("[REDACTED]", value)
    value = _CAPTURE_BEARER.sub("Bearer [REDACTED]", value)
    value = _CAPTURE_BASIC.sub("Basic [REDACTED]", value)
    value = _CAPTURE_TOKEN.sub("[REDACTED]", value)
    value = _CAPTURE_USERINFO.sub(r"\1[REDACTED]@", value)
    return _CAPTURE_LABELED.sub(r"\1[REDACTED]", value)


def failure_detail_text(text):
    """Sanitize error text, then truncate."""
    bounded = _FAILURE_SPACE.sub(" ", text[:_FAILURE_INPUT_MAX])
    redacted = _capture_redact_text(bounded)
    for pattern, replacement in _FAILURE_RULES:
        redacted = pattern.sub(replacement, redacted)
    redacted = redacted.strip()
    if len(redacted) <= _FAILURE_OUTPUT_MAX:
        return redacted
    return redacted[: _FAILURE_OUTPUT_MAX - 3] + "..."


def _exception_text(exc):
    """Full text Python can carry, including a cause, before sanitizing."""
    parts = []
    seen = set()
    current = exc
    while isinstance(current, BaseException) and id(current) not in seen:
        seen.add(id(current))
        parts.append(str(current))
        current = current.__cause__ if current.__cause__ is not None else current.__context__
    return "\n".join(part for part in parts if part)


def _safe_detail(text):
    try:
        clean = failure_detail_text(text).strip()
    except Exception:
        return _DETAIL_UNAVAILABLE
    return clean or _DETAIL_UNAVAILABLE


def _failure_detail(exc):
    if not isinstance(exc, BaseException):
        return ""
    try:
        raw = _exception_text(exc)
    except Exception:
        return _DETAIL_UNAVAILABLE
    if not raw.strip():
        return ""
    return _safe_detail(raw)


def _plus(time, ms):
    return (v.timestamp(time) + timedelta(milliseconds=ms)).isoformat().replace("+00:00", "Z")


@dataclass(frozen=True)
class CallbackContext:
    operation_id: str
    cancellation: asyncio.Event
    meter: Callable
    configuration: Any = None


@dataclass(frozen=True)
class ImprovementWorkflow:
    id: str
    version: str
    optimizer_version: str
    evaluator_version: str
    policy: dict
    dataset: Callable
    artifact: Callable
    propose: Callable
    evaluate: Callable
    deployment: Any
    observe: Callable
    rollout: Any = None
    rejection_secrets: Callable[[], list] | None = None
    task_credentials: Callable[[], list] | None = None


class ImprovementController:
    def __init__(
        self,
        loop: FeedbackLoop,
        *,
        workflows,
        self_improving=True,
        mode="autonomous",
        callback_timeout_ms=None,
        tick_timeout_ms=None,
        step_timeout_ms=None,
        require_eval_lock=None,
        **obsolete,
    ):
        if obsolete:
            v.fail(
                "migration_required",
                "Unknown/obsolete controller options. Use self_improving and mode.",
            )
        if type(self_improving) is not bool:
            v.fail("invalid_input", "self_improving must be boolean.")
        v.enum(mode, ["observe", "recommend", "experiment", "autonomous"], "mode")
        if step_timeout_ms is not None:
            callback_timeout_ms = step_timeout_ms
        if callback_timeout_ms is None:
            callback_timeout_ms = DEFAULT_STEP_MS
        if tick_timeout_ms is None:
            tick_timeout_ms = max(DEFAULT_TICK_MS, callback_timeout_ms + 1000)
        v.integer(callback_timeout_ms, "step timeout")
        v.integer(tick_timeout_ms, "tick timeout")
        if callback_timeout_ms > MAX_STEP_MS or tick_timeout_ms > MAX_TICK_MS:
            v.fail("invalid_input", "Step timeout cannot exceed 2 hours.")
        if tick_timeout_ms < callback_timeout_ms:
            v.fail("invalid_input", "Tick timeout must cover the step timeout.")
        self.loop, self.self_improving, self.mode = loop, self_improving, mode
        self.callback_ms, self.tick_ms = callback_timeout_ms, tick_timeout_ms
        self._retired_stale = False
        self.workflows, self.definitions = {}, {}
        if not workflows:
            v.fail("invalid_input", "Workflows required.")
        for raw in workflows:
            w = ImprovementWorkflow(**{**raw.__dict__, "policy": deepcopy(raw.policy)})
            for name in ("id", "version", "optimizer_version", "evaluator_version"):
                v.nonempty(getattr(w, name), name)
            validate_policy(w.policy)
            for name in ("dataset", "artifact", "propose", "evaluate", "observe"):
                if not callable(getattr(w, name)):
                    v.fail("invalid_adapter", f"Missing {name}.")
            loop._adapter(w.deployment)
            if w.policy["rollout"]["mode"] == "canary" and any(
                not callable(getattr(w.rollout, k, None)) for k in ("promote", "inspect")
            ):
                v.fail("invalid_adapter", "Canary requires durable promotion and inspection.")
            if w.id in self.workflows:
                v.fail("invalid_input", "Duplicate workflow ID.")
            self.workflows[w.id] = w
            self.definitions[w.id] = v.fingerprint(
                {
                    "version": w.version,
                    "optimizer": w.optimizer_version,
                    "evaluator": w.evaluator_version,
                    "policy": w.policy,
                }
            )
        self.require_eval_lock = None
        if require_eval_lock is not None:
            if not isinstance(require_eval_lock, dict) or "lock" not in require_eval_lock:
                v.fail("invalid_input", "require_eval_lock requires a lock.")
            read_eval_lock(require_eval_lock["lock"])
            _eval_lock_splits(require_eval_lock.get("splits"))
            self.require_eval_lock = require_eval_lock

    def _assert_eval_lock(self, dataset):
        required = self.require_eval_lock
        if not required:
            return
        items = []
        for name in _eval_lock_splits(required.get("splits")):
            for row in dataset[name]:
                items.append({"id": row["id"], "input": row["input"], "expected": row["label"]})
        report = verify_eval_lock({"items": items}, required["lock"])
        if not report["ok"]:
            v.fail(
                "eval_lock_drift",
                "Eval lock drift added "
                f"{report['added']} removed {report['removed']} changed {report['changed']}.",
            )

    def _workflow(self, key):
        if key not in self.workflows:
            v.fail("not_found", "Workflow not configured.")
        return self.workflows[key]

    def _tx(self):
        return self.loop.store.transaction(self.loop.namespace)

    async def _read(self, tx, kind, key):
        return await self.loop._read(tx, kind, key)

    async def _put(self, tx, kind, key, data):
        v.json_value(data, 16 * 1024 * 1024)
        old = await self._read(tx, kind, key)
        row = (
            self.loop._next(old, data=deepcopy(data))
            if old
            else {**self.loop._base(kind, key), "format": 1, "data": deepcopy(data)}
        )
        if old:
            await tx.replace(kind, row, old["revision"])
        else:
            await tx.insert(kind, row)
        return row

    def _parse(self, run):
        d = run["data"]
        v.enum(d.get("state"), STATES, "stored run state")
        for name in ("workflow_id", "definition_hash", "decision_key"):
            v.nonempty(d.get(name), name)
        v.timestamp(d.get("lease_until"))
        if d.get("lease_owner") is not None:
            v.nonempty(d["lease_owner"], "lease owner")
        v.integer(d.get("proposal_calls"), "proposal calls", 0)
        if "step_timeouts" in d:
            v.integer(d["step_timeouts"], "step timeouts", 0)
        if d.get("cause") is not None:
            v.nonempty(d["cause"], "cause")
        if type(d.get("candidate_ids")) is not list:
            v.fail("integrity_error", "Invalid candidate references.")
        for cid in d["candidate_ids"]:
            v.nonempty(cid, "candidate ID")
        v.obj(d.get("comparisons"))
        v.baseline(d.get("baseline"))
        return run

    async def get_run(self, key):
        async with self._tx() as tx:
            run = await self._read(tx, "runs", key)
            if not run:
                return None
            run = self._parse(run)
            d = run["data"]
            expected = v.fingerprint(
                {
                    "namespace": self.loop.namespace,
                    "workflow_id": d["workflow_id"],
                    "definition_hash": d["definition_hash"],
                    "baseline": d["baseline"],
                    "dataset": d["dataset"],
                }
            )
            if d["decision_key"] != expected or run["id"] != "run_" + expected:
                v.fail("integrity_error", "Run evidence/baseline identity was altered.")
            accounting = {
                "model_requests": 0,
                "charged_or_reserved_tokens": 0,
                "deployments": 0,
                "outstanding_operations": [],
            }
            for oid in run["data"].get("operation_ids", []):
                op = await self._read(tx, "operations", oid)
                if not op:
                    v.fail("integrity_error", "Run operation missing.")
                data = op["data"]
                accounting["model_requests"] += data.get("requests", 0)
                accounting["charged_or_reserved_tokens"] += data.get(
                    "charged_tokens", data.get("tokens", 0)
                )
                if data.get("status") != "completed":
                    accounting["outstanding_operations"].append(oid)
            if await self._read(tx, "operations", key + ":deployment_budget"):
                accounting["deployments"] = 1
            return {**run, "accounting": accounting}

    async def list_runs(self, **options):
        page = await self.loop.list("runs", **options)
        page["items"] = [self._parse(r) for r in page["items"]]
        return page

    async def pause(self, workflow_id, reason):
        self._workflow(workflow_id)
        v.nonempty(reason, "reason")
        async with self._tx() as tx:
            old = await self._read(tx, "coordination", "workflow:" + workflow_id)
            await self._put(
                tx,
                "coordination",
                "workflow:" + workflow_id,
                {**(old["data"] if old else {}), "paused": True, "reason": reason},
            )
            await self.loop._event(
                tx, "improvement.administrative_pause", workflow_id, reason=reason
            )

    async def resume(self, workflow_id):
        w = self._workflow(workflow_id)
        async with self._tx() as tx:
            old = await self._read(tx, "coordination", "workflow:" + workflow_id)
            await self._put(
                tx,
                "coordination",
                "workflow:" + workflow_id,
                {**(old["data"] if old else {}), "paused": False, "reason": "explicit_resume"},
            )
            target = await self._read(tx, "coordination", self._target(w))
            if target and not target["data"].get("active_run"):
                await self._put(
                    tx,
                    "coordination",
                    self._target(w),
                    {
                        **target["data"],
                        "consecutive_failures": 0,
                        "consecutive_timeouts": 0,
                    },
                )
            await self.loop._event(tx, "improvement.administrative_resume", workflow_id)

    async def _paused(self, tx, w):
        row = await self._read(tx, "coordination", "workflow:" + w.id)
        return bool(row and row["data"].get("paused") is True)

    def _target(self, w):
        return "target:" + v.fingerprint(w.policy["target"])

    def _configuration(self, w):
        return {
            "workflow_id": w.id,
            "workflow_version": w.version,
            "policy_version": w.policy["version"],
            "optimizer_version": w.optimizer_version,
            "evaluator_version": w.evaluator_version,
            "definition_hash": self.definitions[w.id],
        }

    async def _plain(self, w, fn):
        async def invoke(cancel):
            async def no_meter(*_):
                v.fail(
                    "invalid_adapter", "Read-only dataset/artifact callbacks cannot call models."
                )

            return await self.loop._prepare(
                await fn(
                    CallbackContext(
                        "read_" + str(uuid4()),
                        cancel,
                        no_meter,
                        MappingProxyType(self._configuration(w)),
                    )
                )
            )

        return await _callback(invoke, self.callback_ms / 1000)

    def _budget_key(self, w):
        return w.id + ":" + self.loop.now()[:10]

    async def _budget(self, w):
        async with self._tx() as tx:
            row = await self._read(tx, "budgets", self._budget_key(w))
        return {
            k: row["data"][k] if row else 0 for k in ("model_requests", "tokens", "deployments")
        }

    async def _reserve(self, tx, w, requests, tokens, deployments=0):
        key = self._budget_key(w)
        old = await self._read(tx, "budgets", key)
        previous = old["data"] if old else {}
        data = {
            k: previous.get(k, 0) + n
            for k, n in [
                ("model_requests", requests),
                ("tokens", tokens),
                ("deployments", deployments),
            ]
        }
        for k, n in data.items():
            v.integer(n, k, 0)
            if n > w.policy["daily"][k]:
                v.fail("budget_exhausted", "Daily " + k + " exhausted.")
        await self._put(tx, "budgets", key, data)
        return key

    async def _owned(self, tx, rid, owner, recovery=False):
        row = await self._read(tx, "runs", rid)
        if not row:
            v.fail("not_found", "Run missing.")
        run = self._parse(row)
        d, w = run["data"], self._workflow(run["data"]["workflow_id"])
        if d["lease_owner"] != owner or v.timestamp(d["lease_until"]) <= v.timestamp(
            self.loop.now()
        ):
            v.fail("lease_lost", "Late result discarded after lost lease.")
        if not recovery and await self._paused(tx, w):
            v.fail("paused", "Workflow paused.")
        if not recovery and d["definition_hash"] != self.definitions[w.id]:
            v.fail("policy_changed", "Run configuration changed.")
        if not recovery:
            control = await self._read(tx, "coordination", "workflow:" + w.id)
            config = control["data"] if control else {}
            if (
                config.get("definition_hash"),
                config.get("mode"),
                config.get("self_improving"),
            ) != (self.definitions[w.id], self.mode, self.self_improving):
                v.fail("policy_changed", "A later invocation changed controller authorization.")
        return run

    async def _save(self, rid, owner, patch, recovery=False):
        async with self._tx() as tx:
            run = await self._owned(tx, rid, owner, recovery)
            data = {**run["data"], **deepcopy(patch)}
            if (
                "detail" not in patch
                and data.get("state") != "failed"
                and data.get("reason") not in ("callback_failed", "cancelled")
            ):
                data.pop("detail", None)
            row = await self._put(tx, "runs", rid, data)
            await self.loop._event(tx, "improvement." + data["state"], rid, reason=data["reason"])
            waiting = data["state"] == "waiting_for_evidence"
            if data["state"] in TERMINAL or waiting:
                w = self._workflow(data["workflow_id"])
                lock = await self._read(tx, "coordination", self._target(w))
                if lock and lock["data"].get("active_run") == rid:
                    timed_out = data["state"] == "timed_out"
                    if data["state"] == "completed":
                        failures = 0
                        timeouts = 0
                    elif timed_out:
                        failures = lock["data"].get("consecutive_failures", 0)
                        timeouts = lock["data"].get("consecutive_timeouts", 0) + 1
                    elif waiting:
                        failures = lock["data"].get("consecutive_failures", 0)
                        timeouts = lock["data"].get("consecutive_timeouts", 0)
                    else:
                        failures = lock["data"].get("consecutive_failures", 0) + 1
                        timeouts = lock["data"].get("consecutive_timeouts", 0)
                    next_lock = {
                        **lock["data"],
                        "active_run": None,
                        "consecutive_failures": failures,
                        "consecutive_timeouts": timeouts,
                        "previous_outcomes": [
                            *lock["data"].get("previous_outcomes", []),
                            {"state": data["state"], "reason": data["reason"]},
                        ][-10:],
                        "next_eligible_at": _plus(self.loop.now(), w.policy["cooldown_ms"]),
                    }
                    retained = _retained_ledger(w, data, lock["data"].get("retention"))
                    if retained is not None:
                        next_lock["retention"] = retained
                    rejected = _rejected_ledger(data, lock["data"].get("rejections"))
                    if rejected is not None:
                        next_lock["rejections"] = rejected
                    await self._put(tx, "coordination", self._target(w), next_lock)
            if is_promotion(data["state"], data["reason"]):
                seen = data.get("feedback_seen") or {
                    "id": None,
                    "recorded_at": None,
                    "seq": None,
                }
                await promote_feedback_cursor(
                    tx,
                    self.loop.namespace,
                    self.loop.now(),
                    self._target(w),
                    rid,
                    seen,
                )
            return self._parse(row)

    async def _operation(self, run, owner, kind, fn, recovery=False):
        rid, w = run["id"], self._workflow(run["data"]["workflow_id"])
        opid = rid + ":" + kind
        async with self._tx() as tx:
            current = await self._owned(tx, rid, owner, recovery)
            old = await self._read(tx, "operations", opid)
            attempt = 0
            while old and old["data"].get("status") == "timed_out":
                attempt += 1
                if attempt > STEP_TIMEOUT_ATTEMPTS:
                    v.fail("timeout_retries_exhausted", "Step timeout retries are exhausted.")
                opid = rid + ":" + kind + ":retry:" + str(attempt)
                old = await self._read(tx, "operations", opid)
            if old:
                if old["data"]["status"] == "completed":
                    if "result" not in old["data"]:
                        v.fail("integrity_error", "Completed callback has no durable result.")
                    return deepcopy(old["data"]["result"])
                v.fail("ambiguous_callback", "Callback previously dispatched; not replayed.")
            await admit_model_call(
                tx,
                self.loop.namespace,
                w.policy.get("caps"),
                self.loop.now(),
                kind,
                self._target(w),
            )
            await self._put(
                tx,
                "operations",
                opid,
                {
                    "run_id": rid,
                    "kind": kind,
                    "status": "pending",
                    "requests": 0,
                    "tokens": 0,
                    "charged_tokens": 0,
                },
            )
            await self._put(
                tx,
                "runs",
                rid,
                {
                    **current["data"],
                    "operation_ids": [*current["data"].get("operation_ids", []), opid],
                },
            )

        async def invoke(cancel):
            async def meter(maximum_tokens, call):
                v.integer(maximum_tokens, "maximum tokens", 0)
                if cancel.is_set():
                    v.fail("cancelled", "Callback cancelled.")
                async with self._tx() as tx:
                    await self._owned(tx, rid, owner, recovery)
                    op = (await self._read(tx, "operations", opid))["data"]
                    requests, tokens = op["requests"] + 1, op["tokens"] + maximum_tokens
                    v.integer(requests, "operation requests")
                    v.integer(tokens, "operation tokens", 0)
                    v.integer(op["charged_tokens"], "charged tokens", 0)
                    limits = w.policy["callback_reservation"]
                    if requests > limits["model_requests"] or tokens > limits["tokens"]:
                        v.fail("budget_exhausted", "Callback budget exhausted.")
                    day = await self._reserve(tx, w, 1, maximum_tokens)
                    await self._put(
                        tx,
                        "operations",
                        opid,
                        {
                            **op,
                            "requests": requests,
                            "tokens": tokens,
                            "charged_tokens": op.get("charged_tokens", 0) + maximum_tokens,
                        },
                    )
                output = await call()
                if cancel.is_set():
                    v.fail("cancelled", "Late usage ignored; reservation retained.")
                v.fields(output, ["value", "tokens"], ("value", "tokens"))
                if output["tokens"] is not None:
                    v.integer(output["tokens"], "actual tokens", 0)
                    async with self._tx() as tx:
                        await self._owned(tx, rid, owner, recovery)
                        b = (await self._read(tx, "budgets", day))["data"]
                        await self._put(
                            tx,
                            "budgets",
                            day,
                            {**b, "tokens": b["tokens"] - maximum_tokens + output["tokens"]},
                        )
                        op = (await self._read(tx, "operations", opid))["data"]
                        await self._put(
                            tx,
                            "operations",
                            opid,
                            {
                                **op,
                                "charged_tokens": op["charged_tokens"]
                                - maximum_tokens
                                + output["tokens"],
                            },
                        )
                    if output["tokens"] > maximum_tokens:
                        v.fail(
                            "budget_contract",
                            "Provider exceeded reserved maximum; actual usage charged and result rejected.",
                        )
                return output["value"]

            return await self.loop._prepare(
                await fn(
                    CallbackContext(opid, cancel, meter, MappingProxyType(self._configuration(w)))
                )
            )

        try:
            result = await _callback(invoke, self.callback_ms / 1000)
        except v.LoopiterError as exc:
            # A timeout closes this attempt so a bounded retry can use a new id.
            # Crash and cancellation stay pending and are never replayed or refunded.
            if exc.code == "timeout":
                try:
                    async with self._tx() as tx:
                        op = await self._read(tx, "operations", opid)
                        if op and op["data"].get("status") == "pending":
                            await self._put(
                                tx, "operations", opid, {**op["data"], "status": "timed_out"}
                            )
                except Exception:
                    pass
            raise
        async with self._tx() as tx:
            await self._owned(tx, rid, owner, recovery)
            op = (await self._read(tx, "operations", opid))["data"]
            await self._put(tx, "operations", opid, {**op, "status": "completed", "result": result})
        return result

    async def _note_timeout(self, w):
        async with self._tx() as tx:
            key = self._target(w)
            lock = await self._read(tx, "coordination", key)
            count = (lock["data"].get("consecutive_timeouts", 0) if lock else 0) + 1
            v.integer(count, "consecutive timeouts", 0)
            await self._put(
                tx,
                "coordination",
                key,
                {**(lock["data"] if lock else {}), "consecutive_timeouts": count},
            )
            return count

    def _undecided(self, run):
        data = run["data"]
        return data["state"] == "timed_out" or (
            data["state"] == "failed"
            and data.get("reason") in ("cancelled", "timeout", "timed_out")
        )

    async def _retire_undecided(self, candidate_ids, reason):
        v.nonempty(reason, "reason")
        for cid in candidate_ids:
            candidate = await self.loop.get_candidate(cid)
            if candidate and candidate["status"] == "proposed":
                await self.loop.reject_candidate(cid, reason=reason)

    async def _retire_stale(self):
        cursor = None
        for _ in range(20):
            page = await self.loop.list("candidates", limit=100, cursor=cursor)
            for candidate in page["items"]:
                if candidate["status"] != "proposed":
                    continue
                metadata = candidate.get("metadata") or {}
                run_id = metadata.get("run_id") if isinstance(metadata, dict) else None
                if not isinstance(run_id, str) or not run_id:
                    continue
                try:
                    run = await self.get_run(run_id)
                except Exception:
                    continue
                if not run or not self._undecided(run):
                    continue
                await self.loop.reject_candidate(candidate["id"], reason=run["data"]["reason"])
            cursor = page.get("next_cursor")
            if not cursor:
                break

    async def _record_step_timeout(self, rid, owner):
        """Retry a pure step timeout once, then end the run without a failure strike."""
        current = await self.get_run(rid)
        if not current or current["data"].get("lease_owner") != owner:
            return False
        state = current["data"]["state"]
        recovery = current["data"].get("pending_promotion") or state in (
            "deploying",
            "rolling_back",
            "reconciliation_required",
            "observing",
        )
        if recovery or state not in ("proposing", "evaluating", "selected"):
            return False
        attempts = current["data"].get("step_timeouts", 0) + 1
        if attempts < STEP_TIMEOUT_ATTEMPTS:
            await self._save(rid, owner, {"step_timeouts": attempts, "reason": "timed_out"}, True)
            return True
        saved = await self._save(
            rid,
            owner,
            {"step_timeouts": attempts, "state": "timed_out", "reason": "timed_out"},
            True,
        )
        await self._retire_undecided(saved["data"]["candidate_ids"], "timed_out")
        return True

    async def _consume_audit(self, run, owner, rows=None):
        rid = run["id"]
        async with self._tx() as tx:
            await self._owned(tx, rid, owner)
            for row in run["data"]["dataset"]["audit"] if rows is None else rows:
                for identity in (
                    "id:" + row["id"],
                    "episode:" + row["episode_id"],
                    "entity:" + row["entity_id"],
                ):
                    key = "audit:" + v.fingerprint(identity)
                    prior = await self._read(tx, "coordination", key)
                    if prior and prior["data"]["run_id"] != rid:
                        v.fail("audit_consumed", "Fresh audit data required.")
                    if not prior:
                        await self._put(tx, "coordination", key, {"run_id": rid})

    async def tick(self, workflow_id, cancellation: asyncio.Event | None = None):
        # External event and task cancellation are cooperative; late results are ignored.
        if cancellation and cancellation.is_set():
            return await self._idle(self._workflow(workflow_id), "cancelled")
        task = asyncio.create_task(self._tick(workflow_id))
        waiter = asyncio.create_task(cancellation.wait()) if cancellation else None
        try:
            done, _ = await asyncio.wait(
                {task, *([waiter] if waiter else [])},
                timeout=self.tick_ms / 1000,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if task in done:
                return task.result()
            task.cancel()
            try:
                return await task
            except asyncio.CancelledError:
                pass
            return await self._idle(self._workflow(workflow_id), "cancelled")
        finally:
            if waiter:
                waiter.cancel()
            if not task.done():
                task.cancel()

    async def _idle(self, w, reason, state="waiting_for_evidence", next_time=None):
        return {
            "run_id": None,
            "state": state,
            "reason": reason,
            "candidate_ids": [],
            "budget": await self._budget(w),
            **({"next_eligible_at": next_time} if next_time else {}),
        }

    async def _tick(self, workflow_id):
        if not self._retired_stale:
            await self._retire_stale()
            self._retired_stale = True
        w, run, owner = self._workflow(workflow_id), None, str(uuid4())
        p = w.policy
        async with self._tx() as tx:
            control = await self._read(tx, "coordination", "workflow:" + w.id)
            await self._put(
                tx,
                "coordination",
                "workflow:" + w.id,
                {
                    **(control["data"] if control else {}),
                    "definition_hash": self.definitions[w.id],
                    "mode": self.mode,
                    "self_improving": self.self_improving,
                },
            )
            lock = await self._read(tx, "coordination", self._target(w))
            paused = await self._paused(tx, w)
        lock = lock["data"] if lock else {}
        if lock.get("active_run"):
            run = await self.get_run(lock["active_run"])
        try:
            if not run:
                if paused:
                    return await self._idle(w, "workflow_paused", "paused")
                if not self.self_improving or improvement_work_disabled():
                    return await self._idle(w, "self_improvement_disabled", "paused")
                if (
                    self.mode == "autonomous"
                    and p["objective"].get("acceptance") != "confidence"
                    and "audit_method" not in p
                    and p["minimum_audit_units"] < minimum_certifiable_audit_units(p["objective"])
                ):
                    return await self._idle(w, "audit_size_cannot_certify", "paused")
                failure_cap = p.get("maximum_consecutive_failures", 3)
                if lock.get("consecutive_failures", 0) >= failure_cap:
                    return await self._idle(w, "repeated_failures_require_review", "paused")
                if lock.get("consecutive_timeouts", 0) >= failure_cap:
                    return await self._idle(w, "repeated_timeouts_require_review", "paused")
                if lock.get("next_eligible_at") and v.timestamp(
                    lock["next_eligible_at"]
                ) > v.timestamp(self.loop.now()):
                    return await self._idle(w, "cooldown", next_time=lock["next_eligible_at"])
                baseline = await self._plain(w, w.artifact)
                v.baseline(baseline)
                dataset = prepare_dataset(await self._plain(w, w.dataset), p, self.loop.now())
                self._assert_eval_lock(dataset)
                if self.mode == "observe":
                    return await self._idle(w, "observation_only")
                if any(
                    len(dataset[name]) < minimum
                    for name, minimum in [
                        ("optimization", p["minimum_new_units"]),
                        ("validation", p["minimum_validation_units"]),
                        ("audit", p["minimum_audit_units"]),
                    ]
                ):
                    return await self._idle(w, "insufficient_evidence")
                async with self._tx() as tx:
                    blocked = await cap_block(
                        tx, w.policy.get("caps"), self.loop.now(), "propose:0", self._target(w)
                    )
                if blocked:
                    return await self._idle(w, blocked)
                definition = self.definitions[w.id]
                decision = v.fingerprint(
                    {
                        "workflow_id": w.id,
                        "namespace": self.loop.namespace,
                        "definition_hash": definition,
                        "baseline": baseline,
                        "dataset": dataset,
                    }
                )
                rid = "run_" + decision
                old = await self.get_run(rid)
                if old:
                    return {
                        **await self._idle(w, "unchanged_evidence", old["data"]["state"]),
                        "run_id": rid,
                        "candidate_ids": old["data"]["candidate_ids"],
                    }
                async with self._tx() as tx:
                    lock = await self._read(tx, "coordination", self._target(w))
                    data = lock["data"] if lock else {}
                    if data.get("active_run"):
                        v.fail("target_busy", "Target already has an improvement cycle.")
                    if await self._paused(tx, w):
                        v.fail("paused", "Workflow paused.")
                    used = set(data.get("used_units", []))
                    if (
                        sum(r["entity_id"] not in used for r in dataset["optimization"])
                        < p["minimum_new_units"]
                    ):
                        v.fail("insufficient_new_evidence", "Not enough new entities.")
                    d = {
                        "workflow_id": w.id,
                        "definition_hash": definition,
                        "decision_key": decision,
                        "state": "proposing",
                        "reason": "eligible_evidence",
                        "baseline": baseline,
                        "dataset": dataset,
                        "candidate_ids": [],
                        "comparisons": {},
                        "proposal_calls": 0,
                        "lease_owner": None,
                        "lease_until": self.loop.now(),
                        "previous_outcomes": deepcopy(data.get("previous_outcomes", [])),
                        "configuration": self._configuration(w),
                        "operation_ids": [],
                        "feedback_seen": await read_feedback_head(tx, self._target(w)),
                    }
                    run = await self._put(tx, "runs", rid, d)
                    await self._put(
                        tx,
                        "coordination",
                        self._target(w),
                        {
                            **data,
                            "active_run": rid,
                            "used_units": sorted(
                                used | {r["entity_id"] for r in dataset["optimization"]}
                            ),
                        },
                    )
        except Exception as exc:
            code = getattr(exc, "code", "callback_failed")
            if code == "timeout":
                count = await self._note_timeout(w)
                if count >= p.get("maximum_consecutive_failures", 3):
                    return await self._idle(w, "repeated_timeouts_require_review", "paused")
                return await self._idle(w, "timed_out")
            result = await self._idle(w, code)
            detail = _failure_detail(exc)
            if detail:
                result["detail"] = detail
            return result
        rid = run["id"]
        if run["data"]["workflow_id"] != w.id:
            return await self._idle(w, "target_owned_by_other_workflow")
        try:
            async with self._tx() as tx:
                run = self._parse(await self._read(tx, "runs", rid))
                if run["data"]["lease_owner"] and v.timestamp(
                    run["data"]["lease_until"]
                ) > v.timestamp(self.loop.now()):
                    v.fail("run_busy", "Another worker owns this run.")
                run = await self._put(
                    tx,
                    "runs",
                    rid,
                    {
                        **run["data"],
                        "lease_owner": owner,
                        "lease_until": _plus(
                            self.loop.now(), self.tick_ms + self.callback_ms + 60000
                        ),
                    },
                )
            d = run["data"]
            recovering = d["state"] in (
                "deploying",
                "reconciliation_required",
                "rolling_back",
                "observing",
            )
            if recovering and d.get("selected_id"):
                candidate = await self.loop.get_candidate(d["selected_id"])
                receipt = (candidate or {}).get("rollback_receipt")
                if candidate and candidate["status"] == "rolled_back" and receipt:
                    actual = await self._plain(w, w.artifact)
                    v.baseline(actual)
                    expected = d.get(
                        "artifact_version",
                        candidate.get("deployment_receipt", {}).get("artifact_version"),
                    )
                    if (
                        actual["artifact_version"] != receipt["artifact_version"]
                        or receipt["artifact_version"] != d["baseline"]["artifact_version"]
                        or actual["configuration_hash"] != d["baseline"]["configuration_hash"]
                        or receipt["previous_artifact_version"] != expected
                    ):
                        v.fail(
                            "out_of_band_change",
                            "Reviewed rollback does not match actual serving state.",
                        )
                    patch = {
                        "state": "rolled_back",
                        "reason": "reviewed_rollback_confirmed",
                    }
                    if d["state"] == "rolling_back":
                        patch["cause"] = rollback_cause(d["reason"])
                    saved = await self._save(rid, owner, patch, True)
                    result = {
                        **await self._idle(w, "reviewed_rollback_confirmed", "rolled_back"),
                        "run_id": rid,
                        "candidate_ids": d["candidate_ids"],
                    }
                    if saved["data"].get("cause"):
                        result["cause"] = saved["data"]["cause"]
                    return result
            if d["definition_hash"] != self.definitions[w.id]:
                await self._save(rid, owner, {"reason": "policy_changed_requires_recovery"}, True)
                return {
                    **await self._idle(w, "policy_changed_requires_recovery", "paused"),
                    "run_id": rid,
                    "candidate_ids": d["candidate_ids"],
                }
            if (
                paused or not self.self_improving or improvement_work_disabled()
            ) and not recovering:
                reason = "workflow_paused" if paused else "self_improvement_disabled"
                await self._save(rid, owner, {"reason": reason}, True)
                return {
                    **await self._idle(w, reason, "paused"),
                    "run_id": rid,
                    "candidate_ids": d["candidate_ids"],
                }
            if (
                d["state"] == "observing"
                and d.get("next_eligible_at")
                and v.timestamp(d["next_eligible_at"]) > v.timestamp(self.loop.now())
                and v.timestamp(self.loop.now())
                < v.timestamp(_plus(d["deployed_at"], p["observation"]["timeout_ms"]))
            ):
                return {
                    **await self._idle(w, d["reason"], d["state"], d["next_eligible_at"]),
                    "run_id": rid,
                    "candidate_ids": d["candidate_ids"],
                }
            await self._advance(run, owner, w, paused)
        except (Exception, asyncio.CancelledError) as exc:
            code = (
                "cancelled"
                if isinstance(exc, asyncio.CancelledError)
                else getattr(exc, "code", "callback_failed")
            )
            detail = _failure_detail(exc)
            if code == "run_busy":
                busy = {
                    **await self._idle(w, code),
                    "run_id": rid,
                    "candidate_ids": run["data"]["candidate_ids"],
                }
                if detail:
                    busy["detail"] = detail
                return busy
            if code == "timeout" and await self._record_step_timeout(rid, owner):
                pass
            elif code != "lease_lost":
                current = await self.get_run(rid)
                if current and current["data"]["lease_owner"] == owner:
                    state = current["data"]["state"]
                    if current["data"].get("pending_promotion") or state in (
                        "deploying",
                        "rolling_back",
                        "reconciliation_required",
                    ):
                        state = "reconciliation_required"
                    elif state != "observing" and code not in (
                        "paused",
                        "policy_changed",
                        "budget_cap",
                        "daily_run_cap",
                        "invalid_state",
                        "cap_conflict",
                    ):
                        state = "failed"
                    patch = {"state": state, "reason": code}
                    if detail:
                        patch["detail"] = detail
                    saved = await self._save(rid, owner, patch, True)
                    if self._undecided(saved):
                        await self._retire_undecided(
                            saved["data"]["candidate_ids"], saved["data"]["reason"]
                        )
        finally:
            async with self._tx() as tx:
                row = await self._read(tx, "runs", rid)
                if row and row["data"]["lease_owner"] == owner:
                    await self._put(
                        tx,
                        "runs",
                        rid,
                        {**row["data"], "lease_owner": None, "lease_until": self.loop.now()},
                    )
        run = await self.get_run(rid)
        d = run["data"]
        result = {
            **await self._idle(w, d["reason"], d["state"], d.get("next_eligible_at")),
            "run_id": rid,
            "candidate_ids": d["candidate_ids"],
        }
        if d.get("detail"):
            result["detail"] = _safe_detail(d["detail"])
        if d.get("cause"):
            result["cause"] = d["cause"]
        return result

    async def _advance(self, run, owner, w, paused):
        rid, d, p = run["id"], run["data"], w.policy
        if d["state"] == "proposing":
            ordinal = d["proposal_calls"]
            rejections = await self._rejection_ledger(w)
            proposals = await self._operation(
                run,
                owner,
                f"propose:{ordinal}",
                lambda c: w.propose(
                    {
                        "baseline": deepcopy(d["baseline"]),
                        "examples": deepcopy(d["dataset"]["optimization"]),
                        "ordinal": ordinal,
                        "previous_outcomes": deepcopy(d.get("previous_outcomes", [])),
                        "rejections": rejections,
                    },
                    c,
                ),
            )
            if type(proposals) is not list or len(proposals) > p.get("maximum_candidates", 3):
                v.fail("proposal_limit", "Invalid/oversized proposal batch.")
            ids = list(d["candidate_ids"])
            for proposal in proposals:
                proposal_key = rejection_proposal_key(proposal)
                if ledger_blocks(rejections, proposal_key):
                    continue
                validate_change(proposal, p["change_schema"])
                candidate = await self.loop.create_candidate(
                    id="candidate_" + v.fingerprint({"run_id": rid, "proposal": proposal}),
                    target=p["target"],
                    baseline=d["baseline"],
                    proposed_change=proposal,
                    evidence={
                        "decision_key": d["decision_key"],
                        "dataset_hash": v.fingerprint(d["dataset"]),
                        "proposal_key": proposal_key,
                    },
                    risk="low",
                    metadata={"run_id": rid, "policy_version": p["version"]},
                )
                validate_change(candidate["proposed_change"], p["change_schema"])
                evidence = candidate.get("evidence")
                stored_key = evidence.get("proposal_key") if isinstance(evidence, dict) else None
                if (
                    candidate["baseline"] != d["baseline"]
                    or candidate["target"] != p["target"]
                    or stored_key != proposal_key
                ):
                    v.fail("integrity_error", "Sanitizer changed candidate identity.")
                if candidate["id"] not in ids:
                    ids.append(candidate["id"])
                if len(ids) > p.get("maximum_candidates", 3):
                    v.fail("proposal_limit", "Too many candidates.")
            calls = ordinal + 1
            done = bool(ids) or calls >= p.get("maximum_proposal_calls", 3)
            state = (
                ("completed" if self.mode == "recommend" else "evaluating")
                if ids
                else "no_improvement"
            )
            await self._save(
                rid,
                owner,
                {
                    "proposal_calls": calls,
                    "candidate_ids": ids,
                    "state": state if done else "proposing",
                    "reason": "recommendations_only"
                    if self.mode == "recommend"
                    else "proposals_ready"
                    if ids
                    else "no_proposal",
                },
            )
        elif d["state"] == "evaluating":
            comparisons = deepcopy(d["comparisons"])
            for cid in d["candidate_ids"]:
                if cid in comparisons:
                    continue
                candidate = await self.loop.get_candidate(cid)
                report = await self._operation(
                    run,
                    owner,
                    "validation:" + cid,
                    lambda c, candidate=candidate: w.evaluate(
                        {
                            "baseline": deepcopy(d["baseline"]),
                            "change": candidate["proposed_change"],
                            "examples": deepcopy(d["dataset"]["validation"]),
                            "partition": "validation",
                        },
                        c,
                    ),
                )
                compare(report, d["dataset"]["validation"], p)
                comparisons[cid] = report
                run = await self._save(
                    rid, owner, {"comparisons": comparisons, "reason": "validation_recorded"}
                )
            judged = [
                (cid, compare(comparisons[cid], d["dataset"]["validation"], p))
                for cid in d["candidate_ids"]
            ]
            ranked = sorted(
                [row for row in judged if row[1]["passed"]],
                key=lambda row: (
                    -row[1]["improvement"],
                    comparisons[row[0]]["estimated_serving_cost"],
                    row[0],
                ),
            )
            waiting = next((row for row in judged if row[1]["outcome"] == "insufficient"), None)
            rejected_edits = await self._rejection_edits(w, judged)
            if ranked:
                patch = {
                    "selected_id": ranked[0][0],
                    "state": "selected",
                    "reason": "winner_selected",
                }
            elif waiting:
                patch = {
                    "state": "waiting_for_evidence",
                    "reason": "insufficient_decisive",
                    "acceptance": _acceptance_record("validation", waiting[0], waiting[1], p),
                }
            else:
                blocked = any(row[1].get("margin_blocked") for row in judged)
                patch = {
                    "state": "no_improvement",
                    "reason": "below_minimum_improvement" if blocked else "validation_failed",
                }
            if rejected_edits:
                patch["rejected_edits"] = rejected_edits
            await self._save(rid, owner, patch)
        elif d["state"] == "selected":
            cid = d["selected_id"]
            candidate = await self.loop.get_candidate(cid)
            audit_rows = deepcopy(d["dataset"]["audit"])
            # Reserve before the model sees the rows. A timeout must not free them for a later run.
            await self._consume_audit(run, owner, audit_rows)
            audit = await self._operation(
                run,
                owner,
                "audit:" + cid,
                lambda c: w.evaluate(
                    {
                        "baseline": deepcopy(d["baseline"]),
                        "change": candidate["proposed_change"],
                        "examples": audit_rows,
                        "partition": "audit",
                    },
                    c,
                ),
            )
            gates = compare(audit, d["dataset"]["audit"], p, True)
            audit_metrics = {
                **audit["metrics"],
                "improvement": gates["improvement"],
                "sample_count": gates["sample_count"],
            }
            if isinstance(gates["lower"], (int, float)):
                audit_metrics["lower_bound"] = gates["lower"]
            if isinstance(gates["decisive"], int):
                audit_metrics["decisive_items"] = gates["decisive"]
            if isinstance(gates["required"], int):
                audit_metrics["required_decisive"] = gates["required"]
            if candidate["status"] == "proposed":

                async def evaluate(*_):
                    recorded = {
                        "passed": gates["passed"],
                        "metrics": audit_metrics,
                        "notes": _audit_notes(p, gates),
                    }
                    if gates["outcome"] == "insufficient":
                        recorded["outcome"] = "insufficient"
                        recorded["reason"] = "insufficient_decisive"
                    return recorded

                await self.loop.evaluate_candidate(
                    cid,
                    evaluate,
                    evaluator_name=w.id,
                    version=w.evaluator_version,
                    dataset_hash=v.fingerprint(d["dataset"]["audit"]),
                )
            audited = await self.loop.get_candidate(cid)
            audit_evaluation = audited["evaluations"][-1] if audited["evaluations"] else None
            if (
                audited["status"] not in ("evaluated", "approved")
                or not audit_evaluation
                or audit_evaluation["evaluator"] != w.id
                or audit_evaluation["version"] != w.evaluator_version
                or audit_evaluation["dataset_hash"] != v.fingerprint(d["dataset"]["audit"])
                or audit_evaluation.get("baseline_hash") != v.fingerprint(d["baseline"])
                or audit_evaluation["passed"] != gates["passed"]
                or audit_evaluation.get("metrics") != audit_metrics
            ):
                v.fail(
                    "audit_evaluation_conflict",
                    "The current evaluation is not this frozen audit. Human changes are not overwritten.",
                )
            await self._save(
                rid, owner, {"audit": audit, "audit_evaluation_id": audit_evaluation["id"]}
            )
            if gates["outcome"] == "insufficient":
                await self._save(
                    rid,
                    owner,
                    {
                        "audit": audit,
                        "state": "waiting_for_evidence",
                        "reason": "insufficient_decisive",
                        "acceptance": _acceptance_record("audit", cid, gates, p),
                    },
                )
            elif not gates["passed"]:
                rejected_edits = [
                    *d.get("rejected_edits", []),
                    *await self._rejection_edits(w, [(cid, gates)]),
                ]
                patch = {
                    "audit": audit,
                    "state": "no_improvement",
                    "reason": "below_minimum_improvement"
                    if gates.get("margin_blocked")
                    else "audit_failed",
                }
                if rejected_edits:
                    patch["rejected_edits"] = rejected_edits
                await self._save(rid, owner, patch)
            elif self.mode != "autonomous":
                await self._save(
                    rid, owner, {"audit": audit, "state": "completed", "reason": "experiment_only"}
                )
            elif p["objective"].get("retention"):
                retention = promotion_retention(
                    p, audit["cases"], (await self._retention_ledger(w))["best_ever"]
                )
                if retention["outcome"] == "retention_regression":
                    await self._save(
                        rid,
                        owner,
                        {
                            "audit": audit,
                            "retention": retention,
                            "state": "no_improvement",
                            "reason": "retention_regression",
                        },
                    )
                elif retention["outcome"] == "insufficient":
                    await self._save(
                        rid,
                        owner,
                        {
                            "audit": audit,
                            "retention": retention,
                            "state": "waiting_for_evidence",
                            "reason": "insufficient_decisive",
                        },
                    )
                else:
                    await self._deploy_passed_audit(rid, owner, w, audit, retention)
            else:
                await self._deploy_passed_audit(rid, owner, w, audit, None)
        elif (
            d["state"] in ("deploying", "rolling_back", "reconciliation_required")
            or (d["state"] == "paused" and d.get("operation") == "apply")
        ) and not d.get("pending_promotion"):
            async with self._tx() as tx:
                existing = await self._read(tx, "attempts", d["attempt_id"])
            if existing:
                attempt = await self.loop.reconcile_deployment(d["attempt_id"], w.deployment)
            else:
                if d["operation"] == "apply" and (
                    not self.self_improving
                    or self.mode != "autonomous"
                    or paused
                    or improvement_work_disabled()
                ):
                    await self._save(rid, owner, {"reason": "self_improvement_disabled"}, True)
                    return
                current = await self._plain(w, w.artifact)
                if d["operation"] == "apply" and improvement_work_disabled():
                    await self._save(
                        rid,
                        owner,
                        {"state": "paused", "reason": "self_improvement_disabled"},
                        True,
                    )
                    return
                v.baseline(current)
                if d["operation"] == "apply" and current != d["baseline"]:
                    v.fail("stale_baseline", "Target changed before dispatch.")
                if d["operation"] == "rollback" and (
                    current["artifact_version"] != d["artifact_version"]
                    or current["configuration_hash"] != d["observation_configuration_hash"]
                ):
                    v.fail("out_of_band_change", "Will not roll back an unrelated configuration.")
                if d["operation"] == "apply" and d["state"] == "paused":
                    await self._save(rid, owner, {"state": "deploying"}, True)
                method = (
                    self.loop.rollback_candidate
                    if d["operation"] == "rollback"
                    else self.loop.deploy_candidate
                )
                controller = self

                class AuthorizedAdapter:
                    async def apply(self, request):
                        async with controller._tx() as tx:
                            await controller._owned(tx, rid, owner)
                        return await w.deployment.apply(request)

                    async def inspect(self, request):
                        return await w.deployment.inspect(request)

                    async def rollback(self, request):
                        return await w.deployment.rollback(request)

                attempt = await method(
                    d["selected_id"],
                    AuthorizedAdapter(),
                    attempt_id=d["attempt_id"],
                    expected_artifact_version=d["artifact_version"]
                    if d["operation"] == "rollback"
                    else d["baseline"]["artifact_version"],
                    **(
                        {"authorization": {"run_id": rid, "lease_owner": owner}}
                        if d["operation"] == "apply"
                        else {}
                    ),
                )
            if attempt["status"] == "pending":
                await self._save(
                    rid,
                    owner,
                    {"state": "reconciliation_required", "reason": "deployment_unknown"},
                    True,
                )
            elif attempt["status"] == "not_applied":
                await self._save(
                    rid,
                    owner,
                    {
                        "state": "reconciliation_required"
                        if d["operation"] == "rollback"
                        else "failed",
                        "reason": "operation_fenced_not_applied",
                    },
                    True,
                )
            elif d["operation"] == "rollback":
                await self._save(
                    rid,
                    owner,
                    {
                        "state": "rolled_back",
                        "reason": "previous_version_restored",
                        "cause": rollback_cause(d["reason"]),
                    },
                    True,
                )
            else:
                actual = await self._plain(w, w.artifact)
                v.baseline(actual)
                if (
                    actual["artifact_version"] != attempt["receipt"]["artifact_version"]
                    or actual["configuration_hash"] != d["baseline"]["configuration_hash"]
                ):
                    v.fail("out_of_band_change", "Applied version is not current.")
                await self._save(
                    rid,
                    owner,
                    {
                        "state": "observing",
                        "reason": "deployment_is_not_improvement",
                        "artifact_version": attempt["receipt"]["artifact_version"],
                        "observation_configuration_hash": actual["configuration_hash"],
                        "deployed_at": attempt["updated_at"],
                    },
                    True,
                )
        elif d["state"] == "observing" or d.get("pending_promotion"):
            await self._observation(run, owner, w, paused)

    async def _observation(self, run, owner, w, paused):
        rid, d, p = run["id"], run["data"], w.policy
        actual = await self._plain(w, w.artifact)
        v.baseline(actual)
        if (
            actual["artifact_version"] != d["artifact_version"]
            or actual["configuration_hash"] != d["observation_configuration_hash"]
        ):
            v.fail("out_of_band_change", "Serving configuration changed during observation.")
        async with self._tx() as tx:
            promotion = await self._read(tx, "operations", rid + ":promote")
        if promotion:
            status = await self._plain(
                w,
                lambda c: w.rollout.inspect(
                    {"operation_id": rid + ":promote", "artifact_version": d["artifact_version"]}, c
                ),
            )
            v.enum(status, ["promoted", "unknown", "not_applied"], "promotion inspection")
            if status == "promoted":
                update = {
                    "state": "completed",
                    "reason": "canary_promoted",
                    "pending_promotion": False,
                }
            elif status == "not_applied":
                update = {
                    "state": "rolling_back",
                    "operation": "rollback",
                    "attempt_id": rid + ":rollback",
                    "reason": "promotion_fenced_withdraw",
                    "pending_promotion": False,
                }
            else:
                update = {
                    "state": "reconciliation_required",
                    "reason": "promotion_requires_reconciliation",
                    "pending_promotion": True,
                }
            await self._save(rid, owner, update, True)
            return
        if d.get("pending_promotion"):
            await self._save(
                rid,
                owner,
                {
                    "state": "observing",
                    "pending_promotion": False,
                    "reason": "promotion_not_dispatched",
                },
                True,
            )
            return
        if v.timestamp(self.loop.now()) >= v.timestamp(
            _plus(d["deployed_at"], p["observation"]["timeout_ms"])
        ):
            await self._save(
                rid,
                owner,
                {
                    "state": "rolling_back",
                    "operation": "rollback",
                    "attempt_id": rid + ":rollback",
                    "reason": "observation_timeout",
                },
                True,
            )
            return
        observed = await self._operation(
            run,
            owner,
            "observe:" + str(run["revision"]),
            lambda c: w.observe(
                {
                    "run_id": rid,
                    "artifact_version": d["artifact_version"],
                    "baseline": deepcopy(d["baseline"]),
                    "deployed_at": d["deployed_at"],
                },
                c,
            ),
            True,
        )
        self._validate_observation(observed, run, w)
        if p["rollout"]["mode"] == "canary":
            run = await self._save(
                rid, owner, {"assignment_hash": observed["assignment_hash"]}, True
            )
        oid = rid + ":observation:" + str(run["revision"])
        async with self._tx() as tx:
            await self._owned(tx, rid, owner, True)
            if not await self._read(tx, "observations", oid):
                await self._put(tx, "observations", oid, observed)
        enough = (
            observed["complete"]
            and len(observed["unit_ids"]) >= p["observation"]["minimum_units"]
            and v.timestamp(observed["ended_at"])
            >= v.timestamp(_plus(d["deployed_at"], p["observation"]["minimum_duration_ms"]))
        )
        passed = passes_gates(observed["metrics"], p["observation"]["guardrails"])
        if (
            not passed
            and observed["complete"]
            and len(observed["unit_ids"]) >= p["observation"]["minimum_units"]
        ):
            await self._save(
                rid,
                owner,
                {
                    "state": "rolling_back",
                    "operation": "rollback",
                    "attempt_id": rid + ":rollback",
                    "reason": "production_guardrail_failed",
                    "last_observation_id": oid,
                },
                True,
            )
        elif enough and passed:
            if p["rollout"]["mode"] == "canary":
                if observed["improvement_lower_bound"] <= p["objective"]["minimum_improvement"]:
                    await self._save(rid, owner, {"reason": "canary_not_superior"}, True)
                    return
                if (
                    paused
                    or not self.self_improving
                    or self.mode != "autonomous"
                    or improvement_work_disabled()
                ):
                    await self._save(rid, owner, {"reason": "promotion_paused"}, True)
                    return
                opid = rid + ":promote"
                async with self._tx() as tx:
                    prior = await self._read(tx, "operations", opid)
                if prior:
                    status = await self._plain(
                        w,
                        lambda c: w.rollout.inspect(
                            {"operation_id": opid, "artifact_version": d["artifact_version"]}, c
                        ),
                    )
                    if status != "promoted":
                        await self._save(
                            rid, owner, {"reason": "promotion_requires_reconciliation"}, True
                        )
                        return
                else:
                    run = await self._save(
                        rid,
                        owner,
                        {
                            "pending_promotion": True,
                            "reason": "promotion_dispatch_pending",
                            "last_observation_id": oid,
                        },
                    )

                    async def promote(c):
                        await w.rollout.promote(
                            {
                                "operation_id": c.operation_id,
                                "artifact_version": d["artifact_version"],
                                "baseline": deepcopy(d["baseline"]),
                            },
                            c,
                        )
                        return True

                    await self._operation(run, owner, "promote", promote)
            await self._save(
                rid,
                owner,
                {
                    "state": "completed",
                    "reason": "offline_pass_and_production_limits_met_not_causal_proof"
                    if p["rollout"]["mode"] == "immediate"
                    else "canary_promoted",
                    "last_observation_id": oid,
                },
                True,
            )
        else:
            await self._save(
                rid,
                owner,
                {
                    "reason": "waiting_for_mature_outcomes",
                    "last_observation_id": oid,
                    "next_eligible_at": _plus(
                        self.loop.now(), min(60000, p["observation"]["timeout_ms"])
                    ),
                },
                True,
            )

    def _validate_observation(self, o, run, w):
        v.json_value(o, 16 * 1024 * 1024)
        d = run["data"]
        if (
            o.get("artifact_version") != d["artifact_version"]
            or o.get("configuration_hash") != d["observation_configuration_hash"]
            or v.timestamp(o.get("started_at")) != v.timestamp(d["deployed_at"])
            or not v.timestamp(o["started_at"])
            <= v.timestamp(o.get("ended_at"))
            <= v.timestamp(self.loop.now())
        ):
            v.fail("invalid_observation", "Observation identity/window mismatch.")
        if type(o.get("complete")) is not bool or type(o.get("unit_ids")) is not list:
            v.fail("invalid_observation", "Invalid observation units.")
        for key in o["unit_ids"]:
            v.nonempty(key, "observation unit")
        if len(set(o["unit_ids"])) != len(o["unit_ids"]):
            v.fail("invalid_observation", "Duplicate observation units.")
        passes_gates(o.get("metrics"), w.policy["observation"]["guardrails"])
        if w.policy["rollout"]["mode"] == "canary":
            if o.get("control_version") != d["baseline"]["artifact_version"]:
                v.fail("invalid_observation", "Canary control mismatch.")
            v.nonempty(o.get("assignment_hash"), "assignment hash")
            if d.get("assignment_hash") and d["assignment_hash"] != o["assignment_hash"]:
                v.fail("invalid_observation", "Cohort assignment definition changed.")
            v.finite(o.get("improvement_lower_bound"), "canary uncertainty bound")
            width = w.policy["objective"]["range"][1] - w.policy["objective"]["range"][0]
            if not -width <= o["improvement_lower_bound"] <= width:
                v.fail("invalid_observation", "Canary bound outside objective range.")
            control = o.get("control_unit_ids")
            if type(control) is not list or len(control) < w.policy["observation"]["minimum_units"]:
                v.fail("invalid_observation", "Independent mature control units required.")
            for key in control:
                v.nonempty(key, "control unit")
            if len(set(control)) != len(control) or set(control) & set(o["unit_ids"]):
                v.fail("invalid_observation", "Canary/control units overlap.")

    async def _deploy_passed_audit(self, rid, owner, w, audit, retention):
        current_run = await self.get_run(rid)
        current = await self._plain(w, w.artifact)
        v.baseline(current)
        if current != current_run["data"]["baseline"]:
            v.fail("stale_baseline", "Serving baseline changed.")
        async with self._tx() as tx:
            await self._owned(tx, rid, owner)
            opid = rid + ":deployment_budget"
            if not await self._read(tx, "operations", opid):
                await self._reserve(tx, w, 0, 0, 1)
                await self._put(tx, "operations", opid, {"status": "completed", "result": True})
        cid = current_run["data"]["selected_id"]
        candidate = await self.loop.get_candidate(cid)
        if candidate["status"] == "evaluated":
            await self.loop.approve_candidate(
                cid,
                actor="loopiter/autonomous",
                authorization={"run_id": rid, "lease_owner": owner},
                evaluation_id=current_run["data"]["audit_evaluation_id"],
            )
        patch = {
            "audit": audit,
            "state": "deploying",
            "reason": "audit_passed",
            "attempt_id": rid + ":apply",
            "operation": "apply",
        }
        if retention is not None:
            patch["retention"] = retention
        await self._save(rid, owner, patch)

    async def _rejection_ledger(self, w):
        async with self._tx() as tx:
            row = await self._read(tx, "coordination", self._target(w))
        try:
            return load_rejection_ledger(None if row is None else row["data"].get("rejections"))
        except ValueError as error:
            v.fail("invalid_rejection", str(error))

    async def _rejection_edits(self, w, rows):
        if w.policy["objective"].get("acceptance") != "confidence":
            return []
        include_summary = w.policy["objective"].get("rejection_summary") is True
        secrets = _rejection_secrets_for(w) if include_summary else []
        edits = []
        for cid, gate in rows:
            if gate["outcome"] != "rejected" or not is_rejection_reason(gate["reason"]):
                continue
            candidate = await self.loop.get_candidate(cid)
            if candidate is None:
                continue
            evidence = candidate.get("evidence")
            stored_key = evidence.get("proposal_key") if isinstance(evidence, dict) else None
            proposal = candidate["proposed_change"]
            edit = rejection_edit(
                proposal if include_summary else None,
                gate["reason"],
                gate["improvement"],
                gate["lower"],
                gate["upper"],
                gate["decisive"],
                gate["required"],
                gate["regressions"],
                gate["sample_count"],
                include_summary=include_summary,
                proposal_key=stored_key or rejection_proposal_key(proposal),
                secrets=secrets,
            )
            edits.append(edit)
        return edits

    async def _retention_ledger(self, w):
        async with self._tx() as tx:
            row = await self._read(tx, "coordination", self._target(w))
        try:
            return load_retention_ledger(None if row is None else row["data"].get("retention"))
        except ValueError as error:
            v.fail("invalid_retention", str(error))


def _harness_secret_values() -> list[str]:
    values = []
    for key in ("AZURE_OPENAI_API_KEY", "OPENAI_API_KEY"):
        item = os.environ.get(key)
        if isinstance(item, str) and len(item) >= 4:
            values.append(item)
    return values


def _rejection_secrets_for(w) -> list[str]:
    reader = getattr(w, "rejection_secrets", None)
    if reader is not None:
        return list(reader())
    found: list[str] = []
    seen: set[str] = set()
    tasks = []
    task_reader = getattr(w, "task_credentials", None)
    if task_reader is not None:
        tasks = list(task_reader())
    for item in [*_harness_secret_values(), *tasks]:
        if isinstance(item, str) and len(item) >= 4 and item not in seen:
            seen.add(item)
            found.append(item)
    return found


def _rejected_ledger(data, stored):
    edits = data.get("rejected_edits") or []
    if not edits:
        return None
    ledger = load_rejection_ledger(stored)
    for edit in edits:
        ledger = remember_rejection(ledger, edit)
    return ledger


def _retained_ledger(w, data, stored):
    retention = data.get("retention")
    if (
        not w.policy["objective"].get("retention")
        or not retention
        or not data.get("selected_id")
        or not data.get("audit")
    ):
        return None
    finished = (
        data.get("state") == "completed"
        and data.get("reason") != "experiment_only"
        and retention["outcome"] in ("pass", "not_measured")
    )
    blocked = data.get("reason") == "retention_regression" or (
        data.get("state") == "waiting_for_evidence" and retention["outcome"] == "insufficient"
    )
    if not finished and not blocked:
        return None
    ledger = remember_retention_decision(
        load_retention_ledger(stored),
        {**retention, "candidate_id": data["selected_id"]},
    )
    if finished:
        ledger = {
            **ledger,
            "best_ever": next_best_ever(
                current=ledger["best_ever"],
                candidate_id=data["selected_id"],
                items=[
                    {"id": row["id"], "score": row["candidate"]} for row in data["audit"]["cases"]
                ],
                direction=w.policy["objective"]["direction"],
            ),
        }
    return ledger
