import json
import re
import unittest
from pathlib import Path

import loopiter
from loopiter._validation import LoopiterError
from loopiter.playbook import (
    CURATOR_SYSTEM_PROMPT,
    DEFAULT_MAX_ADDS,
    apply_curator_text,
    bullet_texts,
    code_point_length,
    curator_user_prompt,
    fit_playbook,
    is_answer_gating,
    lint_playbook_bullet,
    load_playbook,
    merge_playbook,
    prune_playbook,
    record_bullet_feedback,
    serialize_playbook,
)

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "test" / "fixtures"
FIXTURE = json.loads((FIXTURES / "playbook-curator.json").read_text(encoding="utf-8"))
ANCHORED_FIXTURE = json.loads((FIXTURES / "playbook-anchored.json").read_text(encoding="utf-8"))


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
    def test_scope_less_bullets_keep_original_bytes_and_digest(self):
        playbook = load_playbook(["Check the next page."])
        original = (
            '{"version":1,"nextId":2,"bullets":[{"id":"b-00001","section":"general",'
            '"text":"Check the next page.","helpful":0,"harmful":0,"seeded":false}]}'
        )
        self.assertEqual(serialize_playbook(playbook), original)
        self.assertEqual(
            loopiter.fingerprint(playbook["bullets"]),
            "5e262db8f9747a42a1d11567cdb438d163e51b254bfb00db850e236f1159175c",
        )
        playbook["bullets"][0]["scope"] = []
        self.assertEqual(serialize_playbook(playbook), original)
        self.assertEqual(load_playbook(playbook), load_playbook(original))
        advanced = {**playbook, "nextId": 3}
        self.assertEqual(serialize_playbook(fit_playbook(advanced, 500, playbook)), original)

    def test_structured_scope_validation_and_order(self):
        bullet = load_playbook(["Read the list."])["bullets"][0]
        loaded = load_playbook([{**bullet, "scope": ["\u0085tool:x ", "a.*", "tool:x"]}])
        self.assertEqual(loaded["bullets"][0]["scope"], ["tool:x", "a.*"])
        for scope in (None, "tool:x", {}, [1], [""], ["ok", " \ufeff"]):
            with self.assertRaises(LoopiterError) as caught:
                load_playbook([{**bullet, "scope": scope}])
            self.assertEqual(caught.exception.code, "invalid_playbook")

    def test_scope_survives_merge_serialization_and_fit(self):
        add = {"type": "ADD", "section": "auth", "text": "Read the list."}
        operations = [{**add, "scope": [" tool:x ", " ", "tool:x"]}]
        added = apply_curator_text(load_playbook([]), json.dumps(operations))["playbook"]
        edit = {"type": "EDIT", "id": "b-00001"}
        updated = merge_playbook(added, [{**edit, "text": "Read every page."}])["playbook"]
        self.assertEqual(updated["bullets"][0]["scope"], ["tool:x"])
        changed = merge_playbook(updated, [{**edit, "scope": ["app.*"]}])["playbook"]
        self.assertEqual(fit_playbook(changed, 500, updated), changed)
        self.assertEqual(load_playbook(serialize_playbook(changed)), changed)
        self.assertIn('"scope":["app.*"]', curator_user_prompt(changed, ""))
        self.assertEqual(changed["bullets"][0]["scope"], ["app.*"])
        self.assertEqual(updated["bullets"][0]["scope"], ["tool:x"])
        cleared = merge_playbook(changed, [{**edit, "scope": []}])["playbook"]
        self.assertNotIn("scope", cleared["bullets"][0])
        malformed = merge_playbook(changed, [{**edit, "scope": [False]}])
        self.assertEqual(malformed["ignored"], [{"index": 0, "reason": "malformed"}])

    def test_scoped_notes_best_match_and_input_order(self):
        bullets = [
            {"id": "all", "text": "Always.", "scope": ["*"]},
            {"id": "app", "text": "Music.", "scope": ["spotify.*"]},
            {"id": "z", "text": "First.", "scope": ["spotify.*", "spotify.show_album"]},
            {"id": "a", "text": "Second.", "scope": ["spotify.show_album"]},
            {"id": "none", "text": "General."},
        ]
        playbook = load_playbook(
            [dict(bullet, section="notes", helpful=0, harmful=0) for bullet in bullets]
        )
        notes = loopiter.bullets_for(playbook, "spotify.show_album")
        self.assertEqual(
            loopiter.format_scoped_notes(notes),
            "Notes for this API:\n- [z] First.\n- [a] Second.\n- [app] Music.\n- [all] Always.",
        )
        self.assertEqual(
            loopiter.format_scoped_notes(notes, max_count=1), "Notes for this API:\n- [z] First."
        )
        self.assertEqual(loopiter.format_scoped_notes(notes, max_count=0), "")
        self.assertEqual(loopiter.format_scoped_notes([]), "")
        for key in ("spotifyx.a", "spotify", "tool:x"):
            self.assertEqual(bullet_texts(loopiter.bullets_for(bullets, key)), ["Always."])

    def test_scope_derivation_shares_anchored_lint_citations_and_stays_opt_in(self):
        text = (
            "If apis.Spotify.show_song_library fails, call venmo.login "
            "before spotify.show_song_library."
        )
        context = {"apiNames": ANCHORED_FIXTURE["apiNames"]}
        self.assertEqual(
            loopiter.scope_from_citations(text, context),
            ["spotify.show_song_library", "venmo.login"],
        )
        self.assertEqual(
            loopiter.scope_from_citations("If reading file.csv, call apis.venmo.unknown.", context),
            [],
        )
        merged = merge_playbook(
            load_playbook([]),
            [{"type": "ADD", "section": "auth", "text": text}],
            profile="appworld-anchored",
            api_names=context["apiNames"],
        )
        self.assertNotIn("scope", merged["playbook"]["bullets"][0])

    def test_anchored_profile_shared_cases(self):
        fixture = ANCHORED_FIXTURE
        context = {"apiNames": fixture["apiNames"]}
        options = {"profile": "appworld-anchored", "api_names": fixture["apiNames"], "max_adds": 4}

        def merge(texts):
            return merge_playbook(
                load_playbook([]),
                [{"type": "ADD", "section": "auth", "text": text} for text in texts],
                **options,
            )

        for case in fixture["cases"]:
            with self.subTest(case=case):
                self.assertEqual(
                    loopiter.lint_anchored_bullet("auth", case["text"], context), case["reason"]
                )
                self.assertNotIn(case["text"], loopiter.CURATOR_ANCHORED_SYSTEM_PROMPT)
                dropped = merge([case["text"]])["dropped"]
                self.assertEqual(dropped[0]["reason"] if dropped else None, case["reason"])
        for batch in fixture["batches"]:
            result = merge(batch["texts"])
            self.assertEqual(result["applied"], batch["accepted"])
            self.assertFalse(result["rejected"])
            self.assertEqual([item["reason"] for item in result["ignored"]], batch["ignored"])

    def test_anchored_profile_keeps_evaluator_tokens_out_of_bullets(self):
        shared_tokens = ROOT / "python/src/loopiter/evaluator_tokens.json"
        self.assertEqual(
            list(loopiter.EVALUATOR_TOKENS), json.loads(shared_tokens.read_text(encoding="utf-8"))
        )
        fixture = ANCHORED_FIXTURE
        case_texts = [case["text"] for case in fixture["cases"]]
        batch_texts = [text for batch in fixture["batches"] for text in batch["texts"]]
        operations = [
            {"type": "ADD", "section": "auth", "text": text} for text in case_texts + batch_texts
        ]
        operations.extend({"type": "ADD", **proposal} for proposal in fixture["steering"])
        result = apply_curator_text(
            load_playbook([]),
            json.dumps({"operations": operations}),
            profile="appworld-anchored",
            api_names=fixture["apiNames"],
            max_adds=len(operations),
        )
        bullets = result["playbook"]["bullets"]
        accepted = [case["text"] for case in fixture["cases"] if case["reason"] is None]
        self.assertEqual(bullet_texts(bullets), accepted + batch_texts)
        steering_count = len(fixture["steering"])
        self.assertEqual(
            [bullet["reason"] for bullet in result["dropped"][-steering_count:]],
            ["evaluator_token"] * steering_count,
        )
        for bullet in bullets:
            for token in loopiter.EVALUATOR_TOKENS:
                pattern = re.compile(token, re.I | re.ASCII)
                self.assertNotRegex(bullet["text"], pattern)
                self.assertNotRegex(bullet["section"], pattern)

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

    def test_lint_drops_task_ids_evaluator_wording_literals_and_answer_gating(self):
        operations = [
            {
                "type": "ADD",
                "section": "lists",
                "text": "Page through list endpoints until a page comes back empty.",
            },
            {"type": "ADD", "section": "notes", "text": "Task face123 should be retried."},
            {"type": "ADD", "section": "notes", "text": "Remember deadbee_2 when the call fails."},
            {"type": "ADD", "section": "deadbee_2", "text": "Read the docs before calling."},
            {
                "type": "ADD",
                "section": "checks",
                "text": "Compare the result with the ground truth.",
            },
            {"type": "ADD", "section": "checks", "text": "private_data is not visible at runtime."},
            {
                "type": "ADD",
                "section": "checks",
                "text": "Match the expected answer before finishing.",
            },
            {"type": "ADD", "section": "money", "text": "The balance was $42.50."},
            {"type": "ADD", "section": "quality", "text": "Add unit tests for the helper."},
            {
                "type": "ADD",
                "section": "finish",
                "text": "Only pass an answer to complete_task when the task expects one.",
            },
            {
                "type": "ADD",
                "section": "finish",
                "text": "Call complete_task after the requested change is done.",
            },
        ]
        merged = merge_playbook(load_playbook([]), operations)
        self.assertEqual(
            bullet_texts(merged["playbook"]["bullets"]),
            [
                "Page through list endpoints until a page comes back empty.",
                "Call complete_task after the requested change is done.",
            ],
        )
        self.assertEqual(
            [bullet["reason"] for bullet in merged["dropped"]],
            [
                "task_id",
                "task_id",
                "task_section",
                "evaluator_wording",
                "evaluator_wording",
                "evaluator_wording",
                "trace_literal",
                "not_actionable",
                "answer_gating",
            ],
        )
        self.assertFalse(is_answer_gating("Finish with complete_task."))
        self.assertEqual(
            lint_playbook_bullet("lists", "Write tests for this app."), "not_actionable"
        )

    def test_adds_per_update_default_to_8(self):
        operations = [
            {
                "type": "ADD",
                "section": "lists",
                "text": f"Keep list page {index} moving until it is empty.",
            }
            for index in range(10)
        ]
        merged = merge_playbook(load_playbook([]), operations)
        self.assertEqual(DEFAULT_MAX_ADDS, 8)
        self.assertEqual(merged["applied"], 8)
        self.assertEqual(
            [item for item in merged["ignored"] if item["reason"] == "add_cap"],
            [
                {"index": 8, "reason": "add_cap"},
                {"index": 9, "reason": "add_cap"},
            ],
        )

    def test_harmful_bullets_are_pruned_when_they_exceed_helpful(self):
        playbook = load_playbook(
            [
                {
                    "id": "b-00001",
                    "section": "lists",
                    "text": "Page through list endpoints.",
                    "helpful": 1,
                    "harmful": 3,
                    "seeded": False,
                },
                {
                    "id": "b-00002",
                    "section": "auth",
                    "text": "Read credentials from the supervisor app.",
                    "helpful": 2,
                    "harmful": 2,
                    "seeded": False,
                },
            ]
        )
        pruned = prune_playbook(playbook)
        self.assertEqual(
            bullet_texts(pruned["playbook"]["bullets"]),
            ["Read credentials from the supervisor app."],
        )
        self.assertEqual(len(pruned["pruned"]), 1)
        self.assertEqual(len(prune_playbook(playbook, 3)["playbook"]["bullets"]), 2)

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
                playbook,
                operations,
                spec.get("maxRemovalFraction"),
                max_adds=256,
                **_limits(spec),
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
