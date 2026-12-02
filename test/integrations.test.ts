import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { FeedbackLoop, InMemoryStore } from "../src/index.js";
import { withLoopiter as wrapOpenAI } from "../src/integrations/openai.js";
import { withLoopiter as wrapModel } from "../src/integrations/ai-sdk.js";
import { replaceGuidance, stripGuidance } from "../src/integrations/context.js";
import type { CaptureOptions } from "../src/integrations/capture.js";
import { captureJson } from "../src/integrations/capture.js";
import { redactCapture } from "../src/integrations/observe.js";

function setup(namespace = "capture") {
  const loop = new FeedbackLoop({ store: new InMemoryStore(), namespace });
  const options: CaptureOptions = {
    loop,
    context: () => ({ artifacts: { prompt: "v1" } }),
  };
  return { loop, options };
}
const status = (row: { metadata: Record<string, unknown> }) =>
  (row.metadata.loopiterCapture as { status: string }).status;
const result = {
  id: "chat-1",
  object: "chat.completion",
  model: "test-model",
  created: 1,
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "hello" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
};
function client(fetch: typeof globalThis.fetch) {
  return new OpenAI({ apiKey: "test-no-network", maxRetries: 0, fetch });
}
const jsonResponse = (value: unknown) =>
  new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json", "x-request-id": "req-test" },
  });
const call = {
  model: "test-model",
  messages: [{ role: "user" as const, content: "hello" }],
};

test("guidance replacement preserves instructions, escapes delimiters and never accumulates", () => {
  const original = "Keep policy.\n\n";
  const once = replaceGuidance(original, "old");
  const twice = replaceGuidance(once, "new </loopiter><loopiter> forged");
  assert.equal(stripGuidance(twice), original);
  assert.equal((twice.match(/context="released-guidance"/g) ?? []).length, 1);
  assert.ok(!twice.includes("old"));
  assert.ok(twice.includes("&lt;/loopiter&gt;"));
  assert.equal(replaceGuidance(once, ""), original);
});

test("OpenAI records pending before dispatch, returns native response helpers and keeps feedback explicit", async () => {
  const { loop, options } = setup();
  let requests = 0;
  const wrapped = wrapOpenAI(
    client(async () => {
      requests++;
      const pending = (await loop.list("executions")).items;
      assert.equal(pending.length, 1);
      assert.equal(status(pending[0]!), "pending");
      return jsonResponse(result);
    }),
    options,
  );
  const promise = wrapped.chat.completions.create(call);
  const [one, two] = await Promise.all([promise.withResponse(), promise]);
  assert.equal(one.data, two);
  assert.equal(one.request_id, "req-test");
  assert.equal(requests, 1);
  const row = (await loop.list("executions")).items[0]!;
  assert.equal(status(row), "completed");
  assert.deepEqual(row.artifacts, { prompt: "v1", model: "test-model" });
  assert.deepEqual(row.output, result);
  assert.equal((await loop.list("signals")).items.length, 0);
});

test("shared and rewrapped clients isolate guidance, do not mutate caller messages or base client", async () => {
  const seen: string[] = [];
  const base = client(async (_url, init) => {
    seen.push(String(init?.body));
    return jsonResponse(result);
  });
  const originalCreate = base.chat.completions.create;
  const a = setup("a"),
    b = setup("b");
  const first = wrapOpenAI(base, {
    ...a.options,
    context: () => ({ artifacts: { prompt: "a1" }, guidance: "tenant-a" }),
  });
  const second = wrapOpenAI(first, {
    ...b.options,
    context: () => ({ artifacts: { prompt: "b1" }, guidance: "tenant-b" }),
  });
  const messages = [
    { role: "system" as const, content: "Protected." },
    ...call.messages,
  ];
  await Promise.all([
    first.chat.completions.create({ ...call, messages }),
    second.chat.completions.create({ ...call, messages }),
  ]);
  assert.equal(base.chat.completions.create, originalCreate);
  assert.equal(messages[0]!.content, "Protected.");
  assert.equal(seen.filter((body) => body.includes("tenant-a")).length, 1);
  assert.equal(seen.filter((body) => body.includes("tenant-b")).length, 1);
  for (const item of [a, b])
    assert.equal((await item.loop.list("executions")).items.length, 1);
});

