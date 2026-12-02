import asyncio
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

from loopiter import FeedbackLoop, InMemoryStore, LoopiterError
from loopiter.integrations.context import replace_guidance, strip_guidance
from loopiter.integrations.observe import create_observer
from loopiter.integrations.openai import with_loopiter
from loopiter.integrations.privacy import json_size, redact_capture

RESULT = {
    "id": "chat-1",
    "choices": [{"index": 0, "message": {"content": "hello"}, "finish_reason": "stop"}],
    "usage": {"total_tokens": 3},
}
PARAMS = {"model": "fixture", "messages": [{"role": "user", "content": "hello"}]}
PARITY = json.loads(
    (Path(__file__).resolve().parents[2] / "test/fixtures/redaction-parity.json").read_text(
        encoding="utf-8"
    )
)
STREAM = json.loads(
    (Path(__file__).resolve().parents[2] / "test/fixtures/stream-redaction.json").read_text(
        encoding="utf-8"
    )
)


class Stream:
    def __init__(self, events):
        self.events, self.closed = iter(events), False

    def __aiter__(self):
        return self

    async def __anext__(self):
        try:
            return next(self.events)
        except StopIteration:
            raise StopAsyncIteration from None

    async def close(self):
        self.closed = True


class IntegrationTests(unittest.IsolatedAsyncioTestCase):
    def setup_capture(self, namespace="capture", **kwargs):
        loop = FeedbackLoop(store=InMemoryStore(), namespace=namespace)
        create = AsyncMock(return_value=RESULT)
        base = SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=create)),
            responses=SimpleNamespace(create=AsyncMock(return_value={"status": "incomplete"})),
        )
        wrapped = with_loopiter(
            base, loop=loop, context=lambda _request: {"artifacts": {"prompt": "v1"}}, **kwargs
        )
        return loop, create, base, wrapped

    async def rows(self, loop):
        return (await loop.list("executions"))["items"]

    async def test_bounded_client_does_not_block_the_provider(self):
        loop = FeedbackLoop(store=InMemoryStore(), namespace="bounded-openai")
        gate = asyncio.Event()
        original = loop.record_execution

        async def slow(**kwargs):
            await gate.wait()
            return await original(**kwargs)

        loop.record_execution = slow
        client = create_observer(loop, bounded={"queue_limit": 4, "write_timeout_ms": 1_000})
        called = asyncio.Event()

        async def generate(**_params):
            called.set()
            return RESULT

        loop_client, create, _base, _wrapped = self.setup_capture()
        del loop_client
        create.side_effect = generate
        wrapped = with_loopiter(
            _base,
            loop=loop,
            context=lambda _request: {"artifacts": {"prompt": "v1"}},
            capture=client,
        )
        running = asyncio.create_task(wrapped.chat.completions.create(**PARAMS))
        await asyncio.wait_for(called.wait(), 1)
        self.assertFalse(gate.is_set())
        gate.set()
        self.assertIs(await running, RESULT)
        await client.shutdown(1_000)
        rows = (await loop.list("executions"))["items"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["metadata"]["loopiter_capture"]["status"], "completed")
        self.assertEqual(client.stats()["dropped"], 0)
        self.assertEqual(client.stats()["failed"], 0)

    async def test_capture_policy_is_applied_to_provider_rows(self):
        content = PARITY["sensitive"]["input"]["messages"][0]["content"]
        secret_params = {
            "model": "fixture",
            "messages": [{"role": "user", "content": content}],
        }
        for mode in ("redacted", "metadata-only"):
            loop = FeedbackLoop(store=InMemoryStore(), namespace=f"policy-{mode}")
            client = create_observer(loop, failure_mode="closed", capture={"mode": mode})
            create = AsyncMock(return_value=RESULT)
            base = SimpleNamespace(
                chat=SimpleNamespace(completions=SimpleNamespace(create=create)),
                responses=SimpleNamespace(create=AsyncMock(return_value={"status": "incomplete"})),
            )
            wrapped = with_loopiter(
                base,
                loop=loop,
                context=lambda _request: {
                    "artifacts": {"prompt": "v1"},
                    "metadata": {"note": PARITY["sensitive"]["input"]["authorization"]},
                },
                capture=client,
            )
            await wrapped.chat.completions.create(**secret_params)
            row = (await loop.list("executions"))["items"][0]
            encoded = json.dumps(row)
            for marker in PARITY["sensitive"]["absent"]:
                self.assertNotIn(marker, encoded)
            source = Stream(
                [
                    {
                        "choices": [
                            {
                                "index": 0,
                                "delta": {"content": content},
                                "finish_reason": "stop",
                            }
                        ]
                    }
                ]
            )
            create.return_value = source
            stream = await wrapped.chat.completions.create(**secret_params, stream=True)
            async for _event in stream:
                pass
            streamed = (await loop.list("executions"))["items"][-1]
            encoded = json.dumps(streamed)
            for marker in PARITY["sensitive"]["absent"]:
                self.assertNotIn(marker, encoded)

    async def test_pending_precedes_provider_and_feedback_is_explicit(self):
        loop, create, _base, wrapped = self.setup_capture()

        async def generate(**_params):
            self.assertEqual(
                (await self.rows(loop))[0]["metadata"]["loopiter_capture"]["status"], "pending"
            )
            return RESULT

        create.side_effect = generate
        self.assertIs(await wrapped.chat.completions.create(**PARAMS), RESULT)
        row = (await self.rows(loop))[0]
        self.assertEqual(row["metadata"]["loopiter_capture"]["status"], "completed")
        self.assertEqual(row["output"]["usage"]["total_tokens"], 3)
        self.assertEqual((await loop.list("signals"))["items"], [])

    async def test_client_and_rewrapping_isolation(self):
        a, create, base, first = self.setup_capture("a")
        b = FeedbackLoop(store=InMemoryStore(), namespace="b")
        first = with_loopiter(
            first, loop=a, context=lambda _: {"artifacts": {"prompt": "a"}, "guidance": "tenant-a"}
        )
        second = with_loopiter(
            first, loop=b, context=lambda _: {"artifacts": {"prompt": "b"}, "guidance": "tenant-b"}
        )
        await asyncio.gather(
            first.chat.completions.create(**PARAMS), second.chat.completions.create(**PARAMS)
        )
        prompts = [str(call.kwargs) for call in create.call_args_list]
        self.assertEqual(sum("tenant-a" in prompt for prompt in prompts), 1)
        self.assertEqual(sum("tenant-b" in prompt for prompt in prompts), 1)
        self.assertIs(base.chat.completions.create, create)
        self.assertEqual(PARAMS["messages"], [{"role": "user", "content": "hello"}])
        self.assertEqual(len(await self.rows(a)), 1)
        self.assertEqual(len(await self.rows(b)), 1)

    async def test_duplicate_ids_and_closed_store_prevent_dispatch(self):
        loop, create, base, _wrapped = self.setup_capture()
        wrapped = with_loopiter(base, loop=loop, context=lambda _: {"id": "same", "artifacts": {}})
        await wrapped.chat.completions.create(**PARAMS)
        with self.assertRaisesRegex(Exception, "different input"):
            await wrapped.chat.completions.create(**PARAMS)
        self.assertEqual(create.await_count, 1)
        await loop.close()
        with self.assertRaises(LoopiterError):
            await wrapped.chat.completions.create(**PARAMS)
        self.assertEqual(create.await_count, 1)

    async def test_stream_draining_and_early_context_exit(self):
        for cancel in (False, True):
            loop, create, _base, wrapped = self.setup_capture()
            source = Stream(
                [
                    {
                        "choices": [
                            {"index": 0, "delta": {"content": "hello"}, "finish_reason": None}
                        ]
                    },
                    {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
                    {"choices": [], "usage": {"total_tokens": 3}},
                ]
            )
            create.return_value = source
            async with await wrapped.chat.completions.create(**PARAMS, stream=True) as stream:
                async for _event in stream:
                    if cancel:
                        break
            row = (await self.rows(loop))[0]
            self.assertEqual(
                row["metadata"]["loopiter_capture"]["status"],
                "cancelled" if cancel else "completed",
            )
            self.assertTrue(source.closed)

    async def test_truncation_and_overflow(self):
        for overflow in (False, True):
            loop, create, _base, wrapped = self.setup_capture(
                maximum_output_bytes=20 if overflow else 65536
            )
            create.return_value = Stream(
                [{"choices": [{"index": 0, "delta": {"content": "hello"}, "finish_reason": None}]}]
            )
            stream = await wrapped.chat.completions.create(**PARAMS, stream=True)
            if overflow:
                with self.assertRaisesRegex(ValueError, "maximum_output_bytes"):
                    async for _event in stream:
                        pass
            else:
                async for _event in stream:
                    pass
            self.assertNotEqual(
                (await self.rows(loop))[0]["metadata"]["loopiter_capture"]["status"], "completed"
            )

    async def test_larger_output_limit_is_stored(self):
        payload = "x" * 70_000
        loop, create, _base, wrapped = self.setup_capture(maximum_output_bytes=200_000)
        create.return_value = {
            "choices": [{"index": 0, "message": {"content": payload}, "finish_reason": "stop"}]
        }
        await wrapped.chat.completions.create(**PARAMS)
        self.assertIn(payload, json.dumps((await self.rows(loop))[0]["output"]))
        source = Stream(
            [{"choices": [{"index": 0, "delta": {"content": payload}, "finish_reason": "stop"}]}]
        )
        create.return_value = source
        async for _event in await wrapped.chat.completions.create(**PARAMS, stream=True):
            pass
        streamed = json.dumps((await self.rows(loop))[-1]["output"])
        self.assertIn(payload, streamed)

    async def test_bounded_client_truncates_a_large_response(self):
        payload = "x" * 70_000
        for mode in ("full", "redacted"):
            for stream in (False, True):
                _loop, create, base, _wrapped = self.setup_capture()
                del _loop, _wrapped
                notes = []
                loop = FeedbackLoop(store=InMemoryStore(), namespace=f"cap-{mode}-{stream}")
                client = create_observer(
                    loop,
                    bounded={"queue_limit": 4, "write_timeout_ms": 1000},
                    capture={"mode": mode},
                    on_error=notes.append,
                )
                wrapped = with_loopiter(
                    base,
                    loop=loop,
                    context=lambda _request: {"artifacts": {"prompt": "v1"}},
                    capture=client,
                )
                if stream:
                    create.return_value = Stream(
                        [
                            {
                                "choices": [
                                    {
                                        "index": 0,
                                        "delta": {"content": payload},
                                        "finish_reason": "stop",
                                    }
                                ]
                            }
                        ]
                    )
                    seen = []
                    async for event in await wrapped.chat.completions.create(**PARAMS, stream=True):
                        seen.append(event)
                    self.assertIn(payload, json.dumps(seen))
                else:
                    create.return_value = {
                        "choices": [
                            {"index": 0, "message": {"content": payload}, "finish_reason": "stop"}
                        ]
                    }
                    response = await wrapped.chat.completions.create(**PARAMS)
                    self.assertIn(payload, json.dumps(response))
                await client.force_flush(1000)
                row = (await loop.list("executions"))["items"][0]
                self.assertTrue(row["metadata"]["loopiter_capture"]["truncated"])
                self.assertNotIn(payload, json.dumps(row["output"]))
                self.assertTrue(notes)
                await client.shutdown(1000)

    async def test_failure_and_responses(self):
        loop, create, _base, wrapped = self.setup_capture()
        create.side_effect = ValueError("provider failure")
        with self.assertRaisesRegex(ValueError, "provider failure"):
            await wrapped.chat.completions.create(**PARAMS)
        self.assertEqual(
            (await self.rows(loop))[0]["metadata"]["loopiter_capture"]["status"], "failed"
        )
        await wrapped.responses.create(model="fixture", input="hello")
        self.assertEqual(
            sorted(row["metadata"]["loopiter_capture"]["status"] for row in await self.rows(loop)),
            ["failed", "incomplete"],
        )

    async def test_transport_headers_are_not_captured(self):
        loop, create, _base, wrapped = self.setup_capture()
        await wrapped.chat.completions.create(**PARAMS, extra_headers={"Authorization": "private"})
        self.assertIn("extra_headers", create.call_args.kwargs)
        self.assertNotIn("private", str(await self.rows(loop)))
        with self.assertRaises(TypeError):
            _ = wrapped.chat.completions.with_raw_response

    def test_context_replacement(self):
        original = "Protected.\n\n"
        updated = replace_guidance(replace_guidance(original, "old"), "new </loopiter>")
        self.assertEqual(strip_guidance(updated), original)
        self.assertNotIn("old", updated)
        self.assertIn("&lt;/loopiter&gt;", updated)

    async def test_post_dispatch_persistence_failure_remains_pending(self):
        loop, create, _base, wrapped = self.setup_capture()
        loop.complete_execution = AsyncMock(side_effect=ValueError("finalization unavailable"))
        with self.assertRaisesRegex(ValueError, "finalization unavailable"):
            await wrapped.chat.completions.create(**PARAMS)
        self.assertEqual(create.await_count, 1)
        self.assertEqual(
            (await self.rows(loop))[0]["metadata"]["loopiter_capture"]["status"], "pending"
        )

    async def test_cancelled_task_is_not_reported_completed(self):
        loop, create, _base, wrapped = self.setup_capture()
        started = asyncio.Event()

        async def wait(**_params):
            started.set()
            await asyncio.Event().wait()

        create.side_effect = wait
        task = asyncio.create_task(wrapped.chat.completions.create(**PARAMS))
        await started.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(
            (await self.rows(loop))[0]["metadata"]["loopiter_capture"]["status"], "cancelled"
        )

    async def test_request_snapshot_precedes_async_context(self):
        loop, create, base, _wrapped = self.setup_capture()
        entered, proceed = asyncio.Event(), asyncio.Event()

        async def context(_request):
            entered.set()
            await proceed.wait()
            return {"artifacts": {"prompt": "v1"}}

        wrapped = with_loopiter(base, loop=loop, context=context)
        messages = [{"role": "user", "content": "original"}]
        task = asyncio.create_task(
            wrapped.chat.completions.create(model="fixture", messages=messages)
        )
        await entered.wait()
        messages[0]["content"] = "changed"
        proceed.set()
        await task
        self.assertEqual(create.call_args.kwargs["messages"][0]["content"], "original")

    async def test_redacted_streams_assemble_before_redaction(self):
        text = STREAM["text"]
        secrets = STREAM["secrets"]
        expected = redact_capture(text)

        def chunked(body, size):
            pieces = [body[index : index + size] for index in range(0, len(body), size)]
            events = [
                {
                    "id": "chat-1",
                    "choices": [{"index": 0, "delta": {"content": piece}, "finish_reason": None}],
                }
                for piece in pieces
            ]
            events.append(
                {"id": "chat-1", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
            )
            events.append({"id": "chat-1", "choices": [], "usage": {"total_tokens": 3}})
            return events

        async def drain(events, maximum=65536):
            loop = FeedbackLoop(store=InMemoryStore(), namespace=f"stream-{maximum}-{len(events)}")
            notes = []
            client = create_observer(
                loop,
                failure_mode="closed",
                capture={"mode": "redacted"},
                on_error=notes.append,
            )
            create = AsyncMock(return_value=Stream(events))
            base = SimpleNamespace(
                chat=SimpleNamespace(completions=SimpleNamespace(create=create)),
                responses=SimpleNamespace(create=AsyncMock()),
            )
            wrapped = with_loopiter(
                base,
                loop=loop,
                context=lambda _request: {"artifacts": {"prompt": "v1"}},
                capture=client,
                maximum_output_bytes=maximum,
            )
            seen = 0
            async for _event in await wrapped.chat.completions.create(**PARAMS, stream=True):
                seen += 1
            row = (await self.rows(loop))[0]
            return row, seen, notes

        for size in (1, 7):
            row, seen, _notes = await drain(chunked(text, size))
            self.assertEqual(seen, len(chunked(text, size)))
            encoded = json.dumps(row)
            for secret in secrets:
                self.assertNotIn(secret, encoded)
            self.assertEqual(row["output"]["stream"]["outputs"][0]["content"], expected)

        shared, _seen, _notes = await drain(STREAM["events"])
        self.assertEqual(shared["output"], STREAM["output"])
        tool, seen, _notes = await drain(STREAM["toolEvents"])
        self.assertEqual(seen, len(STREAM["toolEvents"]))
        self.assertEqual(tool["output"], STREAM["toolOutput"])
        encoded = json.dumps(tool)
        self.assertNotIn("stream-password-value", encoded)
        self.assertNotIn("4111111111111111", encoded)
        self.assertEqual(
            tool["output"]["stream"]["outputs"][0]["toolCalls"][0]["arguments"],
            redact_capture(STREAM["toolArguments"]),
        )
        structured, _seen, _notes = await drain(
            [
                {
                    "id": "chat-1",
                    "choices": [
                        {
                            "index": 0,
                            "delta": {
                                "tool_calls": [
                                    {
                                        "index": 0,
                                        "id": "call-9",
                                        "function": {"name": "save", "arguments": '{"api_key":'},
                                    }
                                ]
                            },
                            "finish_reason": None,
                        }
                    ],
                },
                {
                    "id": "chat-1",
                    "choices": [
                        {
                            "index": 0,
                            "delta": {
                                "tool_calls": [
                                    {"index": 0, "function": {"arguments": '"plain-value"}'}}
                                ]
                            },
                            "finish_reason": None,
                        }
                    ],
                },
                {
                    "id": "chat-1",
                    "choices": [{"index": True, "delta": {}, "finish_reason": "tool_calls"}],
                },
            ]
        )
        self.assertEqual(structured["output"]["stream"]["outputs"][0]["index"], 0)
        self.assertEqual(
            structured["output"]["stream"]["outputs"][0]["toolCalls"][0]["arguments"],
            {"api_key": "[REDACTED]"},
        )
        self.assertNotIn("plain-value", json.dumps(structured))
        responses, _seen, _notes = await drain(
            [
                {
                    "type": "response.output_text.delta",
                    "output_index": 0,
                    "content_index": 0,
                    "delta": "left",
                },
                {
                    "type": "response.output_text.delta",
                    "output_index": 0,
                    "content_index": 1,
                    "delta": "right",
                },
                {"type": "response.reasoning_text.delta", "output_index": 0, "delta": "think"},
                {
                    "type": "response.custom_tool_call_input.delta",
                    "output_index": 0,
                    "delta": "custom",
                },
                {"type": "response.completed", "response": {"id": "resp-1"}},
            ]
        )
        self.assertEqual(responses["output"]["stream"]["outputs"][0]["content"], "left\nright")
        self.assertEqual(responses["output"]["stream"]["outputs"][0]["reasoning"], "think")
        self.assertEqual(responses["output"]["stream"]["outputs"][0]["other"], "custom")

        partial = {
            "id": "chat-1",
            "choices": [
                {"index": 0, "delta": {"content": "sk-partialsecr"}, "finish_reason": None}
            ],
        }

        class Raising(Stream):
            def __init__(self, events):
                super().__init__(events)
                self._sent = False
                self._payload = events[0]

            async def __anext__(self):
                if not self._sent:
                    self._sent = True
                    return self._payload
                raise RuntimeError("stream failed")

        loop = FeedbackLoop(store=InMemoryStore(), namespace="stream-failed")
        client = create_observer(loop, failure_mode="closed", capture={"mode": "redacted"})
        create = AsyncMock(return_value=Raising([partial]))
        base = SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=create)),
            responses=SimpleNamespace(create=AsyncMock()),
        )
        wrapped = with_loopiter(
            base,
            loop=loop,
            context=lambda _request: {"artifacts": {"prompt": "v1"}},
            capture=client,
        )
        with self.assertRaises(RuntimeError):
            async for _event in await wrapped.chat.completions.create(**PARAMS, stream=True):
                pass
        failed = (await self.rows(loop))[0]
        self.assertNotIn("sk-partialsecr", json.dumps(failed))
        self.assertTrue(failed["output"]["stream"]["truncated"])

        events = STREAM["events"]
        total = sum(json_size(event) for event in events)
        under, _seen, _notes = await drain(events, total)
        self.assertEqual(under["output"]["stream"]["outputs"][0]["content"], expected)
        over, seen, notes = await drain(events, total - 1)
        self.assertEqual(seen, len(events))
        self.assertEqual(over["output"], {"omitted": True, "truncated": True})
        self.assertNotIn(text[:24], json.dumps(over))
        self.assertEqual(len(notes), 1)


if __name__ == "__main__":
    unittest.main()
