import json
import unittest
from pathlib import Path

import loopiter
from loopiter._validation import LoopiterError
from loopiter.playbook import (
    CURATOR_SYSTEM_PROMPT,
    apply_curator_text,
    bullet_texts,
    code_point_length,
    curator_user_prompt,
    fit_playbook,
    load_playbook,
    merge_playbook,
    record_bullet_feedback,
    serialize_playbook,
)

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[2] / "test" / "fixtures" / "playbook-curator.json").read_text(
        encoding="utf-8"
    )
)


def _load(spec):
    if "loadOptions" in spec:
        return load_playbook(spec["input"], spec["loadOptions"])
    return load_playbook(spec["input"])


def _limits(spec):
    kwargs = {}
    if "maxOperations" in spec:
        kwargs["max_operations"] = spec["maxOperations"]
    if "maxTextLength" in spec:
        kwargs["max_text_length"] = spec["maxTextLength"]
    return kwargs


class PlaybookCuratorTest(unittest.TestCase):
    def test_fit_playbook_refuses_a_length_outside_the_safe_integer_range(self):
        playbook = load_playbook(["a"])
        for limit in (2**53, -1, 1.5, float("nan"), float("inf"), True):
            with self.assertRaises(LoopiterError) as caught:
                fit_playbook(playbook, limit)
            self.assertEqual(caught.exception.code, "invalid_input")
        self.assertEqual(len(fit_playbook(playbook, 2**53 - 1)["bullets"]), 1)

    def test_load_playbook_reports_non_finite_json_as_invalid_playbook(self):
        for text in (
            '{"version":1,"nextId":NaN,"bullets":[]}',
            '{"version":1,"nextId":Infinity,"bullets":[]}',
            '{"version":1,"nextId":-Infinity,"bullets":[]}',
        ):
            with self.assertRaises(LoopiterError) as caught:
                load_playbook(text)
            self.assertEqual(caught.exception.code, "invalid_playbook")
            self.assertNotIsInstance(caught.exception, ValueError)

    def test_merge_limits_stay_inside_the_safe_integer_range(self):
        playbook = load_playbook({"version": 1, "nextId": 1, "bullets": []})
        too_big = 2**53
        for kwargs in (
            {"max_operations": too_big},
            {"max_text_length": too_big},
            {"max_operations": -1},
            {"max_operations": 1.5},
        ):
            with self.assertRaises(LoopiterError) as caught:
                merge_playbook(playbook, [], **kwargs)
            self.assertEqual(caught.exception.code, "invalid_input")
        merged = merge_playbook(playbook, [], max_operations=2**53 - 1, max_text_length=2**53 - 1)
        self.assertEqual(merged["applied"], 0)

    def test_prompt_matches_the_shared_fixture(self):
        prompt = FIXTURE["prompt"]
        self.assertEqual(CURATOR_SYSTEM_PROMPT, prompt["system"])
        self.assertEqual(curator_user_prompt(prompt["playbook"], prompt["lessons"]), prompt["user"])
        self.assertEqual(loopiter.PLAYBOOK_VERSION, 1)
        self.assertEqual(loopiter.SECTION_MAX_CODE_POINTS, 80)
        self.assertIn("PLAYBOOK_VERSION", loopiter.__all__)
        self.assertIn("SECTION_MAX_CODE_POINTS", loopiter.__all__)

    def test_cases(self):
        for spec in FIXTURE["cases"]:
            with self.subTest(spec["name"]):
                self.run_case(spec)

    def run_case(self, spec):
        if "error" in spec:
            with self.assertRaises(LoopiterError) as caught:
                playbook = _load(spec)
                if "maxRemovalFraction" in spec or "operations" in spec:
                    merge_playbook(
                        playbook,
                        spec.get("operations", []),
                        spec.get("maxRemovalFraction"),
                    )
            self.assertEqual(caught.exception.code, spec["error"])
            return
        playbook = _load(spec)
        before = serialize_playbook(playbook)
        if spec.get("kind") == "fit":
            keep = spec.get("keep", 0)
            prefix = {
                "version": 1,
                "nextId": playbook["nextId"],
                "bullets": playbook["bullets"][:keep],
            }
            width = code_point_length(serialize_playbook(prefix))
            fitted = fit_playbook(playbook, width)
            self.assertEqual(bullet_texts(fitted["bullets"]), bullet_texts(prefix["bullets"]))
            self.assertEqual(fitted["nextId"], playbook["nextId"])
            shorter = fit_playbook(playbook, width - 1)
            self.assertEqual(len(shorter["bullets"]), max(0, keep - 1))
            emptied = fit_playbook(playbook, 0)
            self.assertEqual(emptied["bullets"], [])
            self.assertEqual(emptied["nextId"], playbook["nextId"])
            self.assertEqual(serialize_playbook(playbook), before)
            return
        if spec.get("kind") == "fit-noop":
            merged = merge_playbook(
                playbook,
                spec.get("operations", []),
                spec.get("maxRemovalFraction"),
                **_limits(spec),
            )
            fitted = fit_playbook(merged["playbook"], code_point_length(before), playbook)
            self.assertGreater(merged["applied"], 0)
            self.assertEqual(serialize_playbook(fitted), before)
            self.assertEqual(serialize_playbook(playbook), before)
            return
        if spec.get("kind") == "fit-keep":
            merged = merge_playbook(
                playbook,
                spec.get("operations", []),
                spec.get("maxRemovalFraction"),
                **_limits(spec),
            )
            kept = {
                "version": 1,
                "nextId": merged["playbook"]["nextId"],
                "bullets": merged["playbook"]["bullets"][:-1],
            }
            fitted = fit_playbook(
                merged["playbook"], code_point_length(serialize_playbook(kept)), playbook
            )
            self.assertEqual(bullet_texts(fitted["bullets"]), bullet_texts(kept["bullets"]))
            self.assertEqual(fitted["nextId"], merged["playbook"]["nextId"])
            self.assertNotEqual(serialize_playbook(fitted), serialize_playbook(playbook))
            self.assertEqual(serialize_playbook(playbook), before)
            return
        if spec.get("kind") == "repeat-add":
            count = spec.get("repeatAdd", 0)
            operations = [
                {"type": "ADD", "section": "lessons", "text": f"Lesson {index}"}
                for index in range(count)
            ]
            merged = merge_playbook(
                playbook, operations, spec.get("maxRemovalFraction"), **_limits(spec)
            )
            self.assertEqual(merged["applied"], 128)
            self.assertEqual(len(merged["playbook"]["bullets"]), 128)
            self.assertEqual(merged["ignored"], [{"index": 128, "reason": "too_many"}])
            self.assertEqual(serialize_playbook(playbook), before)
            return
        if spec.get("kind") == "deep-nest":
            nest = spec.get("nest", 0)
            response = '{"operations":' + ("[" * nest) + ("]" * nest) + "}"
            merged = apply_curator_text(
                playbook, response, spec.get("maxRemovalFraction"), **_limits(spec)
            )
            self.assertEqual(merged["applied"], 0)
            self.assertEqual(merged["ignored"], [{"index": -1, "reason": "malformed_response"}])
            self.assertEqual(serialize_playbook(merged["playbook"]), before)
            self.assertEqual(serialize_playbook(playbook), before)
            return
        expect = spec["expect"]
        if spec.get("kind") == "feedback":
            recorded = record_bullet_feedback(playbook, spec.get("feedback", []))
            self.assertEqual(recorded["ignored"], expect["ignored"])
            self.assertEqual(recorded["playbook"]["nextId"], expect["nextId"])
            self.assertEqual(recorded["playbook"]["bullets"], expect["bullets"])
            self.assertEqual(serialize_playbook(playbook), before)
            return
        if "response" in spec:
            merged = apply_curator_text(
                playbook, spec["response"], spec.get("maxRemovalFraction"), **_limits(spec)
            )
        else:
            merged = merge_playbook(
                playbook,
                spec.get("operations", []),
                spec.get("maxRemovalFraction"),
                **_limits(spec),
            )
        self.assertEqual(merged["rejected"], expect["rejected"])
        self.assertEqual(merged["rejectReason"], expect["rejectReason"])
        self.assertEqual(merged["applied"], expect["applied"])
        self.assertEqual(merged["removed"], expect["removed"])
        self.assertEqual(merged["ignored"], expect["ignored"])
        self.assertEqual(merged["playbook"]["nextId"], expect["nextId"])
        self.assertEqual(merged["playbook"]["bullets"], expect["bullets"])
        if "canonical" in expect:
            self.assertEqual(serialize_playbook(merged["playbook"]), expect["canonical"])
        if spec.get("unchanged"):
            self.assertEqual(serialize_playbook(merged["playbook"]), before)
        if spec.get("changed"):
            self.assertNotEqual(serialize_playbook(merged["playbook"]), before)
        self.assertEqual(serialize_playbook(playbook), before)


if __name__ == "__main__":
    unittest.main()