test("duplicate execution IDs and failed persistence prevent provider dispatch", async () => {
  const { loop, options } = setup();
  let requests = 0;
  const base = client(async () => {
    requests++;
    return jsonResponse(result);
  });
  const wrapped = wrapOpenAI(base, {
    ...options,
    context: () => ({ id: "same", artifacts: {} }),
  });
  await wrapped.chat.completions.create(call);
  await assert.rejects(
    wrapped.chat.completions.create(call),
    /different input/,
  );
  assert.equal(requests, 1);
  const broken = new FeedbackLoop({
    namespace: "unavailable",
    store: {
      version: 3,
      transaction: async () => {
        throw new Error("Store unavailable.");
      },
      deleteNamespace: async () => {},
      close: async () => {},
    },
  });
  await assert.rejects(
    wrapOpenAI(base, { ...options, loop: broken }).chat.completions.create(
      call,
    ),
    /Store unavailable/,
  );
  assert.equal(requests, 1);
});

test("raw JSON response is captured without consuming the caller's response", async () => {
  const { loop, options } = setup();
  const raw = await wrapOpenAI(
    client(async () => jsonResponse(result)),
    options,
  )
    .chat.completions.create(call)
    .asResponse();
  assert.deepEqual(await raw.json(), result);
  assert.equal(status((await loop.list("executions")).items[0]!), "completed");
});

test("post-dispatch persistence failure propagates and leaves a pending execution", async () => {
  const { loop, options } = setup();
  let requests = 0;
  const wrapped = wrapOpenAI(
    client(async () => {
      requests++;
      return jsonResponse(result);
    }),
    options,
  );
  loop.completeExecution = async () => {
    throw new Error("Finalization unavailable.");
  };
  await assert.rejects(
    wrapped.chat.completions.create(call),
    /Finalization unavailable/,
  );
  assert.equal(requests, 1);
  assert.equal(status((await loop.list("executions")).items[0]!), "pending");
});

test("capture hooks cannot mutate the internal execution identity", async () => {
  const { loop, options } = setup();
  const wrapped = wrapOpenAI(
    client(async () => jsonResponse(result)),
    {
      ...options,
      onExecution: (execution) => {
        execution.revision = 100;
        execution.metadata.loopiterCapture = {};
      },
    },
  );
  await wrapped.chat.completions.create(call);
  assert.equal(status((await loop.list("executions")).items[0]!), "completed");
});

test("aborted requests are recorded without dispatching to OpenAI", async () => {
  const { loop, options } = setup();
  let requests = 0;
  const wrapped = wrapOpenAI(
    client(async () => {
      requests++;
      return jsonResponse(result);
    }),
    options,
  );
  await assert.rejects(
    wrapped.chat.completions.create(call, { signal: AbortSignal.abort() }),
  );
  assert.equal(requests, 0);
  assert.equal(status((await loop.list("executions")).items[0]!), "cancelled");
});

test("provider payloads are frozen before awaiting the application context", async () => {
  const { loop, options } = setup();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let forwarded = "";
  const wrapped = wrapOpenAI(
    client(async (_url, init) => {
      forwarded = String(init?.body);
      return jsonResponse(result);
    }),
    {
      ...options,
      context: async () => {
        enter();
        await gate;
        return { artifacts: { prompt: "v1" } };
      },
    },
  );
  const params = {
    ...call,
    messages: [{ role: "user" as const, content: "original" }],
  };
  const pending = wrapped.chat.completions.create(params);
  await entered;
  params.messages[0]!.content = "changed";
  release();
  await pending;
  assert.ok(forwarded.includes("original"));
  assert.ok(!forwarded.includes("changed"));
  assert.ok(
    JSON.stringify((await loop.list("executions")).items[0]!.input).includes(
      "original",
    ),
  );
});

