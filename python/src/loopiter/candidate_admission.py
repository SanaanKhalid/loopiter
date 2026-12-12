"""Compare each candidate with a shared no-note reference on its applicable cases."""

from __future__ import annotations

import inspect
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

_Item = dict[str, Any]
_Outcome = bool | dict[str, bool]
_MAX_COUNT = 2**53 - 1


def _validate_ids(items: Sequence[_Item], label: str) -> None:
    seen: set[str] = set()
    for item in items:
        identifier = item.get("id")
        if type(identifier) is not str or not identifier or identifier in seen:
            raise ValueError(f"Each {label} needs a unique non-empty string id.")
        seen.add(identifier)


@dataclass
class _Counts:
    attempts: int = 0
    passes: int = 0
    flips: int = 0
    fixes: int = 0
    losses: int = 0

    @property
    def pass_rate(self) -> float | None:
        return self.passes / self.attempts if self.attempts else None


async def admit_candidates(
    candidates: Sequence[_Item],
    cases: Mapping[str, Sequence[_Item]],
    replay: Callable[[_Item | None, _Item, int], _Outcome | Awaitable[_Outcome]],
    policy: Mapping[str, int] | None = None,
    *,
    applies_to: Callable[[_Item, _Item], bool] | None = None,
    baseline_outcomes: Mapping[str, Sequence[bool]] | None = None,
) -> list[dict[str, Any]]:
    """Visit candidates in input order, targets before controls, repeats from zero.

    On first use of a case, run all missing reference repeats before the candidate.
    A reference with p passes in R repeats has p*(R-p) disagreeing unordered pairs.
    Pool these across applicable cases. Compare counts by cross multiplication so
    equality with noise never counts as a gain or a gross regression.
    """
    policy = policy or {}
    repeats = policy.get("repeats", 2)
    min_fixes = policy.get("min_fixes", 1)
    max_breaks = policy.get("max_breaks", 0)
    min_controls = policy.get("min_controls", 1)
    if type(repeats) is not int or not 2 <= repeats <= _MAX_COUNT:
        raise ValueError("repeats must be an integer of at least 2.")
    for name, count in (
        ("min_fixes", min_fixes),
        ("max_breaks", max_breaks),
        ("min_controls", min_controls),
    ):
        if type(count) is not int or not 0 <= count <= _MAX_COUNT:
            raise ValueError(f"{name} must be a non-negative integer.")
    _validate_ids(candidates, "candidate")
    _validate_ids([*cases["targets"], *cases["controls"]], "case")
    references: dict[str, list[bool]] = {}
    for identifier, outcomes in (baseline_outcomes or {}).items():
        if (
            not isinstance(outcomes, Sequence)
            or len(outcomes) != repeats
            or any(type(value) is not bool for value in outcomes)
        ):
            raise ValueError(f"Baseline for {identifier} must contain {repeats} booleans.")
        references[identifier] = list(outcomes)

    async def run(candidate: _Item | None, item: _Item, index: int) -> bool:
        result = replay(candidate, item, index)
        if inspect.isawaitable(result):
            result = await result
        passed = result.get("passed") if isinstance(result, dict) else result
        if type(passed) is not bool:
            raise ValueError("Replay must return a boolean or {'passed': bool}.")
        return passed

    async def measure(candidate: _Item, items: Sequence[_Item]) -> _Counts:
        counts = _Counts()
        for item in items:
            if applies_to is not None and not applies_to(candidate, item):
                continue
            identifier = item["id"]
            if identifier not in references:
                references[identifier] = [await run(None, item, i) for i in range(repeats)]
            reference = references[identifier]
            passes = sum(reference)
            counts.passes += passes
            counts.attempts += repeats
            counts.flips += passes * (repeats - passes)
            for index, before in enumerate(reference):
                passed = await run(candidate, item, index)
                if passed and not before:
                    counts.fixes += 1
                if not passed and before:
                    counts.losses += 1
        return counts

    evidence = []
    for candidate in candidates:
        targets = await measure(candidate, cases["targets"])
        controls = await measure(candidate, cases["controls"])
        flips = targets.flips + controls.flips
        pairs = (targets.attempts + controls.attempts) * (repeats - 1) // 2
        net_fixes = targets.fixes - targets.losses - controls.losses

        # First matching reason wins, including when a regression coincides with no fix.
        if controls.attempts // repeats < min_controls:
            reason = "insufficient_controls"
        elif (controls.losses - max_breaks) * pairs > flips * controls.attempts:
            reason = "rejected_regression"
        elif targets.fixes < min_fixes:
            reason = "rejected_no_fix"
        elif net_fixes * pairs <= flips * targets.attempts:
            reason = "noise_dominated"
        else:
            reason = "admitted"

        evidence.append(
            {
                "candidate_id": candidate["id"],
                "target_fixes": targets.fixes,
                "target_losses": targets.losses,
                "target_attempts": targets.attempts,
                "control_breaks": controls.losses,
                "control_attempts": controls.attempts,
                "net_fixes": net_fixes,
                "reference_target_pass_rate": targets.pass_rate,
                "reference_control_pass_rate": controls.pass_rate,
                "reference_flip_rate": flips / pairs if pairs else None,
                "admitted": reason == "admitted",
                "reason": reason,
            }
        )
    return evidence
