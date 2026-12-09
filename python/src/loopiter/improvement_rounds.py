"""Several playbook rounds in one call.

The caller supplies each round. This module does not call a model.
Helpful and harmful counters change only when a round returns bullet marks.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from copy import deepcopy
from typing import Any

from . import _validation as v
from .acceptance_gate import (
    decide_acceptance,
    empty_rejection_ledger,
    is_rejection_reason,
    ledger_blocks,
    rejection_edit,
    rejection_proposal_key,
    remember_rejection,
)
from .declared_secrets import (
    append_secrets,
    redact_known_secrets,
    rejection_secret_list,
    trim_partial_redaction_marker,
)
from .playbook import (
    apply_curator_text,
    load_playbook,
    prune_playbook,
    record_bullet_feedback,
    serialize_playbook,
)

# Code points of trace text kept for the next round and for the round record.
TRACE_TEXT_LIMIT = 8_000

_NO_GATE = {
    "effect": None,
    "lower": None,
    "upper": None,
    "headroom": None,
    "decisive": None,
    "required": None,
    "regressions": None,
}


def _digest(playbook: dict[str, Any]) -> str:
    return rejection_proposal_key(playbook)


def _cap_trace(text: str) -> str:
    chars = list(text)
    if len(chars) <= TRACE_TEXT_LIMIT:
        return text
    return trim_partial_redaction_marker("".join(chars[:TRACE_TEXT_LIMIT]))


def _redact(text: str, secrets: list[str]) -> str:
    if text == "":
        return ""
    return _cap_trace(redact_known_secrets(text, secrets))


def _round_credentials(output: dict[str, Any]) -> list[Any]:
    found: list[Any] = []
    if "credentials" in output and output["credentials"] is not None:
        credentials = output["credentials"]
        if type(credentials) is not list:
            v.fail("invalid_input", "credentials must be a list.")
        found.extend(credentials)
    if "task_credentials" in output and output["task_credentials"] is not None:
        tasks = output["task_credentials"]
        if callable(tasks):
            tasks = tasks()
        if type(tasks) is not list:
            v.fail("invalid_input", "task_credentials must be a list.")
        found.extend(tasks)
    return found


def _charge(reserved: int | None, reported: Any) -> int:
    if reserved is None:
        v.integer(reported, "round tokens", 0)
        return reported
    if reported is None:
        return reserved
    v.integer(reported, "round tokens", 0)
    return max(reserved, reported)


def _read_scores(value: Any, name: str) -> dict[str, float]:
    if type(value) is not list or not value:
        v.fail("invalid_input", f"{name} are required.")
    scores: dict[str, float] = {}
    for item in value:
        v.obj(item, name)
        item_id = item.get("id")
        score = item.get("score")
        v.nonempty(item_id, f"{name} id")
        v.finite(score, f"{name} score")
        if item_id in scores:
            v.fail("invalid_input", f"Duplicate {name} id.")
        scores[item_id] = score
    return scores


def _same_ids(left: dict[str, float], right: dict[str, float]) -> bool:
    return set(left) == set(right)


def _paired(incumbent: dict[str, float], candidate: dict[str, float]) -> list[dict[str, Any]]:
    if not _same_ids(incumbent, candidate):
        v.fail("invalid_input", "Proposal scores must use the incumbent item ids.")
    rows = []
    for item_id in sorted(incumbent, key=lambda value: value.encode("utf-8")):
        rows.append(
            {"id": item_id, "incumbent": incumbent[item_id], "candidate": candidate[item_id]}
        )
    return rows


def _is_no_op(before: dict[str, Any], merge: dict[str, Any]) -> bool:
    return bool(
        merge["rejected"] or serialize_playbook(merge["playbook"]) == serialize_playbook(before)
    )


def _prepare_playbook(playbook: dict[str, Any], output: dict[str, Any]) -> dict[str, Any]:
    if "bullet_marks" in output and type(output["bullet_marks"]) is not list:
        v.fail("invalid_input", "bullet marks must be a list.")
    if "prune_margin" in output and type(output["prune_margin"]) is not int:
        v.fail("invalid_input", "prune margin must be an integer.")
    if "force_reject" in output and type(output["force_reject"]) is not str:
        v.fail("invalid_input", "force_reject must be a string.")
    current = playbook
    marks = output.get("bullet_marks")
    if isinstance(marks, list) and marks:
        current = record_bullet_feedback(current, marks)["playbook"]
    if "prune_margin" in output or (isinstance(marks, list) and marks):
        current = prune_playbook(current, output.get("prune_margin"))["playbook"]
    return current


def _broken_task_ids(items: list[dict[str, Any]], direction: str) -> list[str]:
    worse = []
    for item in items:
        candidate = item["candidate"]
        incumbent = item["incumbent"]
        if direction == "maximize" and candidate < incumbent:
            worse.append(item["id"])
        elif direction == "minimize" and candidate > incumbent:
            worse.append(item["id"])
    return worse


def _no_op_reason(merge: dict[str, Any]) -> str:
    if merge["rejected"] and merge.get("rejectReason"):
        return merge["rejectReason"]
    return "no_op"


def _gate_fields(decision: dict[str, Any] | None) -> dict[str, Any]:
    if decision is None:
        return dict(_NO_GATE)
    return {
        "effect": decision["effect"],
        "lower": decision["lower"],
        "upper": decision["upper"],
        "headroom": decision["headroom"],
        "decisive": decision["decisive"],
        "required": decision["required"],
        "regressions": decision["regressions"],
    }


def _net_effect(
    baseline: dict[str, float] | None,
    best: dict[str, float] | None,
    direction: str,
) -> float:
    if not baseline or not best:
        return 0
    sign = 1 if direction == "maximize" else -1
    total = 0.0
    for item_id, score in baseline.items():
        total += sign * (best.get(item_id, score) - score)
    return total / len(baseline)


def _summary_for(ledger: dict[str, Any], digest: str) -> str:
    for entry in ledger["entries"]:
        if entry["proposal"] == digest:
            return entry["summary"]
    return ""


async def improve_playbook(
    playbook: dict[str, Any],
    on_round: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]],
    *,
    rounds: int = 1,
    token_budget: int | None = None,
    round_tokens: int | None = None,
    max_consecutive_rejections: int | None = None,
    direction: str = "maximize",
    gate: dict[str, Any] | None = None,
    secrets: list[str] | None = None,
    task_credentials: Callable[[], list] | None = None,
    rejection_summary: bool = False,
    traces: str = "",
    max_adds: int | None = None,
    adds_only: bool = False,
) -> dict[str, Any]:
    """Run ``rounds`` playbook proposals. The default is one round."""
    if not callable(on_round):
        v.fail("invalid_input", "on_round is required.")
    v.integer(rounds, "rounds", 1)
    if token_budget is not None:
        v.integer(token_budget, "token budget", 0)
    if round_tokens is not None:
        v.integer(round_tokens, "round tokens", 0)
    if token_budget is not None and round_tokens is None:
        v.fail("invalid_input", "A token budget requires round tokens.")
    if max_consecutive_rejections is not None:
        v.integer(max_consecutive_rejections, "max consecutive rejections", 1)
    v.enum(direction, ["maximize", "minimize"], "direction")
    if gate is not None:
        v.obj(gate, "gate")
    if type(rejection_summary) is not bool:
        v.fail("invalid_input", "rejection_summary must be boolean.")
    if type(adds_only) is not bool:
        v.fail("invalid_input", "adds_only must be a boolean.")
    if task_credentials is not None and not callable(task_credentials):
        v.fail("invalid_input", "task_credentials must be a function.")
    if secrets is None:
        tasks = [] if task_credentials is None else task_credentials()
        if type(tasks) is not list:
            v.fail("invalid_input", "task_credentials must return a list.")
        known = rejection_secret_list(tasks)
    else:
        if type(secrets) is not list:
            v.fail("invalid_input", "secrets must be a list.")
        for secret in secrets:
            if type(secret) is not str:
                v.fail("invalid_input", "secrets must be strings.")
        known = append_secrets([], secrets)
    if type(traces) is not str:
        v.fail("invalid_input", "traces must be a string.")

    current = load_playbook(serialize_playbook(playbook))
    baseline_digest = _digest(current)
    ledger = empty_rejection_ledger()
    shown = _redact(traces, known)
    baseline_scores: dict[str, float] | None = None
    best_scores: dict[str, float] | None = None
    spent = 0
    consecutive = 0
    stop_reason = "rounds_complete"
    records: list[dict[str, Any]] = []
    accepted: list[int] = []
    rule = None if gate is None else deepcopy(gate)

    def budget_reached() -> bool:
        nonlocal stop_reason
        if token_budget is not None and spent >= token_budget:
            stop_reason = "token_budget"
            return True
        return False

    for index in range(1, rounds + 1):
        if budget_reached():
            break
        if (
            token_budget is not None
            and round_tokens is not None
            and spent + round_tokens > token_budget
        ):
            stop_reason = "token_budget"
            break
        output = await on_round(
            {
                "round": index,
                "playbook": deepcopy(current),
                "traces": shown,
                "rejections": deepcopy(ledger),
            }
        )
        v.obj(output, "round result")
        if type(output.get("curator_text")) is not str:
            v.fail("invalid_input", "curator text must be a string.")
        if type(output.get("traces")) is not str:
            v.fail("invalid_input", "round traces must be a string.")
        charged = _charge(round_tokens, output.get("tokens"))
        spent += charged
        known = append_secrets(known, _round_credentials(output))
        produced = _redact(output["traces"], known)
        prepared = _prepare_playbook(current, output)
        merged = apply_curator_text(
            prepared,
            output["curator_text"],
            max_adds=max_adds,
            adds_only=adds_only,
        )
        shown = produced
        base = {"round": index, "tokens": charged, "traces": produced}

        if _is_no_op(current, merged):
            records.append(
                {
                    **base,
                    "proposal": _digest(current),
                    "verdict": "no_op",
                    "reason": _no_op_reason(merged),
                    "scores": [],
                    "summary": "",
                    **_NO_GATE,
                }
            )
            if budget_reached():
                break
            continue

        proposed = merged["playbook"]
        digest = _digest(proposed)
        if ledger_blocks(ledger, digest):
            records.append(
                {
                    **base,
                    "proposal": digest,
                    "verdict": "rejected",
                    "reason": "already_rejected",
                    "scores": [],
                    "summary": _summary_for(ledger, digest),
                    **_NO_GATE,
                }
            )
            consecutive += 1
            if budget_reached():
                break
            if max_consecutive_rejections is not None and consecutive >= max_consecutive_rejections:
                stop_reason = "consecutive_rejections"
                break
            continue

        forced = output.get("force_reject")
        if type(forced) is str and forced.strip():
            records.append(
                {
                    **base,
                    "proposal": digest,
                    "verdict": "rejected",
                    "reason": forced.strip(),
                    "scores": [],
                    "summary": "",
                    **_NO_GATE,
                }
            )
            consecutive += 1
            if budget_reached():
                break
            if max_consecutive_rejections is not None and consecutive >= max_consecutive_rejections:
                stop_reason = "consecutive_rejections"
                break
            continue

        proposal_scores = _read_scores(output.get("scores"), "scores")
        if baseline_scores is None or best_scores is None:
            incumbent = _read_scores(output.get("incumbent_scores"), "incumbent scores")
            baseline_scores = incumbent
            best_scores = dict(incumbent)
        items = _paired(best_scores, proposal_scores)
        decision = decide_acceptance(items, None, direction, rule)
        if decision["outcome"] == "rejected" and is_rejection_reason(decision["reason"]):
            ledger = remember_rejection(
                ledger,
                rejection_edit(
                    proposed,
                    decision["reason"],
                    decision["effect"],
                    decision["lower"],
                    decision["upper"],
                    decision["decisive"],
                    decision["required"],
                    decision["regressions"],
                    decision["item_count"],
                    include_summary=rejection_summary,
                    proposal_key=digest,
                    secrets=known,
                    broken_tasks=_broken_task_ids(items, direction),
                ),
            )
        if decision["accept"]:
            current = proposed
            best_scores = dict(proposal_scores)
            accepted.append(index)
            consecutive = 0
        elif decision["outcome"] == "rejected":
            consecutive += 1
        records.append(
            {
                **base,
                "proposal": digest,
                "verdict": decision["outcome"],
                "reason": decision["reason"],
                "scores": [dict(item) for item in items],
                "summary": _summary_for(ledger, digest),
                **_gate_fields(decision),
            }
        )
        if budget_reached():
            break
        if decision["headroom"] == 0:
            stop_reason = "no_headroom"
            break
        if max_consecutive_rejections is not None and consecutive >= max_consecutive_rejections:
            stop_reason = "consecutive_rejections"
            break

    best = _digest(current)
    return {
        "rounds": records,
        "accepted_rounds": accepted,
        "stop_reason": stop_reason,
        "baseline": baseline_digest,
        "best": best,
        "net_effect": _net_effect(baseline_scores, best_scores, direction),
        "changed": best != baseline_digest,
        "tokens": spent,
        "playbook": deepcopy(current),
        "rejections": deepcopy(ledger),
    }