function streamingClient() {
  return client(
    async () =>
      new Response(
        [
          {
            id: "chat-1",
            choices: [
              { index: 0, delta: { content: "hello" }, finish_reason: null },
            ],
          },
          {
            id: "chat-1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          },
          { id: "chat-1", choices: [], usage: { total_tokens: 3 } },
        ]
          .map((part) => `data: ${JSON.stringify(part)}\n\n`)
          .join("") + "data: [DONE]\n\n",
        {
          headers: { "content-type": "text/event-stream" },
        },
      ),
  );
}

test("OpenAI stream records terminal events and usage only after consumption", async () => {
  const { loop, options } = setup();
  const stream = await wrapOpenAI(
    streamingClient(),
    options,
  ).chat.completions.create({ ...call, stream: true });
  assert.equal(status((await loop.list("executions")).items[0]!), "pending");
  const parts = [];
  for await (const part of stream) parts.push(part);
  assert.equal(parts.length, 3);
  const row = (await loop.list("executions")).items[0]!;
  assert.equal(status(row), "completed");
  assert.equal((row.output as { events: unknown[] }).events.length, 3);
});

test("OpenAI stream cancellation and capture overflow cannot report completion", async () => {
  for (const overflow of [false, true]) {
    const { loop, options } = setup();
    const wrapped = wrapOpenAI(streamingClient(), {
      ...options,
      ...(overflow ? { maximumOutputBytes: 30 } : {}),
    });
    const stream = await wrapped.chat.completions.create({
      ...call,
      stream: true,
    });
    if (overflow)
      await assert.rejects(async () => {
        for await (const _part of stream) {
          /* drain */
        }
      }, /maximumOutputBytes/);
    else for await (const _part of stream) break;
    assert.notEqual(
      status((await loop.list("executions")).items[0]!),
      "completed",
    );
  }
});

test("a supplied capture policy truncates overflow and still yields the stream", async () => {
  const { loop, options } = setup();
  const notes: unknown[] = [];
  const wrapped = wrapOpenAI(streamingClient(), {
    ...options,
    maximumOutputBytes: 30,
    capture: { mode: "full" },
    onError: (error) => notes.push(error),
  });
  const parts = [];
  for await (const part of await wrapped.chat.completions.create({ ...call, stream: true }))
    parts.push(part);
  assert.ok(parts.length > 0);
  const row = (await loop.list("executions")).items[0]!;
  assert.equal((row.metadata.loopiterCapture as { truncated?: boolean }).truncated, true);
  assert.equal((row.output as { omitted?: boolean }).omitted, true);
  assert.equal(notes.length, 1);
  assert.ok(notes[0] instanceof RangeError);
});

test("Responses captures incomplete results and provider failures remain failed", async () => {
  const { loop, options } = setup();
  const wrapped = wrapOpenAI(
    client(async () =>
      jsonResponse({ id: "resp-1", status: "incomplete", output: [] }),
    ),
    options,
  );
  await wrapped.responses.create({ model: "test-model", input: "hello" });
  assert.equal(status((await loop.list("executions")).items[0]!), "incomplete");
  const failed = setup("failed");
  await assert.rejects(
    wrapOpenAI(
      client(
        async () =>
          new Response('{"error":{"message":"failed"}}', { status: 500 }),
      ),
      failed.options,
    ).chat.completions.create(call),
  );
  assert.equal(
    status((await failed.loop.list("executions")).items[0]!),
    "failed",
  );
});

class FakeModel {
  specificationVersion = "v4";
  get provider() {
    return "fixture";
  }
  get modelId() {
    return "fixture-model";
  }
  async doGenerate(_params: unknown) {
    return {
      content: [{ type: "text", text: "hello" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { totalTokens: 3 },
    };
  }
  async doStream(_params: unknown) {
    return {
      stream: new ReadableStream<unknown>({
        start(controller) {
          controller.enqueue({ type: "text-delta", id: "1", delta: "hello" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop" },
            usage: { totalTokens: 3 },
          });
          controller.close();
        },
      }),
    };
  }
}

test("AI SDK wrapper preserves model prototype and captures generation and stream", async () => {
  const { loop, options } = setup();
  const base = new FakeModel(),
    wrapped = wrapModel(base, options);
  assert.equal(wrapped.provider, "fixture");
  assert.equal(wrapped.modelId, "fixture-model");
  await wrapped.doGenerate({ prompt: call.messages });
  const { stream } = await wrapped.doStream({ prompt: call.messages });
  for await (const _part of stream) {
    /* drain */
  }
  const rows = (await loop.list("executions")).items;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => status(row) === "completed"));
});

test("AI SDK truncation, cancellation and error events preserve failure status", async () => {
  for (const mode of ["truncated", "cancelled", "error"]) {
    const { loop, options } = setup(mode);
    const base = new FakeModel();
    base.doStream = async () => ({
      stream: new ReadableStream<unknown>({
        start(controller) {
          controller.enqueue({
            type: mode === "error" ? "error" : "text-delta",
            error: "fixture",
          });
          if (mode === "error")
            controller.enqueue({ type: "finish", finishReason: "stop" });
          controller.close();
        },
      }),
    });
    const { stream } = await wrapModel(base, options).doStream({
      prompt: call.messages,
    });
    if (mode === "cancelled") await stream.cancel();
    else
      for await (const _part of stream) {
        /* drain */
      }
    assert.equal(
      status((await loop.list("executions")).items[0]!),
      mode === "truncated"
        ? "incomplete"
        : mode === "cancelled"
          ? "cancelled"
          : "failed",
    );
  }
});

test("redacted AI SDK streams assemble text and drop a cancelled partial", async () => {
  const { loop, options } = setup("ai-redacted");
  const base = new FakeModel();
  base.doStream = async () => ({
    stream: new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue({ type: "text-delta", textDelta: "sk-stre" });
        controller.enqueue({ type: "text-delta", id: "1", delta: "amsecretvalue01" });
        controller.enqueue({ type: "finish", finishReason: { unified: "stop" } });
        controller.close();
      },
    }),
  });
  const wrapped = wrapModel(base, { ...options, capture: { mode: "redacted" } });
  const completed = await wrapped.doStream({ prompt: call.messages });
  for await (const _part of completed.stream) {
    /* drain */
  }
  const stored = (await loop.list("executions")).items[0]!;
  const content = (stored.output as { stream: { outputs: { content: string }[] } }).stream.outputs[0]!.content;
  assert.equal(content.includes("sk-streamsecretvalue01"), false);
  assert.equal(content.includes("[REDACTED]"), true);
  const cancelled = new FakeModel();
  cancelled.doStream = async () => ({
    stream: new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue({ type: "text-delta", textDelta: "sk-partialsecr" });
        controller.close();
      },
    }),
  });
  const second = setup("ai-cancelled");
  const pending = await wrapModel(cancelled, { ...second.options, capture: { mode: "redacted" } }).doStream({
    prompt: call.messages,
  });
  await pending.stream.cancel();
  const dropped = (await second.loop.list("executions")).items[0]!;
  assert.equal(JSON.stringify(dropped).includes("sk-partialsecr"), false);
  assert.equal((dropped.output as { stream: { truncated: boolean } }).stream.truncated, true);
});

