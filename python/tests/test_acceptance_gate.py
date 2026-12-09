import base64
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import loopiter
from loopiter import LoopiterError
from loopiter.acceptance_gate import (
    REJECTION_LEDGER_LIMIT,
    REJECTION_SUMMARY_LIMIT,
    decide_acceptance,
    headroom_decisive_requirement,
    ledger_blocks,
    load_rejection_ledger,
    minimum_decisive_floor,
    rejection_edit,
    rejection_proposal_key,
    rejection_summary,
    remember_rejection,
)
from loopiter.decision_explain import (
    explain_decision_text,
    format_explanation,
    format_explanation_json,
)
from loopiter.improvement_evidence import compare


def pairs(count, incumbent, candidate):
    return [
        {"id": f"item-{index}", "incumbent": incumbent, "candidate": candidate}
        for index in range(count)
    ]


class AcceptanceGateTest(unittest.TestCase):
    def test_paired_rule_and_wilson_fallback(self):
        rule = {
            "minimum_effect": 0,
            "confidence": 0.9,
            "samples": 200,
            "seed": 17,
            "minimum_items": 0,
        }
        better = decide_acceptance(pairs(40, 0, 1), parameters=rule)
        self.assertTrue(better["accept"])
        self.assertEqual(better["method"], "paired-bootstrap")
        tied = decide_acceptance(pairs(40, 1, 1), parameters=rule)
        self.assertFalse(tied["accept"])
        worse = decide_acceptance(pairs(40, 1, 0), parameters=rule)
        self.assertFalse(worse["accept"])
        self.assertLess(worse["lower"], 0)
        clear = decide_acceptance(
            unpaired={
                "candidate_successes": 90,
                "candidate_trials": 100,
                "incumbent_successes": 40,
                "incumbent_trials": 100,
            },
            parameters=rule,
        )
        self.assertEqual(clear["method"], "newcombe-wilson")
        self.assertTrue(clear["accept"])
        noisy = decide_acceptance(
            unpaired={
                "candidate_successes": 52,
                "candidate_trials": 100,
                "incumbent_successes": 48,
                "incumbent_trials": 100,
            },
            parameters=rule,
        )
        self.assertFalse(noisy["accept"])
        guarded = decide_acceptance(pairs(4, 0, 1), parameters={**rule, "minimum_items": 10})
        self.assertEqual(guarded["reason"], "minimum_items")
        forward = decide_acceptance(
            [
                {"id": "b", "incumbent": 0, "candidate": 1},
                {"id": "a", "incumbent": 1, "candidate": 0},
            ],
            parameters=rule,
        )
        backward = decide_acceptance(
            [
                {"id": "a", "incumbent": 1, "candidate": 0},
                {"id": "b", "incumbent": 0, "candidate": 1},
            ],
            parameters=rule,
        )
        self.assertEqual(forward, backward)
        with self.assertRaises(ValueError):
            decide_acceptance(
                [
                    {"id": "a", "incumbent": 0, "candidate": 1},
                    {"id": "a", "incumbent": 1, "candidate": 0},
                ],
                parameters=rule,
            )
        fixture = json.loads(
            Path(__file__)
            .resolve()
            .parents[2]
            .joinpath("test/fixtures/acceptance-pairs.json")
            .read_text()
        )
        shared = decide_acceptance(fixture, parameters=rule)
        self.assertEqual(shared, decide_acceptance(list(reversed(fixture)), parameters=rule))
        self.assertIsInstance(shared["lower"], float)

    def test_compare_uses_the_confidence_rule_for_validation_and_audit(self):
        below = self.paired_cases(8, 192)
        at = self.paired_cases(10, 190)
        fixed = self.policy()
        confidence = self.policy()
        confidence["objective"] = {
            **confidence["objective"],
            "acceptance": "confidence",
            "minimum_effect": 0,
            "confidence": 0.9,
            "bootstrap_samples": 400,
            "bootstrap_seed": 17,
            "minimum_items": 0,
        }
        fixed_validation = compare(self.report_of(below), self.rows_of(below), fixed, False)
        below_validation = compare(self.report_of(below), self.rows_of(below), confidence, False)
        self.assertFalse(fixed_validation["passed"])
        self.assertEqual(fixed_validation["outcome"], "rejected")
        self.assertIsNone(fixed_validation["margin"])
        self.assertIsNone(fixed_validation["decisive"])
        self.assertLess(
            below_validation["improvement"], confidence["objective"]["minimum_improvement"]
        )
        self.assertGreater(below_validation["lower"], 0)
        self.assertFalse(below_validation["passed"])
        self.assertEqual(below_validation["outcome"], "rejected")
        self.assertTrue(below_validation["margin_blocked"])
        self.assertEqual(below_validation["margin"]["outcome"], "below_margin")
        self.assertEqual(below_validation["decisive"], 8)
        self.assertEqual(below_validation["required"], minimum_decisive_floor(0.9))
        self.assertFalse(
            compare(self.report_of(below), self.rows_of(below), confidence, True)["passed"]
        )

        at_validation = compare(self.report_of(at), self.rows_of(at), confidence, False)
        self.assertGreaterEqual(
            at_validation["improvement"], confidence["objective"]["minimum_improvement"]
        )
        self.assertGreater(at_validation["lower"], 0)
        self.assertTrue(at_validation["passed"])
        self.assertEqual(at_validation["outcome"], "accepted")
        self.assertFalse(at_validation["margin_blocked"])
        self.assertEqual(at_validation["margin"]["outcome"], "passed")
        self.assertTrue(compare(self.report_of(at), self.rows_of(at), confidence, True)["passed"])

    def paired_cases(self, wins, ties):
        cases = [{"id": f"up-{i}", "baseline": 0, "candidate": 1} for i in range(wins)]
        cases += [{"id": f"tie-{i}", "baseline": 0, "candidate": 0} for i in range(ties)]
        return cases

    def rows_of(self, cases):
        return [{"id": case["id"]} for case in cases]

    def report_of(self, cases):
        wins = sum(1 for case in cases if case["candidate"] > case["baseline"])
        return {
            "cases": cases,
            "metrics": {"accuracy": wins / len(cases)},
            "estimated_serving_cost": 0,
        }

    def test_decisive_floor_and_node_parity(self):
        self.assertEqual(minimum_decisive_floor(0.9), 5)
        self.assertEqual(minimum_decisive_floor(0.95), 6)
        rule = {
            "minimum_effect": 0,
            "confidence": 0.9,
            "samples": 200,
            "seed": 17,
            "minimum_items": 0,
            "minimum_decisive": 5,
        }
        short = decide_acceptance(pairs(4, 0, 1), parameters=rule)
        self.assertEqual(short["outcome"], "insufficient")
        self.assertEqual(short["decisive"], 4)
        self.assertEqual(short["required"], 5)
        self.assertIsNone(short["lower"])
        enough = decide_acceptance(pairs(5, 0, 1), parameters=rule)
        self.assertEqual(enough["outcome"], "accepted")
        self.assertGreater(enough["lower"], 0)
        ties = decide_acceptance(pairs(12, 1, 1), parameters=rule)
        self.assertEqual(ties["decisive"], 0)
        self.assertEqual(ties["outcome"], "insufficient")
        self.assertEqual(short["effect"], 1)
        self.assertEqual(enough["decisive"], 5)
        self.assertEqual(short["reason"], "insufficient_decisive")
        legacy = {
            "schemaVersion": 1,
            "kind": "acceptance-decisions",
            "seeds": [
                {
                    "seed": 4,
                    "baseline": {"id": "baseline", "promptHash": "base"},
                    "served": {"id": "baseline", "promptHash": "base"},
                    "rounds": [
                        {
                            "round": 0,
                            "candidateId": "legacy",
                            "promptHash": "old",
                            "incumbentId": "baseline",
                            "incumbentPromptHash": "base",
                            "split": "validation",
                            "rule": {
                                "minimumEffect": 0,
                                "confidence": 0.9,
                                "samples": 200,
                                "seed": 17,
                                "minimumItems": 0,
                            },
                            "decision": {
                                "accept": True,
                                "reason": "accepted",
                                "lower": 1,
                                "upper": 1,
                                "effect": 1,
                                "method": "paired-bootstrap",
                                "itemCount": 4,
                            },
                        }
                    ],
                }
            ],
        }
        text = format_explanation(explain_decision_text(json.dumps(legacy)))
        self.assertIn("decisive null required null", text)
        self.assertIn("noise null method not_measured", text)
        self.assertNotIn("noise 0", text)
        self.assertIn("audit null", text)
        self.assertNotIn("decisive 0", text)
        self.assertIsNone(
            explain_decision_text(json.dumps(legacy))["seeds"][0]["candidates"][0]["audit"]
        )
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "legacy.json"
            path.write_text(json.dumps(legacy), encoding="utf-8")
            broken = Path(directory) / "broken.json"
            broken.write_text("{", encoding="utf-8")
            root = Path(__file__).resolve().parents[2]
            env = {**os.environ, "PYTHONPATH": str(root / "python" / "src")}
            bad = subprocess.run(
                [sys.executable, "-m", "loopiter", "explain", str(broken)],
                cwd=root,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(bad.returncode, 1)
            usage = subprocess.run(
                [sys.executable, "-m", "loopiter", "explain"],
                cwd=root,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(usage.returncode, 2)
            explained = subprocess.run(
                [sys.executable, "-m", "loopiter", "explain", str(path), "--json"],
                cwd=root,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(explained.returncode, 0, explained.stderr)
            parsed = json.loads(explained.stdout)
            self.assertIsNone(parsed["seeds"][0]["candidates"][0]["audit"])
            self.assertIsNone(parsed["seeds"][0]["candidates"][0]["validation"]["decisive"])
            crafted = {
                "schemaVersion": 1,
                "kind": "acceptance-decisions",
                "seeds": [
                    {
                        "seed": 1,
                        "baseline": {"id": "baseline", "promptHash": "base"},
                        "served": {"id": "baseline", "promptHash": "base"},
                        "rounds": [
                            {
                                "round": 0,
                                "candidateId": "c\u007f\u009b2J\u202e\u00e9\U0001f600\nseed 1 c9 audit round 9 accepted",
                                "promptHash": "p",
                                "incumbentId": "baseline",
                                "incumbentPromptHash": "base",
                                "split": "validation",
                                "rule": {
                                    "minimumEffect": 0,
                                    "confidence": 0.9,
                                    "samples": 200,
                                    "seed": 17,
                                    "minimumItems": 0,
                                },
                                "decision": {
                                    "accept": False,
                                    "outcome": "rejected",
                                    "reason": "below\u001b[2J\u007f",
                                    "lower": -1,
                                    "upper": 0,
                                    "effect": -1,
                                    "method": "paired-bootstrap",
                                    "itemCount": 5,
                                    "decisive": 5,
                                    "required": 5,
                                },
                            }
                        ],
                    }
                ],
            }
            crafted_path = Path(directory) / "crafted.json"
            crafted_path.write_text(json.dumps(crafted), encoding="utf-8")
            shown = format_explanation(explain_decision_text(json.dumps(crafted)))
            self.assertEqual(len(shown.strip().splitlines()), 2)
            self.assertNotIn("\u001b", shown)
            self.assertNotIn("\u007f", shown)
            self.assertNotIn("\u009b", shown)
            self.assertNotIn("\u202e", shown)
            self.assertNotIn("\u00e9", shown)
            self.assertNotIn("\U0001f600", shown)
            self.assertIn("\\nseed 1 c9", shown)
            self.assertIn("\\u001b", shown)
            self.assertIn("\\u007f", shown)
            self.assertIn("\\u009b", shown)
            self.assertIn("\\u202e", shown)
            self.assertIn("\\u00e9", shown)
            self.assertIn("\\ud83d\\ude00", shown)
            crafted_json = subprocess.run(
                [sys.executable, "-m", "loopiter", "explain", str(crafted_path), "--json"],
                cwd=root,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(crafted_json.returncode, 0, crafted_json.stderr)
            parsed_crafted = json.loads(crafted_json.stdout)
            candidate = parsed_crafted["seeds"][0]["candidates"][0]
            self.assertEqual(
                candidate["candidateId"],
                "c\u007f\u009b2J\u202e\u00e9\U0001f600\nseed 1 c9 audit round 9 accepted",
            )
            self.assertEqual(candidate["validation"]["reason"], "below\u001b[2J\u007f")
            rendered = format_explanation_json(explain_decision_text(json.dumps(crafted)))
            self.assertTrue(rendered.isascii())
            self.assertEqual(json.loads(rendered), json.loads(crafted_json.stdout))

    def test_noise_floor_matches_the_shared_fixture(self):
        spec = json.loads(
            Path(__file__)
            .resolve()
            .parents[2]
            .joinpath("test/fixtures/noise-floor.json")
            .read_text()
        )
        rule = {
            "minimum_effect": 0,
            "confidence": spec["confidence"],
            "samples": spec["samples"],
            "seed": spec["seed"],
            "minimum_items": 0,
        }

        def expand(kind):
            block = spec[kind]
            rows = []
            for index in range(block["count"]):
                repeat = (
                    block["repeat"]
                    if "repeat" in block
                    else block["evenRepeat"]
                    if index % 2 == 0
                    else block["oddRepeat"]
                )
                rows.append(
                    {
                        "id": f"item-{index}",
                        "incumbent": block["incumbent"],
                        "candidate": block["candidate"],
                        "incumbentRepeat": repeat,
                    }
                )
            return rows

        steady_items = expand("deterministic")
        steady = decide_acceptance(steady_items, parameters=rule)
        plain_items = [
            {"id": item["id"], "incumbent": item["incumbent"], "candidate": item["candidate"]}
            for item in steady_items
        ]
        plain = decide_acceptance(plain_items, parameters=rule)
        snake = decide_acceptance(
            [
                {
                    "id": item["id"],
                    "incumbent": item["incumbent"],
                    "candidate": item["candidate"],
                    "incumbent_repeat": item["incumbentRepeat"],
                }
                for item in steady_items
            ],
            parameters=rule,
        )
        self.assertEqual(snake["noise_floor"], steady["noise_floor"])
        self.assertEqual(snake["accept"], steady["accept"])
        self.assertEqual(snake["binding_threshold"], steady["binding_threshold"])
        with self.assertRaises(ValueError) as unknown:
            decide_acceptance(
                [{"id": "a", "incumbent": 0, "candidate": 1, "repeat": 0}],
                parameters=rule,
            )
        self.assertIn("Unknown paired item field repeat", str(unknown.exception))
        self.assertEqual(steady["noise_floor"]["value"], 0)
        self.assertEqual(steady["noise_floor"]["method"], "paired-bootstrap")
        self.assertEqual(steady["noise_floor"]["calls"], len(steady_items))
        self.assertEqual(steady["binding_threshold"], "tie")
        self.assertEqual(steady["accept"], plain["accept"])
        self.assertEqual(steady["lower"], plain["lower"])
        self.assertIsNone(plain["noise_floor"]["value"])
        self.assertEqual(plain["noise_floor"]["method"], "not_measured")
        self.assertIsNone(plain["effective_threshold"])
        raised = {**rule, "minimum_effect": 0.2}
        above = decide_acceptance(steady_items, parameters=raised)
        above_plain = decide_acceptance(plain_items, parameters=raised)
        self.assertEqual(above["binding_threshold"], "minimum_effect")
        self.assertEqual(above["accept"], above_plain["accept"])
        self.assertEqual(above["lower"], above_plain["lower"])
        noisy_items = expand("noisy")
        jitter = decide_acceptance(noisy_items, parameters=rule)
        jitter_plain = decide_acceptance(
            [
                {"id": item["id"], "incumbent": item["incumbent"], "candidate": item["candidate"]}
                for item in noisy_items
            ],
            parameters=rule,
        )
        self.assertTrue(jitter_plain["accept"])
        self.assertIsNone(jitter_plain["noise_floor"]["value"])
        self.assertGreater(jitter["noise_floor"]["value"], 0)
        self.assertGreater(jitter["noise_floor"]["value"], jitter["lower"])
        self.assertFalse(jitter["accept"])
        self.assertEqual(jitter["binding_threshold"], "noise_floor")
        self.assertEqual(jitter["effective_threshold"], jitter["noise_floor"]["value"])
        text = format_explanation(
            explain_decision_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "kind": "acceptance-decisions",
                        "seeds": [
                            {
                                "seed": 3,
                                "baseline": {"id": "baseline", "promptHash": "base"},
                                "served": {"id": "baseline", "promptHash": "base"},
                                "rounds": [
                                    {
                                        "round": 0,
                                        "candidateId": "steady",
                                        "promptHash": "steady",
                                        "split": "validation",
                                        "rule": {
                                            "minimumEffect": 0,
                                            "confidence": 0.9,
                                            "samples": 200,
                                            "seed": 17,
                                            "minimumItems": 0,
                                        },
                                        "decision": {
                                            "accept": True,
                                            "outcome": "accepted",
                                            "reason": "accepted",
                                            "lower": 1,
                                            "upper": 1,
                                            "effect": 1,
                                            "method": "paired-bootstrap",
                                            "itemCount": 8,
                                            "decisive": 8,
                                            "required": None,
                                            "noiseFloor": {
                                                "value": 0,
                                                "method": "paired-bootstrap",
                                                "items": 8,
                                                "calls": 8,
                                            },
                                            "effectiveThreshold": 0,
                                            "bindingThreshold": "tie",
                                        },
                                    }
                                ],
                            }
                        ],
                    }
                )
            )
        )
        self.assertIn("noise 0 method paired-bootstrap", text)
        self.assertIn("binding tie", text)
        self.assertIn('"steady" audit null', text)
        self.assertNotIn("noise 0 method not_measured", text)
        rows = [{"id": item["id"]} for item in noisy_items]
        report = {
            "cases": [
                {
                    "id": item["id"],
                    "baseline": item["incumbent"],
                    "candidate": item["candidate"],
                    "baseline_repeat": item["incumbentRepeat"],
                }
                for item in noisy_items
            ],
            "metrics": {"accuracy": 0.55},
            "estimated_serving_cost": 0,
        }
        confidence = self.policy()
        confidence["objective"] = {
            **confidence["objective"],
            "acceptance": "confidence",
            "minimum_effect": 0,
            "confidence": 0.9,
            "bootstrap_samples": 200,
            "bootstrap_seed": 17,
            "minimum_items": 0,
            "noise_floor": {"validation": True},
        }
        rejected = compare(report, rows, confidence, False)
        self.assertFalse(rejected["passed"])
        self.assertEqual(rejected["binding_threshold"], "noise_floor")
        self.assertIsNone(compare(report, rows, confidence, True)["noise_floor"]["value"])
        off = self.policy()
        off["objective"] = {**confidence["objective"]}
        del off["objective"]["noise_floor"]
        self.assertEqual(compare(report, rows, off, False)["noise_floor"]["method"], "not_measured")
        missing = {
            **report,
            "cases": [
                {"id": item["id"], "baseline": item["baseline"], "candidate": item["candidate"]}
                for item in report["cases"]
            ],
        }
        with self.assertRaises(LoopiterError):
            compare(missing, rows, confidence, False)

    def test_headroom_floor_accepts_a_real_gain_and_rejects_noise(self):
        self.assertEqual(headroom_decisive_requirement(5, 12, 60), 5)
        self.assertEqual(headroom_decisive_requirement(5, 4, 60), 4)
        self.assertEqual(headroom_decisive_requirement(5, 0, 60), 5)
        rule = {
            "minimum_effect": 0,
            "confidence": 0.9,
            "samples": 500,
            "seed": 17,
            "minimum_items": 0,
            "minimum_decisive": 5,
            "decisive_floor": "headroom",
            "solved_score": 1,
            "max_regressions": 1,
        }
        obvious = decide_acceptance(
            [*self._rows(12, 0, 1), *self._rows(48, 1, 1, start=12)], parameters=rule
        )
        self.assertTrue(obvious["accept"])
        self.assertEqual(obvious["reason"], "accepted")
        self.assertEqual(obvious["item_count"], 60)
        self.assertEqual(obvious["headroom"], 12)
        self.assertEqual(obvious["regressions"], 0)
        self.assertGreater(obvious["lower"], 0)
        capped = decide_acceptance(
            [*self._rows(4, 0, 1), *self._rows(56, 1, 1, start=4)], parameters=rule
        )
        self.assertTrue(capped["accept"])
        self.assertEqual(capped["required"], 4)
        self.assertGreater(capped["lower"], 0)
        one_of_three = decide_acceptance(
            [
                *self._rows(1, 0, 1),
                *self._rows(2, 0, 0, start=1),
                *self._rows(15, 1, 1, start=3),
            ],
            parameters=rule,
        )
        self.assertEqual(one_of_three["item_count"], 18)
        self.assertEqual(one_of_three["headroom"], 3)
        self.assertEqual(one_of_three["decisive"], 1)
        self.assertEqual(one_of_three["required"], 3)
        self.assertEqual(one_of_three["outcome"], "insufficient")
        self.assertIsNone(one_of_three["lower"])
        solved = decide_acceptance(self._rows(18, 1, 1), parameters=rule)
        self.assertEqual(solved["headroom"], 0)
        self.assertEqual(solved["required"], 5)
        self.assertEqual(solved["outcome"], "insufficient")
        for fixes in (1, 2):
            thin = decide_acceptance(
                [*self._rows(fixes, 0, 1), *self._rows(18 - fixes, 1, 1, start=fixes)],
                parameters=rule,
            )
            self.assertEqual(thin["headroom"], fixes)
            self.assertEqual(thin["outcome"], "insufficient")
            self.assertEqual(thin["reason"], "insufficient_decisive")
            self.assertIsNone(thin["lower"])
        certified = decide_acceptance(
            [*self._rows(3, 0, 1), *self._rows(15, 1, 1, start=3)],
            parameters=rule,
        )
        self.assertEqual(certified["item_count"], 18)
        self.assertEqual(certified["headroom"], 3)
        self.assertTrue(certified["accept"])
        self.assertGreater(certified["lower"], 0)
        short = [
            *self._rows(1, 1, 0),
            *self._rows(3, 0, 0, start=1),
            *self._rows(6, 1, 1, start=4),
        ]
        short_base = {
            "decisive_floor": "headroom",
            "solved_score": 1,
            "samples": 500,
            "seed": 17,
        }
        for extra in ({}, {"max_regressions": 1}):
            decision = decide_acceptance(short, parameters={**short_base, **extra})
            self.assertEqual(decision["decisive"], 1)
            self.assertEqual(decision["headroom"], 3)
            self.assertEqual(decision["required"], 3)
            self.assertEqual(decision["item_count"], 10)
            self.assertLess(decision["effect"], 0)
            self.assertEqual(decision["upper"], 0)
            self.assertFalse(decision["accept"])
            self.assertEqual(decision["outcome"], "rejected")
            self.assertEqual(decision["reason"], "below_minimum_effect")
        blocked = decide_acceptance(short, parameters={**short_base, "max_regressions": 0})
        self.assertEqual(blocked["outcome"], "rejected")
        self.assertEqual(blocked["reason"], "regression_guard")
        tied = decide_acceptance(self._rows(10, 1, 1), parameters=short_base)
        self.assertEqual(tied["outcome"], "insufficient")
        self.assertEqual(tied["reason"], "insufficient_decisive")
        self.assertIsNone(tied["upper"])
        harmful_items = [*self._rows(18, 1, 0), *self._rows(2, 0, 0, start=18)]
        harmful = decide_acceptance(
            harmful_items,
            parameters={"decisive_floor": "headroom", "solved_score": 1},
        )
        plain = decide_acceptance(harmful_items)
        self.assertFalse(harmful["accept"])
        self.assertEqual(harmful["outcome"], "rejected")
        self.assertEqual(harmful["reason"], "below_minimum_effect")
        self.assertEqual(harmful["effect"], -0.9)
        self.assertEqual(harmful["headroom"], 2)
        self.assertEqual(harmful["item_count"], 20)
        self.assertEqual(harmful["lower"], plain["lower"])
        self.assertEqual(harmful["upper"], plain["upper"])
        self.assertLess(harmful["upper"], 0)
        self.assertEqual(plain["outcome"], "rejected")
        self.assertEqual(plain["reason"], "below_minimum_effect")
        positive = decide_acceptance(
            [*self._rows(2, 0, 1), *self._rows(18, 1, 1, start=2)],
            parameters={"decisive_floor": "headroom", "solved_score": 1, "minimum_effect": 1},
        )
        self.assertGreater(positive["effect"], 0)
        self.assertLess(positive["upper"], 1)
        self.assertEqual(positive["outcome"], "rejected")
        self.assertEqual(positive["reason"], "below_minimum_effect")
        noisy_rule = {**rule, "max_regressions": 15}
        noisy = decide_acceptance(
            [*self._rows(16, 0, 1), *self._rows(15, 1, 0, start=16)], parameters=noisy_rule
        )
        self.assertFalse(noisy["accept"])
        self.assertEqual(noisy["reason"], "below_minimum_effect")
        self.assertLessEqual(noisy["lower"], 0)
        guarded = decide_acceptance(
            [
                *self._rows(20, 0, 1),
                *self._rows(2, 1, 0, start=20),
                *self._rows(38, 1, 1, start=22),
            ],
            parameters=rule,
        )
        self.assertFalse(guarded["accept"])
        self.assertEqual(guarded["reason"], "regression_guard")
        self.assertEqual(guarded["regressions"], 2)
        self.assertGreater(guarded["lower"], 0)

    def test_compare_uses_the_low_end_of_the_range_when_minimizing(self):
        policy = {
            "objective": {
                "metric": "cost",
                "direction": "minimize",
                "minimum_improvement": 0,
                "range": [0, 1],
                "alpha": 0.05,
                "acceptance": "confidence",
                "minimum_effect": 0,
                "confidence": 0.9,
                "bootstrap_samples": 500,
                "bootstrap_seed": 17,
                "minimum_validation_decisive": 5,
                "decisive_floor": "headroom",
                "max_regressions": 1,
            },
            "guardrails": [],
            "minimum_validation_units": 1,
            "minimum_audit_units": 1,
            "rollout": {"mode": "immediate"},
        }
        gain = [
            *[{"id": f"down-{index}", "baseline": 1, "candidate": 0} for index in range(12)],
            *[{"id": f"solved-{index}", "baseline": 0, "candidate": 0} for index in range(48)],
        ]
        gained = compare(self.report_of(gain), self.rows_of(gain), policy, False)
        self.assertTrue(gained["passed"])
        self.assertEqual(gained["headroom"], 12)
        self.assertEqual(gained["regressions"], 0)
        self.assertGreater(gained["lower"], 0)
        mixed = [
            *[{"id": f"down-{index}", "baseline": 1, "candidate": 0} for index in range(20)],
            *[{"id": f"up-{index}", "baseline": 0, "candidate": 1} for index in range(2)],
            *[{"id": f"solved-{index}", "baseline": 0, "candidate": 0} for index in range(38)],
        ]
        regressed = compare(self.report_of(mixed), self.rows_of(mixed), policy, False)
        self.assertEqual(regressed["outcome"], "rejected")
        self.assertEqual(regressed["reason"], "regression_guard")
        self.assertEqual(regressed["regressions"], 2)
        self.assertEqual(regressed["headroom"], 20)

    def test_rejection_ledger_blocks_a_repeated_proposal(self):
        proposal = {"bullets": "try the other order"}
        proposal_key = "32599281f27efdda33964d5bd0afddc5c66c59df826c0b51569dd1d3fc4d5e3d"
        self.assertEqual(rejection_proposal_key(proposal), proposal_key)
        hidden = rejection_edit(proposal, "regression_guard", 0.2, 0.1, 0.3, 12, 5, 2, 60)
        self.assertEqual(hidden["proposal"], proposal_key)
        self.assertEqual(hidden["summary"], "")
        edit = rejection_edit(
            proposal,
            "regression_guard",
            0.2,
            0.1,
            0.3,
            12,
            5,
            2,
            60,
            include_summary=True,
        )
        self.assertEqual(edit["proposal"], proposal_key)
        self.assertIn("try the other order", edit["summary"])
        ledger = remember_rejection({"entries": []}, edit)
        self.assertTrue(ledger_blocks(ledger, edit["proposal"]))
        self.assertFalse(ledger_blocks(ledger, rejection_proposal_key({"bullets": "other"})))
        updated = rejection_edit(
            proposal,
            "below_minimum_effect",
            0.01,
            -0.02,
            0.04,
            31,
            5,
            15,
            31,
            include_summary=True,
        )
        ledger = remember_rejection(ledger, updated)
        self.assertEqual(len(ledger["entries"]), 1)
        self.assertEqual(ledger["entries"][0]["reason"], "below_minimum_effect")
        self.assertEqual(load_rejection_ledger(json.loads(json.dumps(ledger))), ledger)
        with self.assertRaises(ValueError):
            load_rejection_ledger({"entries": [{"proposal": "nope"}]})
        rows = [
            rejection_edit({"id": index}, "below_minimum_effect", 0, 0, 0, 10, 5, None, 60)
            for index in range(REJECTION_LEDGER_LIMIT + 3)
        ]
        full = {"entries": []}
        for row in rows:
            full = remember_rejection(full, row)
        self.assertEqual(len(full["entries"]), REJECTION_LEDGER_LIMIT)
        self.assertFalse(ledger_blocks(full, rows[0]["proposal"]))
        self.assertTrue(ledger_blocks(full, rows[-1]["proposal"]))
        aliased = json.loads(json.dumps(edit))
        aliased["itemCount"] = aliased.pop("item_count")
        loaded = load_rejection_ledger({"entries": [aliased]})
        self.assertEqual(loaded["entries"][0]["item_count"], edit["item_count"])

    def test_a_lone_surrogate_proposal_digest_matches_node(self):
        self.assertEqual(
            rejection_proposal_key({"note": "\ud800"}),
            "af7f162b2ae90c8ba6787b8dec2650a37e9e87e2e562cb0f6dea276d081bd033",
        )

    def test_rejection_excerpt_redacts_a_key_that_starts_the_next_line(self):
        from loopiter.declared_secrets import redact_known_secrets

        long_key = "".join(["sk-", "abcd", "efghijklmnop"])
        proj_key = "".join(["sk-", "pro", "j-", "abcd", "efghijklmnop"])
        ordinary = " ".join(
            [
                "risk-assessment",
                "task-runner",
                "desk-lamp",
                "risk-assessmentsummary",
                "task-scheduler-config",
                "risk-based-approach-for-review",
                "flask-restful-extension",
            ]
        )
        self.assertEqual(redact_known_secrets(ordinary, []), ordinary)
        self.assertIn(long_key, redact_known_secrets(f"key{long_key}", []))
        short_key = "".join(["sk-", "abcd", "wxyz"])
        self.assertIn(short_key, redact_known_secrets(f"key{short_key}", []))
        aws = "".join(["AKIA", "ABCDEFGHIJKLMNOP"])
        self.assertNotIn(aws, redact_known_secrets("".join([aws, "9"]), []))
        for key in (long_key, proj_key, short_key):
            for escape in ("\\n", "\\t"):
                self.assertNotIn(key, redact_known_secrets(f"note{escape}{key}", []))
        unicode_escape = "x\\u000a"
        for key in (long_key, proj_key):
            self.assertNotIn(key, redact_known_secrets(f"{unicode_escape}{key} tail", []))
        self.assertIn(
            "risk-assessmentsummary",
            redact_known_secrets(f"{unicode_escape}risk-assessmentsummary", []),
        )
        for key in (long_key, proj_key, short_key):
            summary = rejection_summary(f"intro\n{key}")
            self.assertNotIn(key, summary)
            self.assertIn("[redacted]", summary)

    def test_rejection_excerpt_redacts_a_declared_password_split_by_a_newline(self):
        secret = "welcomepass99"
        split = f"{secret[:4]}\n{secret[4:]}"
        parsed = json.loads(rejection_summary({"note": split}, [secret]))
        self.assertNotIn(secret[:4], parsed["note"])
        self.assertNotIn(secret[4:], parsed["note"])
        self.assertIn("[redacted]", parsed["note"])

    def test_rejection_excerpt_keeps_both_keys_that_redact_to_the_same_text(self):
        secret = "welcomepass"
        parsed = json.loads(rejection_summary({secret: "one", secret.upper(): "two"}, [secret]))
        self.assertEqual(sorted(parsed), ["[redacted]", "[redacted]#2"])
        self.assertEqual(sorted(parsed.values()), ["one", "two"])

    def test_integral_float_proposal_digest_matches_node(self):
        self.assertEqual(
            rejection_proposal_key({"score": 1.0}),
            "9b9b3a1471309177261cfe65ea9c298e0dd372e4b5d087f8d35d7b732485373d",
        )

    def test_rejection_excerpt_keeps_a_prototype_named_key(self):
        summary = rejection_summary({"__proto__": {"note": "kept-value"}})
        self.assertEqual(summary, '{"__proto__":{"note":"kept-value"}}')

    def test_rejection_excerpt_redacts_a_declared_password_before_serialization(self):
        quoted = 'p"ss\\word'
        once = json.dumps(quoted)[1:-1]
        twice = json.dumps(once)[1:-1]
        for spelling in (quoted, once, twice):
            parsed = json.loads(
                rejection_summary({"meta": {"note": f"pw {spelling}"}, spelling: "kept"}, [quoted])
            )
            note = parsed["meta"]["note"]
            self.assertNotIn(quoted, note)
            self.assertNotIn(once, note)
            self.assertNotIn(twice, note)
            self.assertIn("[redacted]", note)
            self.assertFalse(any(quoted in key or once in key or twice in key for key in parsed))

    def test_rejection_summaries_redact_shaped_tokens_case_and_a_cut_marker(self):
        from loopiter.declared_secrets import redact_known_secrets, trim_partial_redaction_marker

        jwt = "".join(["eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJ1c2VyIn0.", "signaturevalue"])
        aws = "".join(["AKIA", "ABCDEFGHIJKLMNOP"])
        sk = "".join(["sk-", "bare", "secretvalue99"])
        glued = rejection_summary(f"key{jwt} key{aws} {sk}")
        self.assertNotIn(jwt, glued)
        self.assertNotIn(aws, glued)
        self.assertNotIn(sk, glued)
        secret = "Welcomepass99"
        encoded = base64.b64encode(secret.encode()).decode("ascii")
        changed = rejection_summary(f"see {secret.lower()} {encoded}", [secret])
        self.assertNotIn(secret.lower(), changed.lower())
        self.assertNotIn(encoded, changed)
        self.assertEqual(trim_partial_redaction_marker("Bearer [re"), "Bearer ")
        self.assertEqual(trim_partial_redaction_marker("done [redacted]"), "done [redacted]")
        summary = rejection_summary("a" * (REJECTION_SUMMARY_LIMIT - 10) + "Bearer [redacted]TAIL")
        self.assertFalse(summary.endswith(("[re", "[red", "[reda")))
        self.assertNotIn("TAIL", summary)
        alphabet = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        long_secret = (alphabet * 2)[:84]
        for index in range(1, 84):
            head, tail = long_secret[:index], long_secret[index:]
            self.assertEqual(
                redact_known_secrets(f"{head}\n{tail}", [long_secret]),
                "[redacted]",
            )
        self.assertEqual(
            redact_known_secrets(f"{long_secret[:4]}\r{long_secret[4:]}", [long_secret]),
            "[redacted]",
        )
        self.assertEqual(
            redact_known_secrets(f"{long_secret[:4]}\t{long_secret[4:]}", [long_secret]),
            "[redacted]",
        )

    def test_proposal_digests_match_for_non_ascii_text_and_negative_zero(self):
        self.assertIs(loopiter.rejection_edit, rejection_edit)
        self.assertEqual(loopiter.REJECTION_LEDGER_LIMIT, REJECTION_LEDGER_LIMIT)
        self.assertEqual(loopiter.REJECTION_SUMMARY_LIMIT, REJECTION_SUMMARY_LIMIT)
        self.assertEqual(
            loopiter.incumbent_headroom([{"incumbent": 0}, {"incumbent": 1}], "maximize", 1),
            1,
        )
        corpus = {
            "accent": "café",
            "quotes": "“quoted”",
            "dash": "em — dash",
            "emoji": "😀",
            "zero": -0.0,
            "nested": [-0.0, "é"],
        }
        self.assertEqual(
            rejection_proposal_key(corpus),
            "f338757d02e796c3b5e7a1b5680d57e7186b13c6ee7664d4c3ed2f732c96d464",
        )
        self.assertEqual(rejection_proposal_key(-0.0), rejection_proposal_key(0))
        self.assertEqual(
            loopiter.fingerprint(-0.0),
            "c26617c7ccbcaa6631b45d851b8cf56e21d2ca624bdb1193afdbd4b560702cec",
        )
        self.assertEqual(
            loopiter.fingerprint({"label": "café"}),
            "980621f334b0074835b912bdd9b6df41498b76781d00c7442a50773041092463",
        )
        summary = rejection_summary(("é" * 100) + "😀" + ("é" * REJECTION_SUMMARY_LIMIT))
        self.assertEqual(len(summary), REJECTION_SUMMARY_LIMIT)
        self.assertIn("😀", summary)
        self.assertEqual(
            rejection_proposal_key(summary),
            "8a0fed834d3f1ec7944b3a1ed7f1a742fb78b53b02b5a3dcbee1a9476fb792ab",
        )

    def test_rejection_summary_redacts_secrets_before_it_is_cut(self):
        password = "welcomepass"
        harness_key = "plainharnesskey99"
        summary = rejection_summary(
            {"note": f"keep {password} and {harness_key}"},
            [password, harness_key],
        )
        self.assertNotIn(password, summary)
        self.assertNotIn(harness_key, summary)
        self.assertIn("[redacted]", summary)
        secret = "zq-planted-secret-token"
        lead = REJECTION_SUMMARY_LIMIT - len('{"note":"') - 12
        straddling = rejection_summary(
            {"note": ("a" * lead) + secret + "tail"},
            [secret],
        )
        self.assertNotIn(secret, straddling)
        self.assertNotIn(secret[:10], straddling)

    def _rows(self, count, incumbent, candidate, start=0):
        return [
            {"id": f"item-{start + index}", "incumbent": incumbent, "candidate": candidate}
            for index in range(count)
        ]

    def policy(self):
        return {
            "objective": {
                "metric": "accuracy",
                "direction": "maximize",
                "minimum_improvement": 0.05,
                "range": [0, 1],
                "alpha": 0.05,
            },
            "guardrails": [{"metric": "accuracy", "comparator": "gte", "value": 0}],
            "minimum_validation_units": 1,
            "minimum_audit_units": 1,
        }


if __name__ == "__main__":
    unittest.main()
