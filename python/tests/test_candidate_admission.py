import unittest

from loopiter import admit_candidates

CANDIDATES = [{"id": "note"}]
CASES = {"targets": [{"id": "t"}], "controls": [{"id": "c"}]}
BASELINE = {"t": [False, False], "c": [True, True]}


class CandidateAdmissionTest(unittest.IsolatedAsyncioTestCase):
    async def test_order_shared_references_and_applicability(self):
        calls = []

        async def replay(candidate, item, index):
            name = candidate["id"] if candidate else "-"
            calls.append(f"{name}:{item['id']}:{index}")
            return {"passed": name == "z" or item["id"] == "c"}

        evidence = await admit_candidates(
            candidates=[{"id": "z"}, {"id": "a"}, {"id": "b"}],
            cases={**CASES, "targets": [*CASES["targets"], {"id": "skip"}]},
            applies_to=lambda candidate, item: (
                item["id"] != "skip" and not (candidate["id"] == "b" and item["id"] == "c")
            ),
            replay=replay,
        )
        self.assertEqual(
            calls,
            [
                "-:t:0",
                "-:t:1",
                "z:t:0",
                "z:t:1",
                "-:c:0",
                "-:c:1",
                "z:c:0",
                "z:c:1",
                "a:t:0",
                "a:t:1",
                "a:c:0",
                "a:c:1",
                "b:t:0",
                "b:t:1",
            ],
        )
        self.assertEqual(
            [(row["candidate_id"], row["reason"], row["admitted"]) for row in evidence],
            [
                ("z", "admitted", True),
                ("a", "rejected_no_fix", False),
                ("b", "insufficient_controls", False),
            ],
        )
        self.assertIsNone(evidence[2]["reference_control_pass_rate"])

    async def test_fix_equal_to_noise_and_supplied_outcomes(self):
        calls = []

        def replay(candidate, item, index):
            self.assertIsNotNone(candidate)
            calls.append(f"{item['id']}:{index}")
            return True

        results = await admit_candidates(
            CANDIDATES, CASES, replay, baseline_outcomes={**BASELINE, "t": [False, True]}
        )
        self.assertEqual(calls, ["t:0", "t:1", "c:0", "c:1"])
        self.assertEqual(
            results,
            [
                {
                    "candidate_id": "note",
                    "target_fixes": 1,
                    "target_losses": 0,
                    "target_attempts": 2,
                    "control_breaks": 0,
                    "control_attempts": 2,
                    "net_fixes": 1,
                    "reference_target_pass_rate": 0.5,
                    "reference_control_pass_rate": 1,
                    "reference_flip_rate": 0.5,
                    "admitted": False,
                    "reason": "noise_dominated",
                }
            ],
        )

    async def test_control_noise_and_regression_precedence(self):
        def replay(candidate, item, i):
            if candidate["id"] == "none":
                return False
            return item["id"] != "c" or (candidate["id"] == "one" and i == 1)

        results = await admit_candidates(
            candidates=[{"id": "one"}, {"id": "two"}, {"id": "none"}],
            cases={
                "targets": [{"id": "t"}, {"id": "t2"}],
                "controls": [{"id": "c"}, {"id": "c2"}],
            },
            baseline_outcomes={**BASELINE, "t2": [False, False], "c2": [True, False]},
            replay=replay,
        )
        self.assertEqual(
            [(r["control_breaks"], r["reference_flip_rate"], r["reason"]) for r in results],
            [
                (1, 0.25, "admitted"),
                (2, 0.25, "rejected_regression"),
                (3, 0.25, "rejected_regression"),
            ],
        )

    async def test_all_reference_pairs_and_lost_target_passes(self):
        results = await admit_candidates(
            CANDIDATES,
            CASES,
            lambda candidate, item, i: item["id"] == "c" or (candidate is not None and i != 1),
            policy={"repeats": 3},
            baseline_outcomes={"t": [False, True, False]},
        )
        row = results[0]
        self.assertEqual(row["reference_flip_rate"], 1 / 3)
        self.assertEqual(row["target_losses"], 1)
        self.assertEqual(row["net_fixes"], 1)
        self.assertEqual(row["reason"], "noise_dominated")

    async def test_distinct_controls_and_policy_limits(self):
        async def reason(cases=CASES, **policy):
            results = await admit_candidates(
                CANDIDATES,
                cases,
                lambda _, item, i: item["id"] == "t" or i == 1,
                policy=policy,
                baseline_outcomes=BASELINE,
            )
            return results[0]["reason"]

        self.assertEqual(await reason({**CASES, "controls": []}), "insufficient_controls")
        self.assertEqual(await reason(min_controls=2), "insufficient_controls")
        self.assertEqual(await reason(max_breaks=1), "admitted")
        self.assertEqual(await reason(max_breaks=1, min_fixes=3), "rejected_no_fix")

    async def test_invalid_repeats_ambiguous_cases_and_malformed_outcomes(self):
        def unexpected(*args):
            self.fail("unexpected replay")

        for repeats in (0, 1, 2.5, True):
            with self.assertRaisesRegex(ValueError, "repeats.*at least 2"):
                await admit_candidates(CANDIDATES, CASES, unexpected, policy={"repeats": repeats})
        with self.assertRaisesRegex(ValueError, "2 booleans"):
            await admit_candidates(CANDIDATES, CASES, unexpected, baseline_outcomes={"t": [True]})
        with self.assertRaisesRegex(ValueError, "unique"):
            await admit_candidates(CANDIDATES, {**CASES, "controls": CASES["targets"]}, unexpected)
        with self.assertRaisesRegex(ValueError, "boolean"):
            await admit_candidates(CANDIDATES, CASES, lambda *_: 1)
