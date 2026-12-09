"""Acceptance rule for a candidate versus the incumbent.

The lower bound of a two-sided interval must clear ``minimum_effect``.
That lower bound is the same cutoff as a one-sided bound at
``(1 + confidence) / 2`` (0.95 when confidence is 0.90).
Paired scores use a fixed-seed percentile bootstrap. Items are sorted by id
before resampling, so the bound does not depend on input order.
``minimum_items`` defaults to 0. A percentile interval on one or two items can
accept a one-sided difference. ``minimum_decisive`` counts items whose scores
differ. Below that count the outcome is ``insufficient`` and the interval is
not used, except in headroom mode. 0 leaves that guard off. ``decisive_floor``
of ``headroom`` caps that count at the items the incumbent has not already
solved, which cannot exceed the set size. The sign-test count stays the
ceiling, and it stays in force when nothing is left to gain. If headroom is
below that ceiling and the lower bound does not clear, the result stays
``insufficient`` when the bootstrap upper bound is still at or above
``minimum_effect``. If the upper bound is below ``minimum_effect``, the result
is a rejection. A short decisive count is also a rejection when the point
estimate is a net loss, even when the upper bound only ties
``minimum_effect``. The lower bound is not relaxed.
``max_regressions`` rejects a candidate that makes more solved items worse than that count.
Omitted, the regression guard is off. Aggregate counts, used only when no
paired items are supplied, use a Newcombe interval built from Wilson bounds.
Those counts have no per-item pass or fail, so neither the headroom cap nor
the regression guard runs.
An optional ``incumbent_repeat`` (``incumbentRepeat`` is also accepted) on every
item measures run-to-run jitter.
The same bootstrap, seed, and id order produce an upper bound on the absolute
mean of that pair. The candidate must clear the larger of ``minimum_effect``
and that bound. Omitting the second score records the floor as not measured.
The stream matches the Node gate.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any

from ._validation import proposal_canonical, proposal_fingerprint
from .declared_secrets import (
    redact_known_secrets,
    secret_spellings,
    trim_partial_redaction_marker,
)

MAX_BOOTSTRAP_SAMPLES = 100_000

DEFAULT_GATE = {
    "minimum_effect": 0.0,
    "confidence": 0.9,
    "samples": 2000,
    "seed": 17,
    "minimum_items": 0,
}


def minimum_decisive_floor(confidence: float) -> int:
    """Smallest unanimous decisive count whose one-sided sign-test tail is under the interval tail.

    The two-sided tail is ``(1 - confidence) / 2``. At 0.90 that is 0.05, and
    ``2 ** -5`` is the first power of one half strictly below it, so the floor
    is 5. This is a sign test, not a property of the percentile bootstrap.
    The loop matches the Node gate.
    """
    if not 0 < confidence < 1:
        raise ValueError("Confidence must be between 0 and 1.")
    alpha = (1 - confidence) / 2
    count = 1
    tail = 0.5
    while tail >= alpha:
        count += 1
        tail /= 2
        if count > 64:
            raise ValueError("Decisive floor is not usable at this confidence.")
    return count


_Z_95 = 1.959963984540054
_Z_90 = 1.6448536269514722


def gate_parameters(partial: dict[str, Any] | None = None) -> dict[str, Any]:
    values = dict(DEFAULT_GATE)
    if partial:
        for key in DEFAULT_GATE:
            if key in partial and partial[key] is not None:
                values[key] = partial[key]
        if partial.get("minimum_decisive") is not None:
            values["minimum_decisive"] = partial["minimum_decisive"]
        for key in ("decisive_floor", "solved_score", "max_regressions"):
            if key in partial and partial[key] is not None:
                values[key] = partial[key]
    return values


_NO_PAIR = {"regressions": None, "regression_limit": None, "headroom": None}


def headroom_decisive_requirement(sign_test_floor: int, headroom: int, item_count: int) -> int:
    """Decisive items required when the floor is capped by incumbent headroom.

    ``sign_test_floor`` is the unanimous sign-test count. A non-regressing edit
    can change at most ``headroom`` items, and headroom cannot exceed
    ``item_count``. The requirement is the smaller of those when headroom is
    positive. Headroom 0 keeps the sign-test count. The bootstrap lower bound
    is unchanged.
    """
    if type(sign_test_floor) is not int or sign_test_floor < 1:
        raise ValueError("Sign-test floor must be a positive integer.")
    if type(headroom) is not int or headroom < 0:
        raise ValueError("Headroom must be a non-negative integer.")
    if type(item_count) is not int or item_count < 0:
        raise ValueError("Item count must be a non-negative integer.")
    if headroom == 0:
        return sign_test_floor
    return min(sign_test_floor, headroom, item_count)


def incumbent_headroom(items: list[dict[str, Any]], direction: str, solved_score: float) -> int:
    """Items the incumbent has not already solved."""
    if isinstance(solved_score, bool) or not isinstance(solved_score, (int, float)):
        raise ValueError("solved_score must be finite.")
    if not math.isfinite(solved_score):
        raise ValueError("solved_score must be finite.")
    count = 0
    for item in items:
        score = item["incumbent"]
        if (
            isinstance(score, bool)
            or not isinstance(score, (int, float))
            or not math.isfinite(score)
        ):
            raise ValueError("Paired scores must be finite.")
        unsolved = score > solved_score if direction == "minimize" else score < solved_score
        if unsolved:
            count += 1
    return count


def decide_acceptance(
    items: list[dict[str, Any]] | None = None,
    unpaired: dict[str, int] | None = None,
    direction: str = "maximize",
    parameters: dict[str, Any] | None = None,
) -> dict[str, Any]:
    rule = gate_parameters(parameters)
    _validate_parameters(rule)
    sign = 1 if direction == "maximize" else -1
    rows = items or []
    # Paired items take precedence. Unpaired counts are used only when items is empty.
    if rows:
        return _decide_paired(rows, sign, direction, rule)
    if unpaired:
        return _decide_unpaired(unpaired, sign, rule)
    return {
        "accept": False,
        "outcome": "rejected",
        "reason": "empty_sample",
        "lower": None,
        "upper": None,
        "effect": 0.0,
        "method": "paired-bootstrap",
        "item_count": 0,
        "decisive": None,
        "required": None,
        **_NO_PAIR,
        **_noise_fields(_absent_noise(rule["minimum_effect"])),
    }


def wilson_proportion(successes: int, trials: int, confidence: float = 0.9) -> dict[str, float]:
    if type(successes) is not int or successes < 0:
        raise ValueError("Wilson successes must be a non-negative integer.")
    if type(trials) is not int or trials <= 0:
        raise ValueError("Wilson trials must be a positive integer.")
    if successes > trials:
        raise ValueError("Wilson successes cannot exceed trials.")
    z = normal_z(confidence)
    p = successes / trials
    z2 = z * z
    denom = 1 + z2 / trials
    center = (p + z2 / (2 * trials)) / denom
    margin = (z * math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denom
    lower = 0.0 if successes == 0 else _clamp01(center - margin)
    upper = 1.0 if successes == trials else _clamp01(center + margin)
    return {"rate": p, "lower": lower, "upper": upper}


def newcombe_interval(counts: dict[str, int], confidence: float = 0.9) -> dict[str, float]:
    _validate_counts(counts)
    left = wilson_proportion(counts["candidate_successes"], counts["candidate_trials"], confidence)
    right = wilson_proportion(counts["incumbent_successes"], counts["incumbent_trials"], confidence)
    effect = left["rate"] - right["rate"]
    lower = effect - math.hypot(left["rate"] - left["lower"], right["upper"] - right["rate"])
    upper = effect + math.hypot(left["upper"] - left["rate"], right["rate"] - right["lower"])
    return {"effect": effect, "lower": lower, "upper": upper}


def bootstrap_mean_interval(values: list[float], parameters: dict[str, Any]) -> dict[str, float]:
    """Same draws as ``mulberry32``, kept in unsigned 32-bit words."""
    if not values:
        raise ValueError("Bootstrap needs at least one value.")
    width = len(values)
    effect = sum(values) / width
    state = parameters["seed"] & 0xFFFFFFFF
    means = []
    for _sample in range(parameters["samples"]):
        total = 0.0
        for _index in range(width):
            state = (state + 0x6D2B79F5) & 0xFFFFFFFF
            word = ((state ^ (state >> 15)) * (state | 1)) & 0xFFFFFFFF
            mixed = ((word ^ (word >> 7)) * (word | 61)) & 0xFFFFFFFF
            word = ((word + mixed) ^ word) & 0xFFFFFFFF
            total += values[math.floor(((word ^ (word >> 14)) / 4294967296) * width)]
        means.append(total / width)
    means.sort()
    tail = (1 - parameters["confidence"]) / 2
    return {
        "effect": effect,
        "lower": _percentile(means, tail),
        "upper": _percentile(means, 1 - tail),
    }


def mulberry32(seed: int):
    """Same stream as the Node gate. ``Math.imul`` and ``| 0`` are signed int32."""
    state = _i32(seed)

    def _next() -> float:
        nonlocal state
        state = _i32(state + 0x6D2B79F5)
        unsigned = state & 0xFFFFFFFF
        t = _imul(_xor32(state, unsigned >> 15), _i32(1 | unsigned))
        unsigned_t = t & 0xFFFFFFFF
        mixed = _imul(_xor32(t, unsigned_t >> 7), _i32(61 | unsigned_t))
        t = _xor32(_i32(t + mixed), t)
        unsigned_t = t & 0xFFFFFFFF
        return (_xor32(t, unsigned_t >> 14) & 0xFFFFFFFF) / 4294967296

    return _next


def normal_z(confidence: float) -> float:
    if not 0 < confidence < 1:
        raise ValueError("Confidence must be between 0 and 1.")
    if confidence == 0.95:
        return _Z_95
    if confidence == 0.9:
        return _Z_90
    return _inverse_norm(1 - (1 - confidence) / 2)


def observed_noise_floor(items: list[dict[str, Any]], parameters: dict[str, Any]) -> dict[str, Any]:
    """Upper bound on the absolute mean of two incumbent runs.

    Diffs are second minus first. The bound is the farther endpoint of the
    same two-sided percentile interval the gate uses for a candidate. Items
    are sorted by UTF-8 id and the draw restarts from the gate seed.
    """
    if not items:
        raise ValueError("Noise floor needs at least one item.")
    ordered = sorted(items, key=lambda item: str(item.get("id", "")).encode("utf-8"))
    seen: set[str] = set()
    diffs = []
    for item in ordered:
        item_id = item.get("id")
        if type(item_id) is not str or not item_id:
            raise ValueError("Paired item id must be a non-empty string.")
        if item_id in seen:
            raise ValueError(f"Duplicate paired item id {item_id}.")
        seen.add(item_id)
        first, second = item["first"], item["second"]
        if (
            isinstance(first, bool)
            or isinstance(second, bool)
            or not isinstance(first, (int, float))
            or not isinstance(second, (int, float))
            or not math.isfinite(first)
            or not math.isfinite(second)
        ):
            raise ValueError("Paired scores must be finite.")
        diffs.append(second - first)
    interval = bootstrap_mean_interval(diffs, parameters)
    return {
        "value": max(abs(interval["lower"]), abs(interval["upper"])),
        "effect": interval["effect"],
        "lower": interval["lower"],
        "upper": interval["upper"],
        "items": len(diffs),
    }


def _decide_paired(
    items: list[dict[str, Any]], sign: int, direction: str, parameters: dict[str, Any]
) -> dict[str, Any]:
    ordered = _ordered_pairs(items)
    noise = _noise_from_repeats(ordered, parameters)
    headroom_mode = parameters.get("decisive_floor") == "headroom"
    guard_on = parameters.get("max_regressions") is not None
    solved = parameters.get("solved_score")
    if (headroom_mode or guard_on) and (
        isinstance(solved, bool)
        or not isinstance(solved, (int, float))
        or not math.isfinite(solved)
    ):
        raise ValueError(
            "solved_score is required for the headroom floor and the regression guard."
        )
    diffs = []
    decisive = 0
    regressions = 0
    headroom = 0
    for item in ordered:
        if item["candidate"] != item["incumbent"]:
            decisive += 1
        directed = sign * (item["candidate"] - item["incumbent"])
        diffs.append(directed)
        if solved is None:
            continue
        unsolved = (
            item["incumbent"] > solved if direction == "minimize" else item["incumbent"] < solved
        )
        if unsolved:
            headroom += 1
        passed = (
            item["incumbent"] <= solved if direction == "minimize" else item["incumbent"] >= solved
        )
        if passed and directed < 0:
            regressions += 1
    required = _required_decisive(parameters, headroom, len(ordered))
    stats = {
        "regressions": regressions if guard_on else None,
        "regression_limit": parameters.get("max_regressions") if guard_on else None,
        "headroom": headroom if headroom_mode else None,
    }
    # A candidate that breaks too many solved items is a rejection even when
    # the decisive count would otherwise wait for more evidence.
    if guard_on and regressions > parameters["max_regressions"]:
        interval = bootstrap_mean_interval(diffs, parameters)
        return {
            "accept": False,
            "outcome": "rejected",
            "reason": "regression_guard",
            "lower": interval["lower"],
            "upper": interval["upper"],
            "effect": interval["effect"],
            "method": "paired-bootstrap",
            "item_count": len(diffs),
            "decisive": decisive,
            "required": required,
            **stats,
            **_noise_fields(noise),
        }
    if required is not None and decisive < required:
        # Headroom still rejects a net loss, and a candidate whose best case
        # cannot reach minimum_effect, before returning insufficient. An upper
        # bound that only ties minimum_effect stays insufficient when the point
        # estimate is not a loss.
        if headroom_mode:
            interval = bootstrap_mean_interval(diffs, parameters)
            effect = interval["effect"]
            upper = interval["upper"]
            bar = parameters["minimum_effect"]
            net_loss = effect < 0 and effect < bar
            unreachable = upper < bar
            if net_loss or unreachable:
                return {
                    "accept": False,
                    "outcome": "rejected",
                    "reason": "below_minimum_effect",
                    "lower": interval["lower"],
                    "upper": upper,
                    "effect": effect,
                    "method": "paired-bootstrap",
                    "item_count": len(diffs),
                    "decisive": decisive,
                    "required": required,
                    **stats,
                    **_noise_fields(noise),
                }
        return _insufficient(
            sum(diffs) / len(diffs),
            len(diffs),
            decisive,
            required,
            "paired-bootstrap",
            noise,
            stats,
        )
    if parameters["minimum_items"] > 0 and len(diffs) < parameters["minimum_items"]:
        return _blocked(
            "minimum_items",
            sum(diffs) / len(diffs),
            len(diffs),
            decisive,
            required,
            "paired-bootstrap",
            noise,
            stats,
        )
    interval = bootstrap_mean_interval(diffs, parameters)
    return _uncertified_headroom(
        _finish(interval, len(diffs), decisive, required, "paired-bootstrap", noise, stats),
        parameters,
        headroom,
    )


def _uncertified_headroom(
    decision: dict[str, Any], parameters: dict[str, Any], headroom: int
) -> dict[str, Any]:
    """A short headroom stays insufficient unless the whole interval is below the bar.

    When the upper bound is still at or above ``minimum_effect``, a miss is not
    a rejection: nothing deploys, the failure stop is unchanged, and the
    proposal is not written to the rejection ledger. An upper bound below
    ``minimum_effect`` is a rejection.
    """
    if (
        parameters.get("decisive_floor") != "headroom"
        or decision["reason"] != "below_minimum_effect"
    ):
        return decision
    ceiling = parameters.get("minimum_decisive") or 0
    if ceiling <= 0:
        ceiling = minimum_decisive_floor(parameters["confidence"])
    if headroom <= 0 or headroom >= ceiling:
        return decision
    upper = decision.get("upper")
    if (
        not isinstance(upper, bool)
        and isinstance(upper, (int, float))
        and upper < parameters["minimum_effect"]
    ):
        return decision
    return {
        **decision,
        "accept": False,
        "outcome": "insufficient",
        "reason": "insufficient_decisive",
        "lower": None,
        "upper": None,
    }


def _required_decisive(parameters: dict[str, Any], headroom: int, item_count: int) -> int | None:
    if parameters.get("decisive_floor") == "headroom":
        ceiling = parameters.get("minimum_decisive") or 0
        if ceiling <= 0:
            ceiling = minimum_decisive_floor(parameters["confidence"])
        return headroom_decisive_requirement(ceiling, headroom, item_count)
    return _decisive_requirement(parameters)


def _decide_unpaired(
    counts: dict[str, int], sign: int, parameters: dict[str, Any]
) -> dict[str, Any]:
    _validate_counts(counts)
    item_count = min(counts["candidate_trials"], counts["incumbent_trials"])
    effect = sign * (
        counts["candidate_successes"] / counts["candidate_trials"]
        - counts["incumbent_successes"] / counts["incumbent_trials"]
    )
    # Unpaired counts have no per-item scores, so the decisive-item guard does not run.
    noise = _absent_noise(parameters["minimum_effect"])
    if parameters["minimum_items"] > 0 and item_count < parameters["minimum_items"]:
        return _blocked(
            "minimum_items", effect, item_count, None, None, "newcombe-wilson", noise, _NO_PAIR
        )
    interval = newcombe_interval(counts, parameters["confidence"])
    directed = (
        interval
        if sign == 1
        else {
            "effect": -interval["effect"],
            "lower": -interval["upper"],
            "upper": -interval["lower"],
        }
    )
    return _finish(directed, item_count, None, None, "newcombe-wilson", noise, _NO_PAIR)


def _decisive_requirement(parameters: dict[str, Any]) -> int | None:
    required = parameters.get("minimum_decisive") or 0
    return required if required > 0 else None


def _finish(
    interval: dict[str, float],
    item_count: int,
    decisive: int | None,
    required: int | None,
    method: str,
    noise: dict[str, Any],
    stats: dict[str, Any],
) -> dict[str, Any]:
    accept = interval["lower"] > noise["bar"]
    return {
        "accept": accept,
        "outcome": "accepted" if accept else "rejected",
        "reason": "accepted" if accept else "below_minimum_effect",
        "lower": interval["lower"],
        "upper": interval["upper"],
        "effect": interval["effect"],
        "method": method,
        "item_count": item_count,
        "decisive": decisive,
        "required": required,
        **stats,
        **_noise_fields(noise),
    }


def _blocked(
    reason: str,
    effect: float,
    item_count: int,
    decisive: int | None,
    required: int | None,
    method: str,
    noise: dict[str, Any],
    stats: dict[str, Any],
) -> dict[str, Any]:
    return {
        "accept": False,
        "outcome": "rejected",
        "reason": reason,
        "lower": None,
        "upper": None,
        "effect": effect,
        "method": method,
        "item_count": item_count,
        "decisive": decisive,
        "required": required,
        **stats,
        **_noise_fields(noise),
    }


def _insufficient(
    effect: float,
    item_count: int,
    decisive: int,
    required: int,
    method: str,
    noise: dict[str, Any],
    stats: dict[str, Any],
) -> dict[str, Any]:
    return {
        "accept": False,
        "outcome": "insufficient",
        "reason": "insufficient_decisive",
        "lower": None,
        "upper": None,
        "effect": effect,
        "method": method,
        "item_count": item_count,
        "decisive": decisive,
        "required": required,
        **stats,
        **_noise_fields(noise),
    }


_PAIRED_ITEM_FIELDS = {"id", "incumbent", "candidate", "incumbentRepeat", "incumbent_repeat"}


def _repeat_score(item: dict[str, Any]) -> Any:
    """The second incumbent score, or a missing marker when the floor was not measured."""
    unknown = sorted(key for key in item if key not in _PAIRED_ITEM_FIELDS)
    if unknown:
        raise ValueError(f"Unknown paired item field {unknown[0]}.")
    has_snake = "incumbent_repeat" in item
    has_camel = "incumbentRepeat" in item
    if has_snake and has_camel and item["incumbent_repeat"] != item["incumbentRepeat"]:
        raise ValueError("Incumbent repeat scores disagree.")
    if has_snake:
        return item["incumbent_repeat"]
    if has_camel:
        return item["incumbentRepeat"]
    return _MISSING_REPEAT


class _MissingRepeat:
    pass


_MISSING_REPEAT = _MissingRepeat()


def _noise_from_repeats(items: list[dict[str, Any]], parameters: dict[str, Any]) -> dict[str, Any]:
    present = [item for item in items if _repeat_score(item) is not _MISSING_REPEAT]
    if not present:
        return _absent_noise(parameters["minimum_effect"])
    if len(present) != len(items):
        raise ValueError("Incumbent repeat scores must cover every item.")
    measured = observed_noise_floor(
        [
            {"id": item["id"], "first": item["incumbent"], "second": _repeat_score(item)}
            for item in items
        ],
        parameters,
    )
    return _applied_noise(parameters["minimum_effect"], measured["value"], measured["items"])


def _absent_noise(minimum_effect: float) -> dict[str, Any]:
    return {
        "record": {"value": None, "method": "not_measured", "items": None, "calls": None},
        "effective": None,
        "binding": None,
        "bar": minimum_effect,
    }


def _applied_noise(minimum_effect: float, value: float, count: int) -> dict[str, Any]:
    if value > minimum_effect:
        binding = "noise_floor"
    elif value < minimum_effect:
        binding = "minimum_effect"
    else:
        binding = "tie"
    effective = max(minimum_effect, value)
    return {
        "record": {"value": value, "method": "paired-bootstrap", "items": count, "calls": count},
        "effective": effective,
        "binding": binding,
        "bar": effective,
    }


def _noise_fields(noise: dict[str, Any]) -> dict[str, Any]:
    return {
        "noise_floor": noise["record"],
        "effective_threshold": noise["effective"],
        "binding_threshold": noise["binding"],
    }


def _validate_parameters(parameters: dict[str, Any]) -> None:
    if not math.isfinite(parameters["minimum_effect"]):
        raise ValueError("minimum_effect must be finite.")
    confidence = parameters["confidence"]
    if not 0 < confidence < 1:
        raise ValueError("Confidence must be between 0 and 1.")
    samples = parameters["samples"]
    if type(samples) is not int or samples < 100 or samples > MAX_BOOTSTRAP_SAMPLES:
        raise ValueError(
            f"Bootstrap sample count must be an integer from 100 to {MAX_BOOTSTRAP_SAMPLES}."
        )
    seed = parameters["seed"]
    if type(seed) is not int or isinstance(seed, bool):
        raise ValueError("Bootstrap seed must be an integer.")
    minimum = parameters["minimum_items"]
    if type(minimum) is not int or minimum < 0:
        raise ValueError("minimum_items must be a non-negative integer.")
    decisive = parameters.get("minimum_decisive", 0)
    if type(decisive) is not int or decisive < 0:
        raise ValueError("minimum_decisive must be a non-negative integer.")
    floor = parameters.get("decisive_floor", "sign_test")
    if floor not in ("sign_test", "headroom"):
        raise ValueError("decisive_floor must be sign_test or headroom.")
    solved = parameters.get("solved_score")
    if solved is not None and (
        isinstance(solved, bool)
        or not isinstance(solved, (int, float))
        or not math.isfinite(solved)
    ):
        raise ValueError("solved_score must be finite.")
    limit = parameters.get("max_regressions")
    if limit is not None and (type(limit) is not int or limit < 0):
        raise ValueError("max_regressions must be a non-negative integer.")
    if (floor == "headroom" or limit is not None) and solved is None:
        raise ValueError(
            "solved_score is required for the headroom floor and the regression guard."
        )


def _validate_counts(counts: dict[str, int]) -> None:
    pairs = (
        ("candidate", counts["candidate_successes"], counts["candidate_trials"]),
        ("incumbent", counts["incumbent_successes"], counts["incumbent_trials"]),
    )
    for name, successes, trials in pairs:
        if type(successes) is not int or successes < 0:
            raise ValueError(f"{name} successes must be a non-negative integer.")
        if type(trials) is not int or trials <= 0:
            raise ValueError(f"{name} trials must be a positive integer.")
        if successes > trials:
            raise ValueError(f"{name} successes cannot exceed trials.")


def _percentile(sorted_values: list[float], p: float) -> float:
    if len(sorted_values) == 1:
        return sorted_values[0]
    index = (len(sorted_values) - 1) * p
    low = math.floor(index)
    high = math.ceil(index)
    if low == high:
        return sorted_values[low]
    weight = index - low
    return sorted_values[low] * (1 - weight) + sorted_values[high] * weight


def _clamp01(value: float) -> float:
    return min(1.0, max(0.0, value))


def _ordered_pairs(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    ordered = sorted(items, key=lambda item: str(item.get("id", "")).encode("utf-8"))
    seen: set[str] = set()
    normalized = []
    for item in ordered:
        if type(item) is not dict:
            raise ValueError("Paired item must be an object.")
        repeat = _repeat_score(item)
        item_id = item.get("id")
        if type(item_id) is not str or not item_id:
            raise ValueError("Paired item id must be a non-empty string.")
        if item_id in seen:
            raise ValueError(f"Duplicate paired item id {item_id}.")
        seen.add(item_id)
        if (
            isinstance(item["incumbent"], bool)
            or isinstance(item["candidate"], bool)
            or not math.isfinite(item["incumbent"])
            or not math.isfinite(item["candidate"])
            or (
                repeat is not _MISSING_REPEAT
                and (
                    isinstance(repeat, bool)
                    or not isinstance(repeat, (int, float))
                    or not math.isfinite(repeat)
                )
            )
        ):
            raise ValueError("Paired scores must be finite.")
        copied = {
            "id": item_id,
            "incumbent": item["incumbent"],
            "candidate": item["candidate"],
        }
        if repeat is not _MISSING_REPEAT:
            copied["incumbentRepeat"] = repeat
        normalized.append(copied)
    return normalized


def _i32(value: int) -> int:
    value &= 0xFFFFFFFF
    if value >= 0x80000000:
        value -= 0x100000000
    return value


def _imul(left: int, right: int) -> int:
    return _i32(_i32(left) * _i32(right))


def _xor32(left: int, right: int) -> int:
    return _i32((left & 0xFFFFFFFF) ^ (right & 0xFFFFFFFF))


def _inverse_norm(p: float) -> float:
    a = (
        -3.969683028665376e1,
        2.209460984245205e2,
        -2.759285104469687e2,
        1.38357751867269e2,
        -3.066479806614716e1,
        2.506628277459239,
    )
    b = (
        -5.447609879822406e1,
        1.615858368580409e2,
        -1.556989798598866e2,
        6.680131188771972e1,
        -1.328068155288572e1,
    )
    c = (
        -7.784894002430293e-3,
        -3.223964580411365e-1,
        -2.400758277161838,
        -2.549732539343734,
        4.374664141464968,
        2.938163982698783,
    )
    d = (
        7.784695709041462e-3,
        3.224671290700398e-1,
        2.445134137142996,
        3.754408661907416,
    )
    plow = 0.02425
    if p < plow:
        q = math.sqrt(-2 * math.log(p))
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
            (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1
        )
    if p > 1 - plow:
        q = math.sqrt(-2 * math.log(1 - p))
        return -(
            (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
            / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
        )
    q = p - 0.5
    r = q * q
    return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (
        ((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1
    )


# How many retention decisions a ledger keeps. Older ones drop off the front.
RETENTION_DECISION_LIMIT = 20


def not_measured_retention() -> dict[str, Any]:
    """Unmeasured check. Counts and bounds are None, never 0."""
    return {
        "outcome": "not_measured",
        "reason": "not_measured",
        "best_ever_id": None,
        "lower": None,
        "margin": None,
        "items": None,
    }


def empty_retention_ledger() -> dict[str, Any]:
    return {"best_ever": None, "decisions": []}


def decide_retention(
    *,
    enabled: bool,
    candidate_items: list[dict[str, Any]],
    best_ever: dict[str, Any] | None,
    margin: float,
    direction: str = "maximize",
    parameters: dict[str, Any],
) -> dict[str, Any]:
    """Paired bootstrap of candidate minus best-ever, sorted by UTF-8 id.

    The lower bound uses the same seed, sample count, and confidence as the gate.
    A lower bound below ``-margin`` is ``retention_regression``.
    Too few decisive overlaps is ``insufficient``, not a pass.
    No best-ever record, or no shared ids, is ``not_measured`` with nulls.
    """
    if not enabled:
        return not_measured_retention()
    _validate_parameters(parameters)
    if (
        isinstance(margin, bool)
        or not isinstance(margin, (int, float))
        or not math.isfinite(margin)
    ):
        raise ValueError("Retention margin must be a finite number >= 0.")
    if margin < 0:
        raise ValueError("Retention margin must be a finite number >= 0.")
    candidate = _ordered_scores(candidate_items, "candidate")
    if not best_ever:
        return not_measured_retention()
    best = _ordered_scores(best_ever["items"], "best-ever")
    best_by_id = {item["id"]: item["score"] for item in best}
    paired = [item for item in candidate if item["id"] in best_by_id]
    if not paired:
        return not_measured_retention()
    sign = 1 if direction == "maximize" else -1
    diffs: list[float] = []
    decisive = 0
    for item in paired:
        control = best_by_id[item["id"]]
        if item["score"] != control:
            decisive += 1
        diffs.append(sign * (item["score"] - control))
    required = parameters.get("minimum_decisive") or 0
    if required > 0 and decisive < required:
        return {
            "outcome": "insufficient",
            "reason": "insufficient_decisive",
            "best_ever_id": best_ever["id"],
            "lower": None,
            "margin": margin,
            "items": len(paired),
        }
    interval = bootstrap_mean_interval(diffs, parameters)
    if interval["lower"] < -margin:
        return {
            "outcome": "retention_regression",
            "reason": "retention_regression",
            "best_ever_id": best_ever["id"],
            "lower": interval["lower"],
            "margin": margin,
            "items": len(paired),
        }
    return {
        "outcome": "pass",
        "reason": "pass",
        "best_ever_id": best_ever["id"],
        "lower": interval["lower"],
        "margin": margin,
        "items": len(paired),
    }


def next_best_ever(
    *,
    current: dict[str, Any] | None,
    candidate_id: str,
    items: list[dict[str, Any]],
    direction: str = "maximize",
) -> dict[str, Any]:
    """Replace the record only when the shared item ids have a strictly better mean.

    Maximize treats a larger shared mean as better. Minimize treats a smaller one as better.
    No shared ids leaves the current record unchanged. A missing record accepts the first score.
    The stored score is the mean of the winning candidate's own items.
    """
    if type(candidate_id) is not str or not candidate_id:
        raise ValueError("Best-ever id must be a non-empty string.")
    ordered = _ordered_scores(items, "candidate")
    if not ordered:
        raise ValueError("Best-ever record needs at least one item.")
    if current is None:
        return {
            "id": candidate_id,
            "score": sum(item["score"] for item in ordered) / len(ordered),
            "items": ordered,
        }
    current_items = _ordered_scores(current["items"], "best-ever")
    current_by_id = {item["id"]: item["score"] for item in current_items}
    overlap = [item for item in ordered if item["id"] in current_by_id]
    if not overlap:
        return current
    candidate_mean = sum(item["score"] for item in overlap) / len(overlap)
    current_mean = sum(current_by_id[item["id"]] for item in overlap) / len(overlap)
    better = (
        candidate_mean < current_mean if direction == "minimize" else candidate_mean > current_mean
    )
    if not better:
        return current
    return {
        "id": candidate_id,
        "score": sum(item["score"] for item in ordered) / len(ordered),
        "items": ordered,
    }


def load_retention_ledger(value: Any) -> dict[str, Any]:
    """Read a stored ledger. Invalid best-ever data raises instead of being kept."""
    if value is None:
        return empty_retention_ledger()
    if type(value) is not dict:
        raise ValueError("Retention ledger must be an object.")
    decisions = value.get("decisions")
    if type(decisions) is not list:
        raise ValueError("Retention ledger decisions must be a list.")
    best = value.get("best_ever")
    return {
        "best_ever": None if best is None else _load_best_ever(best),
        "decisions": [
            _load_ledger_decision(decision, index) for index, decision in enumerate(decisions)
        ],
    }


def _load_best_ever(value: Any) -> dict[str, Any]:
    if type(value) is not dict:
        raise ValueError("Retention ledger best-ever record must be an object.")
    item_id = value.get("id")
    if type(item_id) is not str or not item_id:
        raise ValueError("Retention ledger best-ever id must be a non-empty string.")
    score = value.get("score")
    if isinstance(score, bool) or not isinstance(score, (int, float)) or not math.isfinite(score):
        raise ValueError("Retention ledger best-ever score must be finite.")
    raw_items = value.get("items")
    if type(raw_items) is not list:
        raise ValueError("Retention ledger best-ever items must be a list.")
    rows = []
    for item in raw_items:
        if type(item) is not dict:
            raise ValueError("Retention ledger best-ever item must be an object.")
        rows.append({"id": item.get("id"), "score": item.get("score")})
    return {"id": item_id, "score": score, "items": _ordered_scores(rows, "best-ever")}


def _load_ledger_decision(value: Any, index: int) -> dict[str, Any]:
    if type(value) is not dict:
        raise ValueError(f"Retention ledger decision {index} must be an object.")
    candidate_id = value.get("candidate_id")
    if type(candidate_id) is not str or not candidate_id:
        raise ValueError(f"Retention ledger decision {index} is missing its candidate.")
    outcome = value.get("outcome")
    if outcome not in ("pass", "retention_regression", "insufficient", "not_measured"):
        raise ValueError(f"Retention ledger decision {index} has an unknown outcome.")
    if type(value.get("reason")) is not str:
        raise ValueError(f"Retention ledger decision {index} has no reason.")
    if outcome == "not_measured":
        if any(value.get(key) is not None for key in ("best_ever_id", "lower", "margin", "items")):
            raise ValueError(
                f"Retention ledger decision {index} records an unmeasured check as a number."
            )
    else:
        items = value.get("items")
        if isinstance(items, bool) or type(items) is not int or items < 1:
            raise ValueError(f"Retention ledger decision {index} has an invalid item count.")
    lower = value.get("lower")
    margin = value.get("margin")
    if lower is not None and (
        isinstance(lower, bool) or not isinstance(lower, (int, float)) or not math.isfinite(lower)
    ):
        raise ValueError(f"Retention ledger decision {index} has a non-finite lower bound.")
    if margin is not None and (
        isinstance(margin, bool)
        or not isinstance(margin, (int, float))
        or not math.isfinite(margin)
    ):
        raise ValueError(f"Retention ledger decision {index} has a non-finite margin.")
    return {
        "candidate_id": candidate_id,
        "outcome": outcome,
        "reason": value["reason"],
        "best_ever_id": value.get("best_ever_id")
        if type(value.get("best_ever_id")) is str
        else None,
        "lower": lower if isinstance(lower, (int, float)) and not isinstance(lower, bool) else None,
        "margin": margin
        if isinstance(margin, (int, float)) and not isinstance(margin, bool)
        else None,
        "items": value.get("items") if type(value.get("items")) is int else None,
    }


def remember_retention_decision(ledger: dict[str, Any], decision: dict[str, Any]) -> dict[str, Any]:
    decisions = [*ledger["decisions"], decision][-RETENTION_DECISION_LIMIT:]
    return {"best_ever": ledger["best_ever"], "decisions": decisions}


def _ordered_scores(items: list[dict[str, Any]], label: str) -> list[dict[str, Any]]:
    ordered = sorted(items, key=lambda item: str(item.get("id", "")).encode("utf-8"))
    seen: set[str] = set()
    cleaned: list[dict[str, Any]] = []
    for item in ordered:
        item_id = item.get("id")
        if type(item_id) is not str or not item_id:
            raise ValueError(f"Retention {label} item id must be a non-empty string.")
        if item_id in seen:
            raise ValueError(f"Duplicate retention {label} item id {item_id}.")
        seen.add(item_id)
        score = item.get("score")
        if (
            isinstance(score, bool)
            or not isinstance(score, (int, float))
            or not math.isfinite(score)
        ):
            raise ValueError(f"Retention {label} scores must be finite.")
        cleaned.append({"id": item_id, "score": score})
    return cleaned


# How many rejected edits a ledger keeps. Older ones drop off the front.
REJECTION_LEDGER_LIMIT = 20

# Code points kept from a proposal so the ledger can show what was refused.
# Code points kept from a proposal so the ledger can show what was refused.
# Callers may pass a smaller limit. The loader refuses a longer summary.
REJECTION_SUMMARY_LIMIT = 4_000

_REJECTION_REASONS = {
    "below_minimum_effect",
    "minimum_items",
    "empty_sample",
    "regression_guard",
    "below_minimum_improvement",
}


def is_rejection_reason(reason: str) -> bool:
    return reason in _REJECTION_REASONS


def empty_rejection_ledger() -> dict[str, Any]:
    return {"entries": []}


def rejection_proposal_key(proposal: Any) -> str:
    """Identity of a proposal. The same canonical JSON hashes the same in both SDKs."""
    return proposal_fingerprint(proposal)


_SUMMARY_SPACE = re.compile("[\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]")
_SUMMARY_JWT = re.compile(
    r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b",
    re.ASCII,
)
_SUMMARY_CAPTURE = (
    (
        re.compile(
            r"-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----",
            re.ASCII,
        ),
        "[REDACTED]",
    ),
    (re.compile(r"\bBearer\s+[A-Za-z0-9+/_.=~-]+", re.IGNORECASE | re.ASCII), "Bearer [REDACTED]"),
    (
        re.compile(r"\b[Bb][Aa][Ss][Ii][Cc]\s+(?![a-z]+\b)[A-Za-z0-9+/_.=~-]+", re.ASCII),
        "Basic [REDACTED]",
    ),
    (
        re.compile(
            r"\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b",
            re.ASCII,
        ),
        "[REDACTED]",
    ),
    (re.compile(r"(https?://)[^\s/@:]+:[^\s/@]+@", re.IGNORECASE | re.ASCII), r"\1[REDACTED]@"),
    (
        re.compile(
            r"((?:password|api[_-]?key|access[_-]?token|secret)\s*[=:]\s*)[^\s&,;]+",
            re.IGNORECASE | re.ASCII,
        ),
        r"\1[REDACTED]",
    ),
)


def _summary_rules() -> tuple[tuple[re.Pattern[str], str], ...]:
    raw = json.loads(
        (Path(__file__).resolve().parent / "failure_detail_rules.json").read_text(encoding="utf-8")
    )
    compiled = []
    for rule in raw["rules"]:
        flags = re.ASCII
        if "i" in rule["flags"]:
            flags |= re.IGNORECASE
        compiled.append((re.compile(rule["pattern"], flags), rule["replace"].replace("$", "\\")))
    return tuple(compiled)


_SUMMARY_RULES = _summary_rules()


def _secret_spellings(secret: str) -> list[str]:
    return secret_spellings(secret)


def _strip_summary_controls(text: str) -> str:
    return "".join(char for char in text if ord(char) >= 0x20 and ord(char) != 0x7F)


def _redact_summary_patterns(text: str) -> str:
    normalized = _SUMMARY_SPACE.sub(" ", text)
    redacted = normalized
    for pattern, replacement in _SUMMARY_CAPTURE:
        redacted = pattern.sub(replacement, redacted)
    for pattern, replacement in _SUMMARY_RULES:
        redacted = pattern.sub(replacement, redacted)
    return redacted.strip()


def _redact_summary_secrets(text: str, secrets: list[str] | tuple[str, ...]) -> str:
    return redact_known_secrets(text, secrets)


def _claim_excerpt_key(target: dict, key: object) -> object:
    if not isinstance(key, str) or key not in target:
        return key
    suffix = 2
    while f"{key}#{suffix}" in target:
        suffix += 1
    return f"{key}#{suffix}"


def _redact_proposal_text(value: Any, secrets: list[str]) -> Any:
    """Remove declared spellings before canonical JSON escapes them again.

    Keys and values are both visited. A spelling that is already escaped stays
    matched, instead of gaining another escape in the excerpt.
    """
    if isinstance(value, str):
        return redact_known_secrets(value, secrets)
    if isinstance(value, list | tuple):
        return [_redact_proposal_text(item, secrets) for item in value]
    if isinstance(value, dict):
        redacted = {}
        for key, item in value.items():
            next_key = redact_known_secrets(key, secrets) if isinstance(key, str) else key
            next_key = _claim_excerpt_key(redacted, next_key)
            redacted[next_key] = _redact_proposal_text(item, secrets)
        return redacted
    return value


def _cap_summary(text: str, secrets: list[str] | tuple[str, ...], limit: int) -> str:
    chars = list(text)
    if len(chars) <= limit:
        return text
    spellings = [form for secret in secrets for form in _secret_spellings(secret)]
    end = limit
    for _ in range(len(spellings) + 1):
        head = "".join(chars[:end])
        trim = 0
        for spelling in spellings:
            max_len = min(len(spelling) - 1, len(head))
            for length in range(max_len, 0, -1):
                if not head.endswith(spelling[:length]):
                    continue
                rest = "".join(chars[end : end + len(spelling) - length])
                if rest != spelling[length:]:
                    continue
                trim = max(trim, length)
                break
        if trim == 0:
            break
        end -= trim
    return trim_partial_redaction_marker("".join(chars[: max(0, end)]))


def rejection_summary(
    proposal: Any,
    secrets: list[str] | tuple[str, ...] | None = None,
    *,
    limit: int | None = None,
) -> str:
    known = [] if secrets is None else list(secrets)
    cap = REJECTION_SUMMARY_LIMIT if limit is None else limit
    if type(cap) is not int or isinstance(cap, bool) or cap < 0 or cap > REJECTION_SUMMARY_LIMIT:
        raise ValueError("Rejection summary limit is out of range.")
    cleaned = _strip_summary_controls(proposal_canonical(_redact_proposal_text(proposal, known)))
    hidden = _redact_summary_secrets(cleaned, known)
    patterned = _redact_summary_patterns(hidden)
    return _cap_summary(patterned, known, cap)


def rejection_edit(
    proposal: Any,
    reason: str,
    effect: float,
    lower: float | None,
    upper: float | None,
    decisive: int | None,
    required: int | None,
    regressions: int | None,
    item_count: int,
    *,
    include_summary: bool = False,
    proposal_key: str | None = None,
    secrets: list[str] | tuple[str, ...] | None = None,
    broken_tasks: list[str] | None = None,
    summary_limit: int | None = None,
) -> dict[str, Any]:
    """Build one ledger entry.

    ``summary`` is empty unless ``include_summary`` is true. An excerpt is the
    canonical proposal with ASCII control characters removed, cut to
    ``REJECTION_SUMMARY_LIMIT`` code points. It is not redaction.
    ``proposal_key`` must be the same digest the skip check uses.
    """
    if not is_rejection_reason(reason):
        raise ValueError("Rejection reason is not recordable.")
    if (
        isinstance(effect, bool)
        or not isinstance(effect, (int, float))
        or not math.isfinite(effect)
    ):
        raise ValueError("Rejection effect must be finite.")
    _finite_or_none(lower, "Rejection lower bound must be finite.")
    _finite_or_none(upper, "Rejection upper bound must be finite.")
    key = proposal_key if proposal_key is not None else rejection_proposal_key(proposal)
    if not isinstance(key, str) or re.fullmatch(r"[0-9a-f]{64}", key) is None:
        raise ValueError("Rejection proposal key must be a SHA-256 hex digest.")
    return {
        "proposal": key,
        "summary": (
            rejection_summary(proposal, secrets, limit=summary_limit)
            if include_summary and proposal is not None
            else ""
        ),
        "reason": reason,
        "effect": effect,
        "lower": lower,
        "upper": upper,
        "decisive": decisive,
        "required": required,
        "regressions": regressions,
        "item_count": item_count,
        "broken_tasks": _broken_task_list(broken_tasks),
    }


def ledger_blocks(ledger: dict[str, Any], proposal_key: str) -> bool:
    """True when this proposal key was already refused."""
    return any(entry["proposal"] == proposal_key for entry in ledger["entries"])


def remember_rejection(ledger: dict[str, Any], edit: dict[str, Any]) -> dict[str, Any]:
    """Append a rejection. The same proposal key replaces its earlier entry.

    The list keeps the newest ``REJECTION_LEDGER_LIMIT`` entries.
    """
    kept = [entry for entry in ledger["entries"] if entry["proposal"] != edit["proposal"]]
    return {"entries": [*kept, edit][-REJECTION_LEDGER_LIMIT:]}


def load_rejection_ledger(value: Any) -> dict[str, Any]:
    """Read a stored ledger. Invalid entries throw instead of being kept."""
    if value is None:
        return empty_rejection_ledger()
    if type(value) is not dict:
        raise ValueError("Rejection ledger must be an object.")
    entries = value.get("entries")
    if type(entries) is not list:
        raise ValueError("Rejection ledger entries must be a list.")
    return {"entries": [_load_rejected_edit(entry, index) for index, entry in enumerate(entries)]}


def _finite_or_none(value: Any, message: str) -> None:
    if value is None:
        return
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(message)


def _load_rejected_edit(value: Any, index: int) -> dict[str, Any]:
    if type(value) is not dict:
        raise ValueError(f"Rejection ledger entry {index} must be an object.")
    proposal = value.get("proposal")
    if type(proposal) is not str or re.fullmatch(r"[0-9a-f]{64}", proposal) is None:
        raise ValueError(f"Rejection ledger entry {index} has an invalid proposal key.")
    summary = value.get("summary")
    if type(summary) is not str or len(list(summary)) > REJECTION_SUMMARY_LIMIT:
        raise ValueError(f"Rejection ledger entry {index} has an invalid summary.")
    reason = value.get("reason")
    if type(reason) is not str or not is_rejection_reason(reason):
        raise ValueError(f"Rejection ledger entry {index} has an unknown reason.")
    effect = value.get("effect")
    if (
        isinstance(effect, bool)
        or not isinstance(effect, (int, float))
        or not math.isfinite(effect)
    ):
        raise ValueError(f"Rejection ledger entry {index} has a non-finite effect.")
    return {
        "proposal": proposal,
        "summary": summary,
        "reason": reason,
        "effect": effect,
        "lower": _optional_finite(value.get("lower"), index, "lower"),
        "upper": _optional_finite(value.get("upper"), index, "upper"),
        "decisive": _optional_count(value.get("decisive"), index, "decisive"),
        "required": _optional_count(value.get("required"), index, "required"),
        "regressions": _optional_count(value.get("regressions"), index, "regressions"),
        "item_count": _required_count(
            value["item_count"] if "item_count" in value else value.get("itemCount"),
            index,
        ),
        "broken_tasks": _load_broken_tasks(
            value["broken_tasks"] if "broken_tasks" in value else value.get("brokenTasks"),
            index,
            "broken_tasks" in value or "brokenTasks" in value,
        ),
    }


def _broken_task_list(value: Any) -> list[str]:
    if value is None:
        return []
    if type(value) is not list:
        raise ValueError("Rejection broken tasks must be a list.")
    tasks: list[str] = []
    for task in value:
        if type(task) is not str or not task or len(task) > 200:
            raise ValueError("Rejection broken task ids must be short strings.")
        tasks.append(task)
    return tasks


def _load_broken_tasks(value: Any, index: int, present: bool) -> list[str]:
    if not present:
        return []
    try:
        return _broken_task_list(value)
    except ValueError as error:
        raise ValueError(f"Rejection ledger entry {index} has invalid broken tasks.") from error


def _optional_finite(value: Any, index: int, name: str) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"Rejection ledger entry {index} has a non-finite {name}.")
    return value


def _optional_count(value: Any, index: int, name: str) -> int | None:
    if value is None:
        return None
    if type(value) is not int or value < 0:
        raise ValueError(f"Rejection ledger entry {index} has an invalid {name}.")
    return value


def _required_count(value: Any, index: int) -> int:
    if type(value) is not int or value < 0:
        raise ValueError(f"Rejection ledger entry {index} has an invalid item count.")
    return value
