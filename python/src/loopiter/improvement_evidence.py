"""Dependency-free bounded schemas, independent units and fixed-sample audit gates.

Scores are a single explicitly directed objective, not an average of unrelated metrics.
The paired Hoeffding bound assumes independent bounded units and a frozen audit set.
"""

import math
from copy import deepcopy

from . import _validation as v
from .acceptance_gate import (
    MAX_BOOTSTRAP_SAMPLES,
    decide_acceptance,
    decide_retention,
    gate_parameters,
    minimum_decisive_floor,
    not_measured_retention,
)
from .run_caps import validate_caps


def validate_schema(schema):
    v.fields(
        schema,
        [
            "type",
            "properties",
            "required",
            "additionalProperties",
            "enum",
            "minimum",
            "maximum",
            "maxLength",
        ],
    )
    v.enum(schema.get("type"), ["object", "string", "number", "boolean"], "schema type")
    if "enum" in schema and (type(schema["enum"]) is not list or not schema["enum"]):
        v.fail("invalid_policy", "Empty enum.")
    if schema["type"] == "object":
        v.obj(schema.get("properties"), "schema properties")
        if (
            schema.get("additionalProperties") is not False
            or type(schema.get("required")) is not list
        ):
            v.fail(
                "invalid_policy", "Objects require explicit fields and additionalProperties:false."
            )
        if any(key not in schema["properties"] for key in schema["required"]):
            v.fail("invalid_policy", "Unknown required field.")
        for child in schema["properties"].values():
            validate_schema(child)
    for name in ("minimum", "maximum"):
        if name in schema:
            v.finite(schema[name], name)
    if schema.get("minimum", -math.inf) > schema.get("maximum", math.inf):
        v.fail("invalid_policy", "Reversed bounds.")
    if "maxLength" in schema:
        v.integer(schema["maxLength"], "maxLength")
    if schema["type"] == "string" and "enum" not in schema and "maxLength" not in schema:
        v.fail("invalid_policy", "Prompt fragments require an explicit length bound.")
    if (
        schema["type"] == "number"
        and "enum" not in schema
        and not {"minimum", "maximum"} <= set(schema)
    ):
        v.fail("invalid_policy", "Numeric changes require explicit bounds.")


def validate_change(value, schema):
    v.json_value(value)
    if "enum" in schema and not any(
        v.fingerprint(value) == v.fingerprint(x) for x in schema["enum"]
    ):
        v.fail("forbidden_change", "Value outside enum.")
    kind = schema["type"]
    if kind == "object":
        v.obj(value, "change")
        if set(schema["required"]) - set(value) or set(value) - set(schema["properties"]):
            v.fail("forbidden_change", "Unknown or missing change fields.")
        for name, child in value.items():
            validate_change(child, schema["properties"][name])
    elif kind == "number":
        v.finite(value, "change")
        if not schema.get("minimum", -math.inf) <= value <= schema.get("maximum", math.inf):
            v.fail("forbidden_change", "Change outside bounds.")
    elif type(value) is not {"string": str, "boolean": bool}[kind]:
        v.fail("forbidden_change", "Change type mismatch.")
    if type(value) is str and len(value) > schema.get("maxLength", math.inf):
        v.fail("forbidden_change", "String limit exceeded.")


def _gates(rules):
    if type(rules) is not list or not rules:
        v.fail("invalid_policy", "Independent guardrails required.")
    for gate in rules:
        v.fields(gate, ["metric", "comparator", "value"], ("metric", "comparator", "value"))
        v.nonempty(gate["metric"], "metric")
        v.enum(gate["comparator"], ["gte", "lte"], "comparator")
        v.finite(gate["value"], "gate")


