import base64
import json
import os
import unittest
from pathlib import Path
from urllib.parse import quote

from loopiter.acceptance_gate import rejection_proposal_key
from loopiter.improvement_rounds import improve_playbook
from loopiter.playbook import empty_playbook, load_playbook, merge_playbook

SECRET = "playbook-secret-value"
PARITY = json.loads(
    (
        Path(__file__).resolve().parents[2] / "test" / "fixtures" / "improvement-rounds-parity.json"
    ).read_text(encoding="utf-8")
)
GATE = {
    "decisive_floor": "headroom",
    "solved_score": 1,
    "minimum_effect": 0,
    "minimum_decisive": 5,
    "max_regressions": 2,
    "confidence": 0.9,
    "samples": 200,
    "seed": 17,
}


def _items(score):
    return [{"id": f"i{index}", "score": score} for index in range(8)]


def _add(text):
    return json.dumps({"operations": [{"type": "ADD", "section": "general", "text": text}]})


def _playbook_with(texts, base=None):
    current = empty_playbook() if base is None else base
    for text in texts:
        current = merge_playbook(current, [{"type": "ADD", "section": "general", "text": text}])[
            "playbook"
        ]
    return current


class ImprovementRoundsTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, on_round, **options):
        options.setdefault("gate", GATE)
        options.setdefault("round_tokens", 1)
        return await improve_playbook(options.pop("playbook"), on_round, **options)

    async def test_default_rounds_is_one_proposal(self):
        calls = {"n": 0}

        async def on_round(_input):
            calls["n"] += 1
            return {
                "curator_text": _add("Keep answers short."),
                "traces": "noted",
                "scores": _items(1),
                "incumbent_scores": _items(0),
            }

        summary = await self._run(on_round, playbook=empty_playbook(), round_tokens=1)
        # round_tokens was set by _run default. Pass rounds omitted by not setting it.
        self.assertEqual(calls["n"], 1)
        self.assertEqual(summary["stop_reason"], "rounds_complete")
        self.assertEqual(summary["accepted_rounds"], [1])
        self.assertEqual(len(summary["playbook"]["bullets"]), 1)
        self.assertEqual(summary["playbook"]["bullets"][0]["helpful"], 0)
        self.assertEqual(summary["playbook"]["bullets"][0]["harmful"], 0)
        self.assertEqual(summary["tokens"], 1)
        self.assertEqual(summary["rounds"][0]["verdict"], "accepted")

    async def test_an_accepted_round_is_the_base_for_the_next_round(self):
        seen = []

        async def on_round(payload):
            seen.append([bullet["text"] for bullet in payload["playbook"]["bullets"]])
            first = payload["round"] == 1
            return {
                "curator_text": _add("Keep answers short." if first else "Cite the source."),
                "traces": "noted",
                "scores": _items(0.5 if first else 1),
                "incumbent_scores": _items(0),
            }

        summary = await self._run(on_round, playbook=empty_playbook(), rounds=2, round_tokens=2)
        self.assertEqual(seen, [[], ["Keep answers short."]])
        self.assertEqual(summary["accepted_rounds"], [1, 2])
        self.assertEqual(len(summary["playbook"]["bullets"]), 2)
        self.assertEqual(summary["net_effect"], 1)
        self.assertEqual(summary["tokens"], 4)

    async def test_a_rejected_round_does_not_carry_forward(self):
        seen = []

        async def on_round(payload):
            seen.append([bullet["text"] for bullet in payload["playbook"]["bullets"]])
            step = payload["round"]
            text = "Drop the source." if step == 2 else "Keep answers short."
            return {
                "curator_text": _add(text),
                "traces": "noted",
                "scores": _items(0.5 if step == 1 else 0.25),
                "incumbent_scores": _items(0),
            }

        summary = await self._run(on_round, playbook=empty_playbook(), rounds=3)
        self.assertEqual(seen[1], ["Keep answers short."])
        self.assertEqual(seen[2], ["Keep answers short."])
        self.assertEqual(len(summary["playbook"]["bullets"]), 1)
        self.assertEqual(summary["playbook"]["bullets"][0]["text"], "Keep answers short.")
        self.assertEqual(summary["accepted_rounds"], [1])

    async def test_the_gate_pairs_a_proposal_with_the_current_best(self):
        async def on_round(payload):
            first = payload["round"] == 1
            return {
                "curator_text": _add("Keep answers short." if first else "Cite the source."),
                "traces": "noted",
                "scores": _items(0.5 if first else 0.25),
                "incumbent_scores": _items(0),
            }

        summary = await self._run(on_round, playbook=empty_playbook(), rounds=2, round_tokens=2)
        second = summary["rounds"][1]
        self.assertEqual(second["verdict"], "rejected")
        self.assertEqual(second["reason"], "below_minimum_effect")
        self.assertEqual(second["scores"][0]["incumbent"], 0.5)
        self.assertEqual(second["scores"][0]["candidate"], 0.25)
        self.assertEqual(second["effect"], -0.25)
        self.assertEqual(summary["net_effect"], 0.5)
        self.assertEqual(
            summary["best"], rejection_proposal_key(_playbook_with(["Keep answers short."]))
        )
        self.assertEqual(summary["baseline"], rejection_proposal_key(empty_playbook()))
        self.assertEqual(summary["rounds"][0]["proposal"], summary["best"])
        self.assertEqual(
            second["proposal"],
            rejection_proposal_key(_playbook_with(["Keep answers short.", "Cite the source."])),
        )
        self.assertTrue(summary["changed"])
        self.assertEqual(summary["tokens"], 4)
        self.assertEqual(summary["stop_reason"], "rounds_complete")
        self.assertEqual(summary["stop_reason"], PARITY["stopReason"])
        self.assertEqual(summary["accepted_rounds"], PARITY["acceptedRounds"])
        self.assertEqual([record["verdict"] for record in summary["rounds"]], PARITY["verdicts"])
        self.assertEqual([record["reason"] for record in summary["rounds"]], PARITY["reasons"])
        self.assertEqual(summary["tokens"], PARITY["tokens"])
        self.assertEqual(summary["net_effect"], PARITY["netEffect"])
        self.assertEqual(summary["changed"], PARITY["changed"])
        self.assertEqual(summary["baseline"], PARITY["baseline"])
        self.assertEqual(summary["best"], PARITY["best"])
        self.assertEqual([record["proposal"] for record in summary["rounds"]], PARITY["proposals"])
        self.assertEqual(second["scores"][0]["incumbent"], PARITY["second"]["incumbent"])
        self.assertEqual(second["scores"][0]["candidate"], PARITY["second"]["candidate"])
        self.assertEqual(second["effect"], PARITY["second"]["effect"])

    async def test_the_token_budget_is_checked_before_a_round(self):
        calls = {"n": 0}

        async def on_round(_payload):
            calls["n"] += 1
            return {
                "curator_text": _add(f"Lesson {calls['n']}"),
                "traces": "noted",
                "scores": _items(0.5 if calls["n"] == 1 else 1),
                "incumbent_scores": _items(0),
            }

        summary = await self._run(
            on_round,
            playbook=empty_playbook(),
            rounds=5,
            token_budget=25,
            round_tokens=10,
        )
        self.assertEqual(calls["n"], 2)
        self.assertEqual(summary["tokens"], 20)
        self.assertEqual(summary["stop_reason"], "token_budget")
        self.assertLessEqual(summary["tokens"], 25)

        blocked = {"n": 0}

        async def blocked_round(_payload):
            blocked["n"] += 1
            return {
                "curator_text": _add("Lesson"),
                "traces": "noted",
                "scores": _items(1),
                "incumbent_scores": _items(0),
            }

        none = await self._run(
            blocked_round,
            playbook=empty_playbook(),
            rounds=3,
            token_budget=0,
            round_tokens=1,
        )
        self.assertEqual(blocked["n"], 0)
        self.assertEqual(none["stop_reason"], "token_budget")
        self.assertEqual(none["tokens"], 0)
        self.assertEqual(none["rounds"], [])

    async def test_reported_tokens_above_the_reservation_count_toward_the_budget(self):
        calls = {"n": 0}

        async def on_round(_payload):
            calls["n"] += 1
            return {
                "curator_text": _add(f"Lesson {calls['n']}"),
                "traces": "noted",
                "scores": _items(0.2),
                "incumbent_scores": _items(0.5),
                "tokens": 25,
            }

        summary = await self._run(
            on_round,
            playbook=empty_playbook(),
            rounds=4,
            token_budget=25,
            round_tokens=10,
        )
        self.assertEqual(calls["n"], 1)
        self.assertEqual(len(summary["rounds"]), 1)
        self.assertEqual(summary["tokens"], 25)
        self.assertEqual(summary["stop_reason"], "token_budget")

    async def test_omitted_secrets_redact_task_credentials_before_the_next_round(self):
        previous = os.environ.get("AZURE_OPENAI_API_KEY")
        harness = "harn ess/key"
        password = "plain-task-password"
        learned = "later-round-secret"
        encoded = quote(harness, safe="!~*'()")
        encoded64 = base64.b64encode(harness.encode("utf-8")).decode("ascii")
        os.environ["AZURE_OPENAI_API_KEY"] = harness
        seen = []
        empty = json.dumps({"operations": []})

        async def on_round(payload):
            seen.append(payload["traces"])
            if payload["round"] == 1:
                return {
                    "curator_text": empty,
                    "traces": f"note {password} {encoded} {encoded64}",
                    "tokens": 1,
                }
            if payload["round"] == 2:
                return {
                    "curator_text": empty,
                    "traces": f"note {learned}",
                    "tokens": 1,
                    "credentials": [learned],
                }
            return {"curator_text": empty, "traces": f"echo {learned}", "tokens": 1}

        try:
            summary = await improve_playbook(
                empty_playbook(),
                on_round,
                rounds=3,
                task_credentials=lambda: [password],
            )
        finally:
            if previous is None:
                os.environ.pop("AZURE_OPENAI_API_KEY", None)
            else:
                os.environ["AZURE_OPENAI_API_KEY"] = previous
        hidden = [password, harness, encoded, encoded64]
        for value in hidden:
            self.assertNotIn(value, seen[1])
            self.assertNotIn(value, summary["rounds"][0]["traces"])
            self.assertNotIn(value, json.dumps(summary["rounds"][0]))
        self.assertNotIn(learned, seen[2])
        self.assertNotIn(learned, summary["rounds"][1]["traces"])
        self.assertNotIn(learned, summary["rounds"][2]["traces"])
        self.assertNotIn(learned, json.dumps(summary))

    async def test_a_long_trace_reaches_the_next_round_without_quotes(self):
        head = "H" * 200
        tail = "T" * 200
        seen = {"text": ""}

        async def on_round(payload):
            if payload["round"] == 2:
                seen["text"] = payload["traces"]
            first = payload["round"] == 1
            return {
                "curator_text": _add("Keep answers short." if first else "Cite the source."),
                "traces": f"{head} {SECRET} {tail}" if first else "noted",
                "scores": _items(0.5 if first else 1),
                "incumbent_scores": _items(0),
            }

        summary = await self._run(on_round, playbook=empty_playbook(), rounds=2, secrets=[SECRET])
        self.assertGreater(len(seen["text"]), 240)
        self.assertFalse(seen["text"].startswith('"'))
        self.assertNotIn(SECRET, seen["text"])
        self.assertIn(head, seen["text"])
        self.assertIn(tail, seen["text"])
        self.assertIn("[redacted]", seen["text"])
        self.assertEqual(summary["rounds"][0]["traces"], seen["text"])

    async def test_a_no_op_does_not_reset_consecutive_rejections(self):
        calls = {"n": 0}

        async def on_round(_payload):
            calls["n"] += 1
            if calls["n"] == 2:
                return {"curator_text": json.dumps({"operations": []}), "traces": "noted"}
            return {
                "curator_text": _add(f"Lesson {calls['n']}"),
                "traces": "noted",
                "scores": _items(0.2),
                "incumbent_scores": _items(0.5),
            }

        summary = await self._run(
            on_round,
            playbook=empty_playbook(),
            rounds=5,
            max_consecutive_rejections=2,
        )
        self.assertEqual(calls["n"], 3)
        self.assertEqual(summary["stop_reason"], "consecutive_rejections")
        self.assertEqual(
            [record["verdict"] for record in summary["rounds"]],
            ["rejected", "no_op", "rejected"],
        )

    async def test_consecutive_rejections_stop_the_session(self):
        calls = {"n": 0}

        async def on_round(_payload):
            calls["n"] += 1
            return {
                "curator_text": _add(f"Lesson {calls['n']}"),
                "traces": "noted",
                "scores": _items(0.2),
                "incumbent_scores": _items(0.5),
            }

        summary = await self._run(
            on_round,
            playbook=empty_playbook(),
            rounds=5,
            max_consecutive_rejections=2,
        )
        self.assertEqual(calls["n"], 2)
        self.assertEqual(summary["stop_reason"], "consecutive_rejections")
        self.assertEqual(summary["accepted_rounds"], [])
        self.assertEqual(len(summary["playbook"]["bullets"]), 0)
        self.assertEqual(
            [round_["verdict"] for round_ in summary["rounds"]], ["rejected", "rejected"]
        )

    async def test_no_headroom_stops_the_session(self):
        calls = {"n": 0}

        async def on_round(_payload):
            calls["n"] += 1
            return {
                "curator_text": _add(f"Lesson {calls['n']}"),
                "traces": "noted",
                "scores": _items(1),
                "incumbent_scores": _items(1),
            }

        summary = await self._run(on_round, playbook=empty_playbook(), rounds=4)
        self.assertEqual(calls["n"], 1)
        self.assertEqual(summary["stop_reason"], "no_headroom")
        self.assertEqual(summary["rounds"][0]["headroom"], 0)
        self.assertEqual(len(summary["playbook"]["bullets"]), 0)

    async def test_a_no_op_and_a_repeated_rejection_do_not_replace_the_playbook(self):
        async def empty_round(_payload):
            return {"curator_text": json.dumps({"operations": []}), "traces": "noted", "tokens": 3}

        untouched = await improve_playbook(empty_playbook(), empty_round, gate=GATE)
        self.assertEqual(untouched["rounds"][0]["verdict"], "no_op")
        self.assertEqual(untouched["rounds"][0]["reason"], "no_op")
        self.assertFalse(untouched["changed"])
        self.assertEqual(len(untouched["playbook"]["bullets"]), 0)

        async def remove_round(_payload):
            return {
                "curator_text": json.dumps(
                    {
                        "operations": [
                            {"type": "REMOVE", "id": "b-00001"},
                            {"type": "REMOVE", "id": "b-00002"},
                        ]
                    }
                ),
                "traces": "noted",
            }

        removed = await self._run(remove_round, playbook=load_playbook(["one", "two"]))
        self.assertEqual(removed["rounds"][0]["verdict"], "no_op")
        self.assertEqual(removed["rounds"][0]["reason"], "max_removal")
        self.assertEqual(len(removed["playbook"]["bullets"]), 2)

        async def repeat_round(_payload):
            return {
                "curator_text": _add(f"Keep {SECRET} out."),
                "traces": f"saw {SECRET} in the trace",
                "scores": _items(0.2),
                "incumbent_scores": _items(0.5),
            }

        repeat = await self._run(
            repeat_round,
            playbook=empty_playbook(),
            rounds=2,
            rejection_summary=True,
            secrets=[SECRET],
        )
        self.assertEqual(repeat["rounds"][0]["reason"], "below_minimum_effect")
        self.assertEqual(repeat["rounds"][1]["reason"], "already_rejected")
        self.assertIsNone(repeat["rounds"][1]["effect"])
        self.assertEqual(len(repeat["rejections"]["entries"]), 1)
        self.assertEqual(
            repeat["rounds"][0]["proposal"], repeat["rejections"]["entries"][0]["proposal"]
        )
        self.assertEqual(len(repeat["playbook"]["bullets"]), 0)
        for record in repeat["rounds"]:
            self.assertNotIn(SECRET, record["traces"])
            self.assertNotIn(SECRET, record["summary"])
        self.assertIn("[redacted]", repeat["rounds"][0]["summary"].lower())
        self.assertIn("[redacted]", repeat["rounds"][0]["traces"].lower())
        self.assertNotIn(SECRET, json.dumps(repeat["playbook"]))

    async def test_the_round_record_and_summary_have_a_stable_shape(self):
        async def on_round(payload):
            first = payload["round"] == 1
            return {
                "curator_text": _add("Keep answers short." if first else "Cite the source."),
                "traces": "noted",
                "scores": _items(0.5 if first else 0.25),
                "incumbent_scores": _items(0),
            }

        summary = await self._run(on_round, playbook=empty_playbook(), rounds=2, round_tokens=2)
        self.assertEqual(
            sorted(summary),
            [
                "accepted_rounds",
                "baseline",
                "best",
                "changed",
                "net_effect",
                "playbook",
                "rejections",
                "rounds",
                "stop_reason",
                "tokens",
            ],
        )
        self.assertEqual(
            sorted(summary["rounds"][0]),
            [
                "decisive",
                "effect",
                "headroom",
                "lower",
                "proposal",
                "reason",
                "regressions",
                "required",
                "round",
                "scores",
                "summary",
                "tokens",
                "traces",
                "upper",
                "verdict",
            ],
        )
        self.assertEqual(
            sorted(summary["rounds"][1]["scores"][0]),
            ["candidate", "id", "incumbent"],
        )
        self.assertEqual(len(summary["rounds"][0]["proposal"]), 64)
        self.assertEqual(
            [record["verdict"] for record in summary["rounds"]],
            ["accepted", "rejected"],
        )
        self.assertEqual(
            [record["reason"] for record in summary["rounds"]],
            ["accepted", "below_minimum_effect"],
        )