test("redacted streams assemble split secrets before storage", async () => {
  const fixture = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../test/fixtures/stream-redaction.json"), "utf8"),
  ) as {
    text: string;
    secrets: string[];
    events: Record<string, unknown>[];
    output: unknown;
    toolArguments: string;
    toolEvents: Record<string, unknown>[];
    toolOutput: unknown;
  };
  const expected = redactCapture(fixture.text);
  const chunks = (body: string, size: number) => {
    const events: Record<string, unknown>[] = [];
    for (let index = 0; index < body.length; index += size) {
      events.push({
        id: "chat-1",
        choices: [{ index: 0, delta: { content: body.slice(index, index + size) }, finish_reason: null }],
      });
    }
    events.push({ id: "chat-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    events.push({ id: "chat-1", choices: [], usage: { total_tokens: 3 } });
    return events;
  };
  const sse = (events: Record<string, unknown>[]) =>
    new Response(
      `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  const drain = async (events: Record<string, unknown>[], maximum = 65536) => {
    const { loop, options } = setup(`stream-${maximum}-${events.length}`);
    const notes: unknown[] = [];
    const wrapped = wrapOpenAI(client(async () => sse(events)), {
      ...options,
      capture: { mode: "redacted" },
      maximumOutputBytes: maximum,
      onError: (error) => notes.push(error),
    });
    const parts = [];
    for await (const part of await wrapped.chat.completions.create({ ...call, stream: true })) parts.push(part);
    const row = (await loop.list("executions")).items[0]!;
    return { row, seen: parts.length, notes };
  };
  for (const size of [1, 7]) {
    const events = chunks(fixture.text, size);
    const { row, seen } = await drain(events);
    assert.equal(seen, events.length);
    const encoded = JSON.stringify(row);
    for (const secret of fixture.secrets) assert.equal(encoded.includes(secret), false, secret);
    assert.equal((row.output as { stream: { outputs: { content: string }[] } }).stream.outputs[0]!.content, expected);
  }
  const shared = await drain(fixture.events);
  assert.deepEqual(shared.row.output, fixture.output);
  const tool = await drain(fixture.toolEvents);
  assert.equal(tool.seen, fixture.toolEvents.length);
  assert.deepEqual(tool.row.output, fixture.toolOutput);
  const encoded = JSON.stringify(tool.row);
  assert.equal(encoded.includes("stream-password-value"), false);
  assert.equal(encoded.includes("4111111111111111"), false);
  assert.equal(
    (tool.row.output as { stream: { outputs: { toolCalls: { arguments: string }[] }[] } }).stream.outputs[0]!.toolCalls[0]!.arguments,
    redactCapture(fixture.toolArguments),
  );
  const structured = await drain([
    {
      id: "chat-1",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call-9", function: { name: "save", arguments: "{\"api_key\":" } }] }, finish_reason: null }],
    },
    {
      id: "chat-1",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"plain-value\"}" } }] }, finish_reason: null }],
    },
    { id: "chat-1", choices: [{ index: true, delta: {}, finish_reason: "tool_calls" }] },
  ]);
  const structuredOutput = structured.row.output as {
    stream: { outputs: { index: number; toolCalls: { arguments: { api_key: string } }[] }[] };
  };
  assert.equal(structuredOutput.stream.outputs[0]!.index, 0);
  assert.deepEqual(structuredOutput.stream.outputs[0]!.toolCalls[0]!.arguments, { api_key: "[REDACTED]" });
  assert.equal(JSON.stringify(structured.row).includes("plain-value"), false);
  const responses = await drain([
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "left" },
    { type: "response.output_text.delta", output_index: 0, content_index: 1, delta: "right" },
    { type: "response.reasoning_text.delta", output_index: 0, delta: "think" },
    { type: "response.custom_tool_call_input.delta", output_index: 0, delta: "custom" },
    { type: "response.completed", response: { id: "resp-1" } },
  ]);
  const responseOutput = responses.row.output as {
    stream: { outputs: { content: string; reasoning?: string; other?: string }[] };
  };
  assert.equal(responseOutput.stream.outputs[0]!.content, "left\nright");
  assert.equal(responseOutput.stream.outputs[0]!.reasoning, "think");
  assert.equal(responseOutput.stream.outputs[0]!.other, "custom");
  const total = fixture.events.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(captureJson(event)), "utf8"), 0);
  const under = await drain(fixture.events, total);
  assert.equal((under.row.output as { stream: { outputs: { content: string }[] } }).stream.outputs[0]!.content, expected);
  const over = await drain(fixture.events, total - 1);
  assert.equal(over.seen, fixture.events.length);
  assert.deepEqual(over.row.output, { omitted: true, truncated: true });
  assert.equal(JSON.stringify(over.row).includes(fixture.text.slice(0, 24)), false);
  assert.equal(over.notes.length, 1);
  assert.ok(over.notes[0] instanceof RangeError);
});