def validate_policy(p):
    v.json_value(p)
    names = (
        "version target change_schema objective guardrails trusted_sources minimum_new_units "
        "minimum_validation_units minimum_audit_units outcome_maturity_ms maximum_rows daily "
        "callback_reservation cooldown_ms rollout observation on_insufficient_evidence "
        "on_uncertain_deployment"
    ).split()
    v.fields(
        p,
        names
        + [
            "maximum_candidates",
            "maximum_proposal_calls",
            "maximum_consecutive_failures",
            "audit_method",
            "caps",
        ],
        tuple(names),
    )
    v.nonempty(p["version"], "policy version")
    v.target(p["target"])
    v.enum(p["target"]["kind"], ["prompt", "routing"], "autonomous target")
    validate_schema(p["change_schema"])
    o = p["objective"]
    v.fields(
        o,
        [
            "metric",
            "direction",
            "minimum_improvement",
            "range",
            "alpha",
            "acceptance",
            "minimum_effect",
            "confidence",
            "bootstrap_samples",
            "bootstrap_seed",
            "minimum_items",
            "minimum_validation_decisive",
            "minimum_audit_decisive",
            "decisive_floor",
            "max_regressions",
            "rejection_summary",
            "noise_floor",
            "retention",
        ],
        ("metric", "direction", "minimum_improvement", "range", "alpha"),
    )
    v.nonempty(o["metric"], "objective")
    v.enum(o["direction"], ["maximize", "minimize"], "direction")
    v.finite(o["minimum_improvement"], "minimum improvement", 0)
    if type(o["range"]) is not list or len(o["range"]) != 2:
        v.fail("invalid_policy", "Metric range required.")
    for x in o["range"]:
        v.finite(x, "range")
    v.finite(o["alpha"], "alpha")
    if o["range"][1] <= o["range"][0] or not 0 < o["alpha"] < 1:
        v.fail("invalid_policy", "Invalid range/alpha.")
    if "acceptance" in o:
        v.enum(o["acceptance"], ["confidence"], "acceptance")
    if "minimum_effect" in o:
        v.finite(o["minimum_effect"], "minimum effect")
    if "confidence" in o:
        v.finite(o["confidence"], "confidence")
        if not 0 < o["confidence"] < 1:
            v.fail("invalid_policy", "confidence must be between 0 and 1.")
    if "bootstrap_samples" in o:
        v.integer(o["bootstrap_samples"], "bootstrap samples", 100)
        if o["bootstrap_samples"] > MAX_BOOTSTRAP_SAMPLES:
            v.fail(
                "invalid_policy",
                f"bootstrap samples cannot exceed {MAX_BOOTSTRAP_SAMPLES}.",
            )
    if "bootstrap_seed" in o:
        if type(o["bootstrap_seed"]) is not int or isinstance(o["bootstrap_seed"], bool):
            v.fail("invalid_policy", "bootstrap seed must be an integer.")
    if "minimum_items" in o:
        v.integer(o["minimum_items"], "minimum items", 0)
    if "minimum_validation_decisive" in o:
        v.integer(o["minimum_validation_decisive"], "minimum validation decisive")
    if "minimum_audit_decisive" in o:
        v.integer(o["minimum_audit_decisive"], "minimum audit decisive")
    if "decisive_floor" in o:
        v.enum(o["decisive_floor"], ["sign_test", "headroom"], "decisive floor")
    if "max_regressions" in o:
        v.integer(o["max_regressions"], "max regressions", 0)
    if "rejection_summary" in o:
        if type(o["rejection_summary"]) is not bool:
            v.fail("invalid_policy", "rejection summary must be a boolean.")
        if o["rejection_summary"] and o.get("acceptance") != "confidence":
            v.fail("invalid_policy", "Rejection summaries require confidence acceptance.")
    if o.get("acceptance") != "confidence" and ("decisive_floor" in o or "max_regressions" in o):
        v.fail(
            "invalid_policy",
            "The headroom floor and the regression guard require confidence acceptance.",
        )
    if o.get("acceptance") != "confidence" and (
        "minimum_validation_decisive" in o or "minimum_audit_decisive" in o
    ):
        v.fail("invalid_policy", "Decisive-item minimums require confidence acceptance.")
    if "noise_floor" in o:
        if o.get("acceptance") != "confidence":
            v.fail("invalid_policy", "Noise floor requires confidence acceptance.")
        floor = o["noise_floor"]
        v.obj(floor, "noise floor")
        v.fields(floor, ["validation", "audit"])
        for key in ("validation", "audit"):
            if key in floor and type(floor[key]) is not bool:
                v.fail("invalid_policy", f"noise floor {key} must be a boolean.")
    if "retention" in o:
        if o.get("acceptance") != "confidence":
            v.fail("invalid_policy", "Retention requires confidence acceptance.")
        setting = o["retention"]
        v.obj(setting, "retention")
        v.fields(setting, ["margin", "confidence"], ("margin",))
        v.finite(setting["margin"], "retention margin", 0)
        if "confidence" in setting:
            v.finite(setting["confidence"], "retention confidence")
            if not 0 < setting["confidence"] < 1:
                v.fail("invalid_policy", "retention confidence must be between 0 and 1.")
    _gates(p["guardrails"])
    if type(p["trusted_sources"]) is not list or not p["trusted_sources"]:
        v.fail("invalid_policy", "Trusted sources required.")
    for source in p["trusted_sources"]:
        v.nonempty(source, "source")
    for key in (
        "minimum_new_units",
        "minimum_validation_units",
        "minimum_audit_units",
        "maximum_rows",
    ):
        v.integer(p[key], key)
    for key in ("outcome_maturity_ms", "cooldown_ms"):
        v.integer(p[key], key, 0)
    for name, keys in [
        ("daily", ["model_requests", "tokens", "deployments"]),
        ("callback_reservation", ["model_requests", "tokens"]),
    ]:
        v.fields(p[name], keys, tuple(keys))
        for key in keys:
            v.integer(p[name][key], key, 0)
    if p["daily"]["deployments"] < 1:
        v.fail("invalid_policy", "A positive deployment ceiling is required.")
    if "caps" in p:
        validate_caps(p["caps"])
    v.fields(p["rollout"], ["mode"], ("mode",))
    v.enum(p["rollout"]["mode"], ["immediate", "canary"], "rollout mode")
    obs = p["observation"]
    v.fields(
        obs,
        [
            "minimum_duration_ms",
            "timeout_ms",
            "minimum_units",
            "guardrails",
            "on_timeout",
            "on_failure",
        ],
        (
            "minimum_duration_ms",
            "timeout_ms",
            "minimum_units",
            "guardrails",
            "on_timeout",
            "on_failure",
        ),
    )
    v.integer(obs["minimum_duration_ms"], "minimum duration", 0)
    v.integer(obs["timeout_ms"], "timeout")
    v.integer(obs["minimum_units"], "minimum units")
    _gates(obs["guardrails"])
    if obs["timeout_ms"] <= obs["minimum_duration_ms"]:
        v.fail("invalid_policy", "Observation timeout must exceed minimum duration.")
    if (
        obs["on_timeout"],
        obs["on_failure"],
        p["on_insufficient_evidence"],
        p["on_uncertain_deployment"],
    ) != ("rollback", "rollback", "wait", "reconcile"):
        v.fail("invalid_policy", "Unsupported unsafe fallback.")
    for key in ("maximum_candidates", "maximum_proposal_calls", "maximum_consecutive_failures"):
        v.integer(p.get(key, 3), key)
    if "audit_method" in p:
        v.fields(p["audit_method"], ["name", "version"], ("name", "version"))
        v.nonempty(p["audit_method"]["name"], "audit method")
        v.nonempty(p["audit_method"]["version"], "audit method version")
    if p["objective"].get("acceptance") == "confidence":
        if p["rollout"]["mode"] != "immediate":
            v.fail(
                "invalid_policy",
                "Confidence acceptance requires immediate rollout. Canary observation still uses the fixed margin.",
            )
        if "audit_method" in p:
            v.fail(
                "invalid_policy",
                "Confidence acceptance does not combine with a custom audit method.",
            )
        floor = minimum_decisive_floor(o.get("confidence", 0.9))
        validation_decisive = o.get("minimum_validation_decisive", floor)
        audit_decisive = o.get("minimum_audit_decisive", floor)
        if validation_decisive < floor:
            v.fail(
                "invalid_policy",
                "minimum_validation_decisive is below the confidence decisive floor.",
            )
        if audit_decisive < floor:
            v.fail(
                "invalid_policy",
                "minimum_audit_decisive is below the confidence decisive floor.",
            )
        if p["minimum_validation_units"] < floor or p["minimum_audit_units"] < floor:
            v.fail(
                "invalid_policy",
                f"Confidence acceptance needs at least {floor} validation units and {floor} audit units.",
            )
        if p["minimum_validation_units"] < validation_decisive:
            v.fail(
                "invalid_policy",
                "minimum_validation_decisive cannot exceed minimum_validation_units.",
            )
        if p["minimum_audit_units"] < audit_decisive:
            v.fail(
                "invalid_policy",
                "minimum_audit_decisive cannot exceed minimum_audit_units.",
            )


def prepare_dataset(raw, policy, now):
    v.json_value(raw, 16 * 1024 * 1024)
    v.fields(
        raw,
        ["version", "optimization", "validation", "audit"],
        ("version", "optimization", "validation", "audit"),
    )
    v.nonempty(raw["version"], "dataset version")
    result = {"version": raw["version"]}
    ids, episodes, entities = set(), set(), set()
    last_time = -math.inf
    now_ms = v.timestamp(now).timestamp() * 1000
    for name in ("optimization", "validation", "audit"):
        rows = raw[name]
        if type(rows) is not list or len(rows) > policy["maximum_rows"]:
            v.fail("query_limit", "Invalid or oversized dataset partition.")
        grouped, local_ids = {}, {}
        for row in rows:
            names = "id episode_id entity_id occurred_at observed_at source input label".split()
            v.fields(row, names, tuple(names))
            for key in ("id", "episode_id", "entity_id", "source"):
                v.nonempty(row[key], key)
            occurred = v.timestamp(row["occurred_at"]).timestamp() * 1000
            observed = v.timestamp(row["observed_at"]).timestamp() * 1000
            if observed < occurred:
                v.fail("invalid_input", "Outcome predates execution.")
            if row["id"] in ids or row["episode_id"] in episodes or row["entity_id"] in entities:
                v.fail("dataset_leakage", "Dataset partitions overlap.")
            digest = v.fingerprint(row)
            if row["id"] in local_ids and local_ids[row["id"]] != digest:
                v.fail("conflicting_correction", "Duplicate row ID with conflicting content.")
            local_ids[row["id"]] = digest
            if (
                row["source"] not in policy["trusted_sources"]
                or observed + policy["outcome_maturity_ms"] > now_ms
            ):
                continue
            grouped.setdefault(row["episode_id"], []).append(row)
        eligible, entity_units = [], set()
        for episode in sorted(grouped):
            group = grouped[episode]
            if len({v.fingerprint(row["label"]) for row in group}) != 1:
                continue
            row = sorted(group, key=lambda r: r["id"])[0]
            if len({r["entity_id"] for r in group}) != 1:
                v.fail("invalid_input", "An episode must belong to one entity.")
            if row["entity_id"] in entity_units:
                continue
            entity_units.add(row["entity_id"])
            if v.timestamp(row["occurred_at"]).timestamp() <= last_time:
                v.fail("dataset_leakage", "Partitions must be strictly time separated.")
            eligible.append(row)
        ids.update(row["id"] for row in rows)
        episodes.update(row["episode_id"] for row in rows)
        entities.update(row["entity_id"] for row in rows)
        if eligible:
            last_time = max(v.timestamp(row["occurred_at"]).timestamp() for row in eligible)
        result[name] = deepcopy(sorted(eligible, key=lambda r: r["id"]))
    return result


def promotion_retention(policy, cases, best_ever):
    """Retention check for a candidate that has already passed audit.

    An omitted policy returns not_measured and does not read the ledger.
    The decisive floor follows the audit check. A higher retention confidence
    can only raise that floor.
    """
    setting = policy["objective"].get("retention")
    if not setting:
        return not_measured_retention()
    objective = policy["objective"]
    confidence = setting.get("confidence", objective.get("confidence", 0.9))
    floor = minimum_decisive_floor(confidence)
    audit_floor = minimum_decisive_floor(objective.get("confidence", 0.9))
    configured = objective.get("minimum_audit_decisive", max(floor, audit_floor))
    parameters = {
        "confidence": confidence,
        "minimum_decisive": max(floor, configured),
    }
    if "bootstrap_samples" in objective:
        parameters["samples"] = objective["bootstrap_samples"]
    if "bootstrap_seed" in objective:
        parameters["seed"] = objective["bootstrap_seed"]
    return decide_retention(
        enabled=True,
        candidate_items=[{"id": row["id"], "score": row["candidate"]} for row in cases],
        best_ever=best_ever,
        margin=setting["margin"],
        direction=objective["direction"],
        parameters=gate_parameters(parameters),
    )


def noise_floor_enabled(objective, audit=False):
    """True when this split re-scores the incumbent. Omitted or false leaves the check off."""
    setting = objective.get("noise_floor")
    if not setting:
        return False
    return bool(setting.get("audit") if audit else setting.get("validation"))


def confidence_decisive_minimum(objective, audit=False):
    floor = minimum_decisive_floor(objective.get("confidence", 0.9))
    key = "minimum_audit_decisive" if audit else "minimum_validation_decisive"
    return objective.get(key, floor)


def passes_gates(metrics, rules):
    v.obj(metrics, "metrics")
    for value in metrics.values():
        v.finite(value, "metric")
    return all(
        g["metric"] in metrics
        and (
            metrics[g["metric"]] >= g["value"]
            if g["comparator"] == "gte"
            else metrics[g["metric"]] <= g["value"]
        )
        for g in rules
    )


_ACCEPTANCE_CACHE: dict[str, dict] = {}


def _cached_acceptance(items, direction, parameters):
    key = v.fingerprint({"items": items, "direction": direction, "parameters": parameters})
    cached = _ACCEPTANCE_CACHE.get(key)
    if cached is not None:
        return cached
    decision = decide_acceptance(items, direction=direction, parameters=parameters)
    if len(_ACCEPTANCE_CACHE) > 32:
        _ACCEPTANCE_CACHE.clear()
    _ACCEPTANCE_CACHE[key] = decision
    return decision


def point_estimate_margin(policy, effect):
    """Immediate confidence checks minimum_improvement against the point estimate.

    The interval lower bound stays a separate rule. Canary observation keeps its
    own lower-bound check, so this returns None there.
    """
    objective = policy["objective"]
    if objective.get("acceptance") != "confidence":
        return None
    rollout = policy.get("rollout", {}).get("mode", "immediate")
    if rollout != "immediate":
        return None
    minimum = objective["minimum_improvement"]
    passed = effect >= minimum
    return {
        "minimum_improvement": minimum,
        "effect": effect,
        "passed": passed,
        "outcome": "passed" if passed else "below_margin",
    }


def compare(result, rows, p, audit=False):
    v.json_value(result, 16 * 1024 * 1024)
    v.fields(
        result,
        ["cases", "metrics", "estimated_serving_cost", "uncertainty"],
        ("cases", "metrics", "estimated_serving_cost"),
    )
    v.finite(result["estimated_serving_cost"], "serving cost", 0)
    cases = result["cases"]
    if type(cases) is not list or len(cases) != len(rows):
        v.fail("invalid_evaluation", "One result per independent dataset unit required.")
    ids, seen, a, b = {r["id"] for r in rows}, set(), 0, 0
    lo, hi = p["objective"]["range"]
    objective = p["objective"]
    measure_noise = (
        objective.get("acceptance") == "confidence"
        and not (audit and "audit_method" in p)
        and noise_floor_enabled(objective, audit)
    )
    for row in cases:
        v.fields(
            row,
            ["id", "baseline", "candidate", "baseline_repeat"],
            ("id", "baseline", "candidate"),
        )
        if row["id"] not in ids or row["id"] in seen:
            v.fail("invalid_evaluation", "Unrecognized/duplicate case.")
        seen.add(row["id"])
        scores = [row["baseline"], row["candidate"]]
        if "baseline_repeat" in row:
            scores.append(row["baseline_repeat"])
        elif measure_noise:
            v.fail(
                "invalid_evaluation", "Noise floor needs a second incumbent score on every item."
            )
        for value in scores:
            v.finite(value, "case", lo)
            if value > hi:
                v.fail("invalid_evaluation", "Score outside declared range.")
        a += row["baseline"]
        b += row["candidate"]
    n = len(rows)
    improvement = (b - a) / n * (1 if p["objective"]["direction"] == "maximize" else -1) if n else 0
    lower = (
        improvement - (hi - lo) * math.sqrt(2 * math.log(1 / p["objective"]["alpha"]) / n)
        if n
        else None
    )
    confidence = None
    if objective.get("acceptance") == "confidence" and not (audit and "audit_method" in p):
        partial = {}
        for source, target in (
            ("minimum_effect", "minimum_effect"),
            ("confidence", "confidence"),
            ("bootstrap_samples", "samples"),
            ("bootstrap_seed", "seed"),
            ("minimum_items", "minimum_items"),
        ):
            if source in objective:
                partial[target] = objective[source]
        partial["minimum_decisive"] = confidence_decisive_minimum(objective, audit)
        if "decisive_floor" in objective:
            partial["decisive_floor"] = objective["decisive_floor"]
        if objective.get("decisive_floor") == "headroom" or "max_regressions" in objective:
            partial["solved_score"] = lo if objective["direction"] == "minimize" else hi
        if "max_regressions" in objective:
            partial["max_regressions"] = objective["max_regressions"]
        confidence = _cached_acceptance(
            [
                {
                    "id": row["id"],
                    "incumbent": row["baseline"],
                    "candidate": row["candidate"],
                    **({"incumbentRepeat": row["baseline_repeat"]} if measure_noise else {}),
                }
                for row in cases
            ],
            objective["direction"],
            gate_parameters(partial),
        )
    if audit and "audit_method" in p:
        u = result.get("uncertainty")
        v.fields(
            u,
            ["method", "version", "lower_bound", "assumptions_valid"],
            ("method", "version", "lower_bound", "assumptions_valid"),
        )
        v.finite(u["lower_bound"], "custom lower bound")
        if (
            u["method"] != p["audit_method"]["name"]
            or u["version"] != p["audit_method"]["version"]
            or u["assumptions_valid"] is not True
        ):
            v.fail("invalid_evaluation", "Custom audit identity/assumptions not satisfied.")
        if not -(hi - lo) <= u["lower_bound"] <= improvement:
            v.fail("invalid_evaluation", "Custom lower bound inconsistent with observed effect.")
        lower = u["lower_bound"]
    margin = point_estimate_margin(p, improvement) if confidence else None
    # The interval rule is unchanged. Immediate confidence also requires the
    # point estimate to meet minimum_improvement. Canary does not use this check.
    margin_blocked = bool(margin and confidence["accept"] and not margin["passed"])
    if confidence:
        margin_passed = bool(n) and confidence["accept"] and not margin_blocked
        reported_lower = confidence["lower"]
    else:
        margin_passed = (
            bool(n) and (lower if audit else improvement) > p["objective"]["minimum_improvement"]
        )
        reported_lower = lower
    passed = bool(
        n
        and n >= p["minimum_audit_units" if audit else "minimum_validation_units"]
        and passes_gates(result["metrics"], p["guardrails"])
        and margin_passed
    )
    if confidence:
        outcome = "rejected" if margin_blocked else confidence["outcome"]
        reason = "below_minimum_improvement" if margin_blocked else confidence["reason"]
    else:
        outcome = "accepted" if passed else "rejected"
        reason = "accepted" if passed else "rejected"
    return {
        "passed": passed,
        "outcome": outcome,
        "reason": reason,
        "margin": margin,
        "margin_blocked": margin_blocked,
        "baseline": a / n if n else 0,
        "candidate": b / n if n else 0,
        "improvement": improvement,
        "lower": reported_lower,
        "upper": confidence["upper"] if confidence else None,
        "sample_count": n,
        "decisive": confidence["decisive"] if confidence else None,
        "required": confidence["required"] if confidence else None,
        "regressions": confidence["regressions"] if confidence else None,
        "regression_limit": confidence["regression_limit"] if confidence else None,
        "headroom": confidence["headroom"] if confidence else None,
        "noise_floor": confidence["noise_floor"]
        if confidence
        else {"value": None, "method": "not_measured", "items": None, "calls": None},
        "effective_threshold": confidence["effective_threshold"] if confidence else None,
        "binding_threshold": confidence["binding_threshold"] if confidence else None,
    }


def minimum_certifiable_audit_units(objective, gain=None):
    """Smallest fixed audit whose paired Hoeffding bound can clear the minimum.

    Omit gain to use the full score range, the largest effect this bound can see.
    A smaller audit cannot certify that gain at the configured alpha.
    """
    lo, hi = objective["range"]
    width = hi - lo
    minimum = objective["minimum_improvement"]
    alpha = objective["alpha"]
    v.finite(minimum, "minimum improvement", 0)
    v.finite(alpha, "alpha")
    if not width > 0 or not 0 < alpha < 1:
        v.fail("invalid_policy", "Cannot size an audit for this objective.")
    effect = width if gain is None else gain
    v.finite(effect, "gain", 0)
    if effect > width:
        v.fail("invalid_policy", "Gain cannot exceed the declared score range.")
    if effect <= minimum:
        v.fail(
            "invalid_policy",
            "No audit size can certify a gain that does not exceed the minimum improvement.",
        )
    gap = (effect - minimum) / width
    n = math.floor(2 * math.log(1 / alpha) / (gap * gap) + 1e-9) + 1

    def clears(size):
        return effect - width * math.sqrt(2 * math.log(1 / alpha) / size) > minimum

    while not clears(n):
        n += 1
        if n > 100_000_000:
            v.fail("invalid_policy", "Audit size needed to certify this gain is not usable.")
    return n


def describe_audit_floor(objective):
    """Explain that minimum_improvement is a floor, and size a few gains above it."""
    floor = minimum_certifiable_audit_units(objective)
    samples = []
    for gain in (0.05, 0.1, 0.2):
        label = f"{gain:.2f}"
        try:
            units = minimum_certifiable_audit_units(objective, gain)
        except v.LoopiterError:
            samples.append(
                f"a gain of {label} does not exceed the minimum improvement, "
                "so no sample size can certify it"
            )
        else:
            samples.append(f"a gain of {label} needs {units} units")
    minimum = objective["minimum_improvement"]
    alpha = objective["alpha"]
    return (
        f"minimumImprovement {minimum} is the lower bound a certified gain must clear, "
        f"not a gain {floor} units can certify. At least {floor} units are required before "
        f"even a full-range effect can pass. At alpha {alpha}, {'; '.join(samples)}."
    )
