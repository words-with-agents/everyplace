import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { UnsupportedFeatureError, type Payload } from "../src/contract.ts"
import { isRecord } from "../src/fields.ts"
import { readMessagesStream, writeMessagesStream } from "../src/messages.ts"
import {
  fromMessagesRequest, fromMessagesResponse, fromMessagesStream, toMessagesRequest, toMessagesResponse, toMessagesStream,
} from "../src/pi/index.ts"
import { PartialArguments } from "../src/pi/shared.ts"
import { translateStream } from "../src/translate.ts"
import type {
  PiAssistantMessage, PiRequest, PiStreamEvent, PiUsage,
} from "../src/pi.ts"

const usage = (input = 0, output = 0, cacheRead = 0, cacheWrite = 0): PiUsage => ({
  input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
})

const assistant = (content: PiAssistantMessage["content"], extra: Partial<PiAssistantMessage> = {}): PiAssistantMessage => ({
  role: "assistant", content, api: "openai-responses", provider: "openai", model: "gpt-test", usage: usage(), stopReason: "stop", timestamp: 1, ...extra,
})

function dropped(run: (onDropped: (path: string) => void) => unknown): string[] {
  const paths: string[] = []
  run(path => paths.push(path))
  return paths
}

function unsupported(path: string) {
  return (error: unknown) => error instanceof UnsupportedFeatureError && error.path === path
}

async function* from<T>(events: T[]): AsyncIterable<T> {
  yield* events
}

async function collect(events: AsyncIterable<Payload>): Promise<Payload[]> {
  const out: Payload[] = []
  for await (const event of events) out.push(event)
  return out
}

// Pi shares one live `partial` across events; snapshots record what a consumer saw at each event.
async function snapshots(events: AsyncIterable<Payload>): Promise<Payload[]> {
  const out: Payload[] = []
  for await (const event of events) out.push(structuredClone(event))
  return out
}

function withoutTimestamps(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, field: unknown) => (key === "timestamp" ? undefined : field)))
}

describe("toMessagesRequest", () => {
  it("translates text, the system prompt, tools and settings", () => {
    const request: PiRequest = {
      model: "claude-test",
      maxTokens: 512,
      temperature: 0.2,
      systemPrompt: "Be brief.",
      tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } }, constrainedSampling: { type: "json_schema", strict: "require" } }],
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
    }
    assert.deepEqual(toMessagesRequest(request), {
      model: "claude-test",
      max_tokens: 512,
      system: "Be brief.",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [{ name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } }, strict: true }],
      temperature: 0.2,
    })
  })

  it("leaves max_tokens to the caller unless options set it", () => {
    const request: PiRequest = { messages: [{ role: "user", content: "hi", timestamp: 1 }] }
    assert.equal("max_tokens" in toMessagesRequest(request), false)
    assert.equal(toMessagesRequest(request, { maxTokens: 99, model: "claude-x" }).max_tokens, 99)
    assert.equal(toMessagesRequest(request, { model: "claude-x" }).model, "claude-x")
  })

  it("replays leading and later system messages into the system prompt and tools", () => {
    const tool = (name: string) => ({ name, description: name, parameters: { type: "object" } })
    const request: PiRequest = {
      messages: [
        { role: "system", content: "Base.", sections: { rules: "<rules>a</rules>", style: "<style>b</style>" }, toolsAdded: [tool("a"), tool("b")], timestamp: 1 },
        { role: "user", content: "hi", timestamp: 2 },
        { role: "system", content: [{ type: "text", text: "Also this." }], sections: { rules: "<rules>c</rules>", style: null }, toolsRemoved: [{ name: "a" }], toolsAdded: [tool("c")], timestamp: 3 },
        { role: "user", content: "again", timestamp: 4 },
      ],
    }
    const out = toMessagesRequest(request)
    assert.equal(out.system, "Base.\n\nAlso this.\n\n<rules>c</rules>")
    assert.deepEqual((out.tools as Payload[]).map(entry => entry.name), ["b", "c"])
    assert.deepEqual(out.messages, [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "text", text: "again" }] }])
  })

  it("translates images, signed and redacted thinking, and calls with results over several turns", () => {
    const request: PiRequest = {
      messages: [
        { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: "AAAA", mimeType: "image/png" }], timestamp: 1 },
        assistant([
          { type: "thinking", thinking: "plan", thinkingSignature: "sig" },
          { type: "thinking", thinking: "", thinkingSignature: "opaque", redacted: true },
          { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } },
          { type: "toolCall", id: "call_2", name: "shot", arguments: {} },
        ], { stopReason: "toolUse" }),
        { role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "A" }], isError: false, details: { bytes: 1 }, timestamp: 2 },
        { role: "toolResult", toolCallId: "call_2", toolName: "shot", content: [{ type: "image", data: "BBBB", mimeType: "image/jpeg" }], isError: true, timestamp: 3 },
        { role: "user", content: "next", timestamp: 4 },
        assistant([{ type: "toolCall", id: "call_3", name: "read", arguments: { path: "b" } }], { stopReason: "toolUse" }),
        { role: "toolResult", toolCallId: "call_3", toolName: "read", content: [], isError: false, timestamp: 5 },
        assistant([{ type: "text", text: "done" }]),
      ],
    }
    assert.deepEqual(toMessagesRequest(request).messages, [
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
      { role: "assistant", content: [
        { type: "thinking", thinking: "plan", signature: "sig" },
        { type: "redacted_thinking", data: "opaque" },
        { type: "tool_use", id: "call_1", name: "read", input: { path: "a" } },
        { type: "tool_use", id: "call_2", name: "shot", input: {} },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "call_1", content: [{ type: "text", text: "A" }] },
        { type: "tool_result", tool_use_id: "call_2", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" } }], is_error: true },
        { type: "text", text: "next" },
      ] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_3", name: "read", input: { path: "b" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_3" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ])
  })

  it("keeps tool results before user blocks when interleaved across multiple turns and large batches", () => {
    const request: PiRequest = {
      messages: [
        { role: "user", content: "u0", timestamp: 1 },
        { role: "toolResult", toolCallId: "t0", toolName: "read", content: [{ type: "text", text: "r0" }], isError: false, timestamp: 2 },
        { role: "user", content: [{ type: "text", text: "u1" }, { type: "text", text: "u2" }], timestamp: 3 },
        { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "r1" }], isError: true, timestamp: 4 },
        // Empty user/assistant content must not close the active user turn.
        { role: "user", content: "", timestamp: 5 },
        assistant([{ type: "text", text: "" }]),
        { role: "toolResult", toolCallId: "t2", toolName: "read", content: [{ type: "text", text: "r2" }], isError: false, timestamp: 6 },
        assistant([{ type: "text", text: "mid" }]),
        { role: "user", content: "u3", timestamp: 7 },
        { role: "toolResult", toolCallId: "t3", toolName: "read", content: [{ type: "text", text: "r3" }], isError: false, timestamp: 8 },
      ],
    }
    assert.deepEqual(toMessagesRequest(request).messages, [
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t0", content: [{ type: "text", text: "r0" }] },
          { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "r1" }], is_error: true },
          { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "r2" }] },
          { type: "text", text: "u0" },
          { type: "text", text: "u1" },
          { type: "text", text: "u2" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "mid" }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t3", content: [{ type: "text", text: "r3" }] },
          { type: "text", text: "u3" },
        ],
      },
    ])

    // Large batch: 5,000 interleaved user blocks + 5,000 tool results in one turn.
    const bigMessages: PiRequest["messages"] = []
    for (let i = 0; i < 5000; i++) {
      bigMessages.push({ role: "user", content: `u_${i}`, timestamp: i })
      bigMessages.push({ role: "toolResult", toolCallId: `c_${i}`, toolName: "read", content: [{ type: "text", text: `r_${i}` }], isError: false, timestamp: i })
    }
    const bigOut = toMessagesRequest({ messages: bigMessages })
    assert.equal(Array.isArray(bigOut.messages), true)
    const turns = Array.isArray(bigOut.messages) ? bigOut.messages : []
    assert.equal(turns.length, 1)
    const content = Array.isArray(turns[0]?.content) ? turns[0].content : []
    assert.equal(content.length, 10_000)
    assert.equal(content[0]?.type, "tool_result")
    assert.equal(content[0]?.tool_use_id, "c_0")
    assert.equal(content[4999]?.type, "tool_result")
    assert.equal(content[4999]?.tool_use_id, "c_4999")
    assert.equal(content[5000]?.type, "text")
    assert.equal(content[5000]?.text, "u_0")
    assert.equal(content[9999]?.type, "text")
    assert.equal(content[9999]?.text, "u_4999")
  })

  it("reports what Messages cannot take", () => {
    const request: PiRequest & Payload = {
      messages: [
        { role: "user", content: [{ type: "text", text: "hi", textSignature: "t" }], timestamp: 1 },
        assistant([{ type: "text", text: "partial" }], { stopReason: "error", errorMessage: "boom" }),
        assistant([
          { type: "thinking", thinking: "unsigned" },
          { type: "toolCall", id: "c", name: "n", arguments: {}, thoughtSignature: "g" },
        ]),
      ],
      tools: [{ name: "g", description: "", parameters: {}, constrainedSampling: { type: "grammar", variants: { openai_regex: "a+" } } }],
      reasoning: "high",
    }
    let out: Payload = {}
    assert.deepEqual(dropped(onDropped => (out = toMessagesRequest(request, { onDropped }))), [
      "reasoning", "tools.0.constrainedSampling", "messages.0.content.0.textSignature", "messages.1", "messages.2.content.0", "messages.2.content.1.thoughtSignature",
    ])
    assert.deepEqual(out.messages, [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "c", name: "n", input: {} }] },
    ])
  })

  it("rejects shapes it cannot translate", () => {
    assert.throws(() => toMessagesRequest({ messages: [{ role: "developer", content: "x" }] }), unsupported("messages.0.role"))
    assert.throws(() => toMessagesRequest({ messages: [{ role: "user", content: [{ type: "audio" }] }] }), unsupported("messages.0.content.0.type"))
    assert.throws(() => toMessagesRequest({ messages: [assistant([], { deferred: { id: "x", provider: "google", modelId: "test", api: "google-generative-ai" } })] }), unsupported("messages.0.deferred"))
  })
})

describe("fromMessagesRequest", () => {
  it("translates system blocks, tools, images, thinking and tool results", () => {
    const out = fromMessagesRequest({
      model: "claude-test",
      max_tokens: 100,
      system: [{ type: "text", text: "One." }, { type: "text", text: "Two." }],
      tools: [{ name: "read", description: "Read", input_schema: { type: "object" }, strict: true }],
      tool_choice: { type: "auto" },
      messages: [
        { role: "user", content: [{ type: "text", text: "see" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
        { role: "assistant", content: [
          { type: "thinking", thinking: "plan", signature: "sig" },
          { type: "redacted_thinking", data: "opaque" },
          { type: "tool_use", id: "call_1", name: "read", input: { path: "a" } },
        ] },
        { role: "user", content: [
          { type: "text", text: "and" },
          { type: "tool_result", tool_use_id: "call_1", content: "A", is_error: true },
        ] },
      ],
      stream: true,
    }, { pi: { api: "pi-messages", provider: "radius" } })
    assert.deepEqual(withoutTimestamps(out), {
      model: "claude-test",
      maxTokens: 100,
      systemPrompt: "One.\n\nTwo.",
      tools: [{ name: "read", description: "Read", parameters: { type: "object" }, constrainedSampling: { type: "json_schema", strict: "require" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "see" }, { type: "image", data: "AAAA", mimeType: "image/png" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan", thinkingSignature: "sig" },
            { type: "thinking", thinking: "", thinkingSignature: "opaque", redacted: true },
            { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } },
          ],
          api: "pi-messages",
          provider: "radius",
          model: "claude-test",
          usage: usage(),
          stopReason: "toolUse",
        },
        { role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "A" }], isError: true },
        { role: "user", content: [{ type: "text", text: "and" }] },
      ],
    })
  })

  it("survives a round trip through Messages", () => {
    const request: PiRequest = {
      model: "claude-test",
      maxTokens: 64,
      systemPrompt: "Sys.",
      tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
      messages: [
        { role: "user", content: "hi", timestamp: 1 },
        assistant([{ type: "thinking", thinking: "t", thinkingSignature: "s" }, { type: "toolCall", id: "c1", name: "read", arguments: { path: "x" } }], { stopReason: "toolUse" }),
        { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "X" }], isError: false, timestamp: 2 },
      ],
    }
    const back = fromMessagesRequest(toMessagesRequest(request))
    const messages = back.messages as Payload[]
    assert.equal(back.systemPrompt, "Sys.")
    assert.deepEqual(back.tools, request.tools)
    assert.deepEqual(messages.map(message => message.content), [[{ type: "text", text: "hi" }], request.messages[1]!.content, [{ type: "text", text: "X" }]])
    assert.equal(messages[2]!.toolName, "read")
  })

  it("reports settings a Pi context has no place for", () => {
    const paths = dropped(onDropped => fromMessagesRequest({
      model: "m", max_tokens: 1, top_p: 0.5, thinking: { type: "enabled", budget_tokens: 1024 }, metadata: { user_id: "u" },
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
      messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: { type: "ephemeral" } }] }],
    }, { onDropped }))
    assert.deepEqual(paths, ["tool_choice.disable_parallel_tool_use", "messages.0.content.0.cache_control", "top_p", "metadata", "thinking"])
  })

  it("rejects forced tool choice, URL images, documents and server tools", () => {
    const user = (block: Payload) => ({ model: "m", max_tokens: 1, messages: [{ role: "user", content: [block] }] })
    assert.throws(() => fromMessagesRequest({ ...user({ type: "text", text: "x" }), tool_choice: { type: "any" } }), unsupported("tool_choice"))
    assert.throws(() => fromMessagesRequest(user({ type: "image", source: { type: "url", url: "https://x" } })), unsupported("messages.0.content.0.source"))
    assert.throws(() => fromMessagesRequest(user({ type: "document", source: {} })), unsupported("messages.0.content.0.type"))
    assert.throws(() => fromMessagesRequest({ ...user({ type: "text", text: "x" }), tools: [{ type: "web_search_20250305", name: "web_search" }] }), unsupported("tools.0.type"))
  })
})

describe("responses", () => {
  it("translates a Pi reply with reasoning, calls and usage", () => {
    const reply = assistant([
      { type: "thinking", thinking: "plan", thinkingSignature: "sig" },
      { type: "text", text: "Reading." },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } },
    ], { stopReason: "toolUse", responseId: "msg_1", responseModel: "claude-test-1", usage: usage(10, 5, 3, 2) })
    assert.deepEqual(toMessagesResponse(reply), {
      id: "msg_1", type: "message", role: "assistant", model: "claude-test-1",
      content: [
        { type: "thinking", thinking: "plan", signature: "sig" },
        { type: "text", text: "Reading." },
        { type: "tool_use", id: "c1", name: "read", input: { path: "a" } },
      ],
      stop_reason: "tool_use", stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
    })
    assert.equal(toMessagesResponse(assistant([], { stopReason: "length" })).stop_reason, "max_tokens")
    assert.match(String(toMessagesResponse(assistant([])).id), /^msg_/)
  })

  it("turns Pi failures into Messages errors and keeps refusals as replies", () => {
    assert.deepEqual(toMessagesResponse(assistant([], { stopReason: "error", errorMessage: "rate limited" })), { type: "error", error: { type: "api_error", message: "rate limited" } })
    assert.deepEqual(toMessagesResponse(assistant([], { stopReason: "aborted" })), { type: "error", error: { type: "api_error", message: "Request aborted" } })
    assert.equal(toMessagesResponse(assistant([], { stopReason: "error", rawStopReason: "refusal" })).stop_reason, "refusal")
    assert.throws(() => toMessagesResponse(assistant([], { stopReason: "deferred" })), unsupported("deferred"))
  })

  it("translates a Messages reply into a Pi assistant message", () => {
    const out = fromMessagesResponse({
      id: "msg_1", type: "message", role: "assistant", model: "claude-test-1",
      content: [{ type: "text", text: "hi" }, { type: "tool_use", id: "c1", name: "read", input: { path: "a" } }],
      stop_reason: "tool_use", stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
    }, { model: "claude-test", pi: { api: "anthropic-messages", provider: "radius" } })
    assert.deepEqual(withoutTimestamps(out), {
      role: "assistant",
      content: [{ type: "text", text: "hi" }, { type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } }],
      api: "anthropic-messages", provider: "radius", model: "claude-test",
      usage: usage(10, 5, 3, 2),
      stopReason: "toolUse",
      responseModel: "claude-test-1",
      responseId: "msg_1",
      rawStopReason: "tool_use",
      endTurn: false,
    })
    const back = toMessagesResponse(out)
    assert.equal(back.id, "msg_1")
    assert.equal(back.stop_reason, "tool_use")
  })

  it("maps Messages stop reasons and errors", () => {
    const reply = (stop_reason: string) => fromMessagesResponse({ id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })
    assert.equal(reply("max_tokens").stopReason, "length")
    assert.equal(reply("stop_sequence").stopReason, "stop")
    assert.equal(toMessagesResponse(reply("stop_sequence")).stop_reason, "stop_sequence")
    assert.equal(reply("refusal").stopReason, "error")
    assert.equal(toMessagesResponse(reply("refusal")).stop_reason, "refusal")
    assert.throws(() => reply("pause_turn"), unsupported("stop_reason"))
    const error = fromMessagesResponse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })
    assert.equal(error.stopReason, "error")
    assert.equal(error.errorMessage, "Overloaded")
  })
})

// A Pi stream the way pi-ai builds one: one live partial that grows between events.
async function* piStream(): AsyncIterable<PiStreamEvent> {
  const partial = assistant([], { api: "openai-responses", responseId: "resp_1", usage: usage(7) })
  yield { type: "start", partial }
  partial.content.push({ type: "thinking", thinking: "" })
  yield { type: "thinking_start", contentIndex: 0, partial }
  partial.content[0] = { type: "thinking", thinking: "hm" }
  yield { type: "thinking_delta", contentIndex: 0, delta: "hm", partial }
  partial.content[0] = { type: "thinking", thinking: "hm", thinkingSignature: "sig" }
  yield { type: "thinking_end", contentIndex: 0, content: "hm", partial }
  partial.content.push({ type: "text", text: "" })
  yield { type: "text_start", contentIndex: 1, partial }
  partial.content[1] = { type: "text", text: "Hel" }
  yield { type: "text_delta", contentIndex: 1, delta: "Hel", partial }
  // The authoritative end carries text the deltas missed.
  partial.content[1] = { type: "text", text: "Hello" }
  yield { type: "text_end", contentIndex: 1, content: "Hello", partial }
  partial.content.push({ type: "toolCall", id: "c1", name: "read", arguments: {} })
  yield { type: "toolcall_start", contentIndex: 2, partial }
  yield { type: "toolcall_delta", contentIndex: 2, delta: "{\"path\":", partial }
  yield { type: "toolcall_delta", contentIndex: 2, delta: "\"a\"}", partial }
  const call = { type: "toolCall" as const, id: "c1", name: "read", arguments: { path: "a" } }
  partial.content[2] = call
  yield { type: "toolcall_end", contentIndex: 2, toolCall: call, partial }
  partial.stopReason = "toolUse"
  partial.usage = usage(7, 9, 1)
  yield { type: "done", reason: "toolUse", message: partial }
}

describe("toMessagesStream", () => {
  it("streams thinking, text and a call, and finishes with the done event", async () => {
    assert.deepEqual(await collect(toMessagesStream(piStream())), [
      { type: "message_start", message: { id: "resp_1", type: "message", role: "assistant", model: "gpt-test", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hel" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" } },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "c1", name: "read", input: {} } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"path\":" } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "\"a\"}" } },
      { type: "content_block_stop", index: 2 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { input_tokens: 7, output_tokens: 9, cache_read_input_tokens: 1 } },
      { type: "message_stop" },
    ])
  })

  it("keeps blocks sequential when Pi interleaves them, and sends what only the end events carry", async () => {
    const partial = assistant([{ type: "text", text: "" }, { type: "toolCall", id: "", name: "", arguments: {} }])
    const call = { type: "toolCall" as const, id: "c9", name: "late", arguments: { q: 1 } }
    const events: PiStreamEvent[] = [
      { type: "start", partial },
      { type: "text_start", contentIndex: 0, partial },
      // No id or name yet: the tool_use block waits for toolcall_end.
      { type: "toolcall_start", contentIndex: 1, partial },
      { type: "text_delta", contentIndex: 0, delta: "a", partial },
      { type: "text_end", contentIndex: 0, content: "a", partial },
      { type: "toolcall_end", contentIndex: 1, toolCall: call, partial },
      { type: "done", reason: "stop", message: assistant([{ type: "text", text: "a" }, call, { type: "text", text: "unannounced" }]) },
    ]
    const out = await collect(toMessagesStream(from(events)))
    assert.deepEqual(out.slice(1, -2), [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "a" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "c9", name: "late", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"q\":1}" } },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "unannounced" } },
      { type: "content_block_stop", index: 2 },
    ])
  })

  it("buffers a later block until the earlier one ends", async () => {
    const partial = assistant([{ type: "text", text: "" }, { type: "text", text: "" }])
    const events: PiStreamEvent[] = [
      { type: "start", partial },
      { type: "text_start", contentIndex: 0, partial },
      { type: "text_start", contentIndex: 1, partial },
      { type: "text_delta", contentIndex: 1, delta: "second", partial },
      { type: "text_delta", contentIndex: 0, delta: "first", partial },
      { type: "text_end", contentIndex: 1, content: "second", partial },
      { type: "text_end", contentIndex: 0, content: "first", partial },
      { type: "done", reason: "stop", message: assistant([{ type: "text", text: "first" }, { type: "text", text: "second" }]) },
    ]
    const texts = (await collect(toMessagesStream(from(events))))
      .filter(event => event.type === "content_block_delta")
      .map(event => [event.index, (event.delta as Payload).text])
    assert.deepEqual(texts, [[0, "first"], [1, "second"]])
  })

  it("drains interleaved buffered blocks across queue compaction and reset and scales linearly to 3,000 blocks", async () => {
    // 1. Compaction while a head lane stays open, full reset when drained, then more interleaved blocks.
    const partial = assistant([])
    const events: PiStreamEvent[] = [{ type: "start", partial }]
    for (let i = 0; i < 70; i++) {
      partial.content.push({ type: "text", text: `b_${i}` })
      events.push(
        { type: "text_start", contentIndex: i, partial },
        { type: "text_delta", contentIndex: i, delta: `b_${i}`, partial },
      )
    }
    // Block 70 stays open while 71..74 finish first.
    partial.content.push({ type: "text", text: "head_70" })
    events.push({ type: "text_start", contentIndex: 70, partial })
    for (let i = 0; i < 70; i++) {
      events.push({ type: "text_end", contentIndex: i, content: `b_${i}`, partial })
    }
    for (let i = 71; i <= 74; i++) {
      partial.content.push({ type: "text", text: `buf_${i}` })
      events.push(
        { type: "text_start", contentIndex: i, partial },
        { type: "text_delta", contentIndex: i, delta: `buf_${i}`, partial },
        { type: "text_end", contentIndex: i, content: `buf_${i}`, partial },
      )
    }
    events.push(
      { type: "text_delta", contentIndex: 70, delta: "head_70", partial },
      { type: "text_end", contentIndex: 70, content: "head_70", partial },
    )
    // Post-reset wave with an unready tool call at 75 blocking text at 76.
    const lateCall = { type: "toolCall" as const, id: "c_75", name: "late", arguments: { ok: true } }
    partial.content.push({ type: "toolCall", id: "", name: "", arguments: {} }, { type: "text", text: "after_reset" })
    events.push(
      { type: "toolcall_start", contentIndex: 75, partial },
      { type: "text_start", contentIndex: 76, partial },
      { type: "text_delta", contentIndex: 76, delta: "after_reset", partial },
      { type: "text_end", contentIndex: 76, content: "after_reset", partial },
      { type: "toolcall_end", contentIndex: 75, toolCall: lateCall, partial },
      { type: "done", reason: "stop", message: assistant([...partial.content.slice(0, 75), lateCall, { type: "text", text: "after_reset" }]) },
    )
    const out = await collect(toMessagesStream(from(events)))
    const starts = out.filter(event => event.type === "content_block_start")
    const stops = out.filter(event => event.type === "content_block_stop")
    assert.equal(starts.length, 77)
    assert.equal(stops.length, 77)
    assert.equal(starts[75]?.index, 75)
    assert.equal(isRecord(starts[75]?.content_block) ? starts[75].content_block.id : undefined, "c_75")
    let lastDelta: Payload | undefined
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i]?.type === "content_block_delta") {
        lastDelta = out[i]
        break
      }
    }
    assert.equal(lastDelta?.index, 76)
    assert.equal(isRecord(lastDelta?.delta) ? lastDelta.delta.text : undefined, "after_reset")

    // 2. Linear scaling across 3,000 buffered blocks behind block 0.
    const count = 3000
    const bigPartial = assistant([])
    const bigEvents: PiStreamEvent[] = [{ type: "start", partial: bigPartial }]
    for (let i = 0; i < count; i++) {
      bigPartial.content.push({ type: "text", text: `m_${i}` })
      bigEvents.push({ type: "text_start", contentIndex: i, partial: bigPartial })
    }
    for (let i = count - 1; i >= 0; i--) {
      bigEvents.push(
        { type: "text_delta", contentIndex: i, delta: `m_${i}`, partial: bigPartial },
        { type: "text_end", contentIndex: i, content: `m_${i}`, partial: bigPartial },
      )
    }
    bigEvents.push({ type: "done", reason: "stop", message: assistant(bigPartial.content) })
    const t0 = performance.now()
    const bigOut = await collect(toMessagesStream(from(bigEvents)))
    const elapsedMs = performance.now() - t0
    const bigStarts = bigOut.filter(event => event.type === "content_block_start")
    assert.equal(bigStarts.length, count)
    assert.equal(bigStarts[0]?.index, 0)
    assert.equal(bigStarts[count - 1]?.index, count - 1)
    assert.equal(elapsedMs < 2000, true, `3,000 buffered Pi blocks took ${elapsedMs.toFixed(1)}ms`)
  })

  it("reports an end event that contradicts what was streamed", async () => {
    const partial = assistant([{ type: "text", text: "" }])
    const events: PiStreamEvent[] = [
      { type: "start", partial },
      { type: "text_start", contentIndex: 0, partial },
      { type: "text_delta", contentIndex: 0, delta: "abc", partial },
      { type: "text_end", contentIndex: 0, content: "xyz", partial },
      { type: "done", reason: "stop", message: assistant([{ type: "text", text: "xyz" }]) },
    ]
    const paths: string[] = []
    await collect(toMessagesStream(from(events), { onDropped: path => paths.push(path) }))
    assert.deepEqual(paths, ["content.0.text"])
  })

  it("skips sameJson parsing when onDropped is unset and still reports dropped tool arguments when set", async () => {
    const buildEvents = (delta: string, args: Record<string, number>): PiStreamEvent[] => {
      const partial = assistant([{ type: "toolCall", id: "c1", name: "write", arguments: {} }])
      const call: { type: "toolCall", id: string, name: string, arguments: Record<string, number> } = { type: "toolCall", id: "c1", name: "write", arguments: args }
      return [
        { type: "start", partial },
        { type: "toolcall_start", contentIndex: 0, partial },
        { type: "toolcall_delta", contentIndex: 0, delta, partial },
        { type: "toolcall_end", contentIndex: 0, toolCall: call, partial },
        { type: "done", reason: "toolUse", message: assistant([call], { stopReason: "toolUse" }) },
      ]
    }
    const origParse = JSON.parse
    let parseCalls = 0
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls++
      return origParse(...args)
    })
    try {
      await collect(toMessagesStream(from(buildEvents('{"a": 1}', { a: 1 }))))
      assert.equal(parseCalls, 0)

      const samePaths: string[] = []
      await collect(toMessagesStream(from(buildEvents('{ "a" : 1 }', { a: 1 })), { onDropped: path => samePaths.push(path) }))
      assert.deepEqual(samePaths, [])
      assert.equal(parseCalls, 1)

      const diffPaths: string[] = []
      await collect(toMessagesStream(from(buildEvents('{"a":1}', { a: 2 })), { onDropped: path => diffPaths.push(path) }))
      assert.deepEqual(diffPaths, ["content.0.arguments"])
      assert.equal(parseCalls, 2)
    } finally {
      JSON.parse = origParse
    }
  })

  it("ends with a Messages error on failure, abort or a cut stream", async () => {
    const failed = assistant([], { stopReason: "error", errorMessage: "quota" })
    assert.deepEqual(await collect(toMessagesStream(from<PiStreamEvent>([{ type: "error", reason: "error", error: failed }]))), [{ type: "error", error: { type: "api_error", message: "quota" } }])
    const partial = assistant([])
    const aborted = await collect(toMessagesStream(from<PiStreamEvent>([{ type: "start", partial }, { type: "error", reason: "aborted", error: assistant([], { stopReason: "aborted" }) }])))
    assert.deepEqual(aborted.at(-1), { type: "error", error: { type: "api_error", message: "Request aborted" } })
    const cut = await collect(toMessagesStream(from<PiStreamEvent>([{ type: "start", partial }])))
    assert.deepEqual(cut.at(-1), { type: "error", error: { type: "api_error", message: "Pi stream ended before done" } })
    const refusal = await collect(toMessagesStream(from<PiStreamEvent>([{ type: "start", partial }, { type: "error", reason: "error", error: assistant([], { stopReason: "error", rawStopReason: "refusal" }) }])))
    assert.deepEqual(refusal.at(-2), { type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null }, usage: { input_tokens: 0, output_tokens: 0 } })
    await assert.rejects(collect(toMessagesStream(from<PiStreamEvent>([{ type: "text_start", contentIndex: 0, partial }]))), /before start/)
    await assert.rejects(collect(toMessagesStream(from<PiStreamEvent>([{ type: "start", partial }, { type: "done", reason: "deferred", message: partial }]))), unsupported("done.reason"))
  })
})

const messagesEvents = (): Payload[] => [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-test-1", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 4 } } },
  { type: "ping" },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi" } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "c1", name: "read", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"path\": \"/tm" } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "p\", \"lines\": [1, 2" } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "], \"deep\": tr" } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "ue}" } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } },
  { type: "message_stop" },
]

describe("fromMessagesStream", () => {
  it("streams Pi events with partial arguments and a final done", async () => {
    const out = await snapshots(fromMessagesStream(from(messagesEvents()), { model: "claude-test" }))
    assert.deepEqual(out.map(event => [event.type, event.contentIndex ?? null, event.delta ?? event.content ?? null]), [
      ["start", null, null],
      ["thinking_start", 0, null],
      ["thinking_delta", 0, "plan"],
      ["thinking_end", 0, "plan"],
      ["text_start", 1, null],
      ["text_delta", 1, "Hi"],
      ["text_end", 1, "Hi"],
      ["toolcall_start", 2, null],
      ["toolcall_delta", 2, "{\"path\": \"/tm"],
      ["toolcall_delta", 2, "p\", \"lines\": [1, 2"],
      ["toolcall_delta", 2, "], \"deep\": tr"],
      ["toolcall_delta", 2, "ue}"],
      ["toolcall_end", 2, null],
      ["done", null, null],
    ])
    const args = (index: number) => ((out[index]!.partial as Payload).content as Payload[])[2]!.arguments
    assert.deepEqual(args(8), { path: "/tm" })
    assert.deepEqual(args(9), { path: "/tmp", lines: [1, 2] })
    assert.deepEqual(args(10), { path: "/tmp", lines: [1, 2] })
    assert.deepEqual(out[12]!.toolCall, { type: "toolCall", id: "c1", name: "read", arguments: { path: "/tmp", lines: [1, 2], deep: true } })
    const done = out.at(-1)!
    assert.equal(done.reason, "toolUse")
    assert.deepEqual(withoutTimestamps(done.message), {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan", thinkingSignature: "sig" },
        { type: "text", text: "Hi" },
        { type: "toolCall", id: "c1", name: "read", arguments: { path: "/tmp", lines: [1, 2], deep: true } },
      ],
      api: "anthropic-messages", provider: "anthropic", model: "claude-test",
      usage: usage(12, 20, 4),
      stopReason: "toolUse",
      responseModel: "claude-test-1",
      responseId: "msg_1",
      rawStopReason: "tool_use",
      endTurn: false,
    })
  })

  it("round-trips through toMessagesStream", async () => {
    const back = await collect(toMessagesStream(fromMessagesStream(from(messagesEvents()))))
    const expected = messagesEvents().filter(event => event.type !== "ping")
    // message_delta carries the complete usage, not only the output tokens.
    expected[expected.length - 2] = { ...expected.at(-2)!, usage: { input_tokens: 12, output_tokens: 20, cache_read_input_tokens: 4 } }
    assert.deepEqual(back, expected)
  })

  it("marks bad arguments, refusals, errors and cut streams", async () => {
    const start = messagesEvents()[0]!
    const bad = await collect(fromMessagesStream(from([
      start,
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: "n", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "[1" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ])))
    const call = bad.find(event => event.type === "toolcall_end")!.toolCall as Payload
    assert.deepEqual(call.arguments, {})
    assert.match(String(call.argumentsError), /\[1/)
    const refusal = bad.at(-1)!
    assert.equal(refusal.type, "error")
    assert.equal(refusal.reason, "error")
    assert.equal((refusal.error as Payload).rawStopReason, "refusal")

    const failed = await collect(fromMessagesStream(from([start, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }])))
    assert.equal(failed.at(-1)!.type, "error")
    assert.equal((failed.at(-1)!.error as Payload).errorMessage, "Overloaded")

    const early = await collect(fromMessagesStream(from([{ type: "error", error: { type: "api_error", message: "down" } }]), { pi: { api: "pi-messages", provider: "radius" } }))
    assert.deepEqual(withoutTimestamps(early), [{ type: "error", reason: "error", error: { role: "assistant", content: [], api: "pi-messages", provider: "radius", model: "", usage: usage(), stopReason: "error", errorMessage: "down" } }])

    const cut = await collect(fromMessagesStream(from([start])))
    assert.equal((cut.at(-1)!.error as Payload).errorMessage, "Messages stream ended before message_stop")
  })

  it("reports dropped deltas and rejects server tool blocks", async () => {
    const start = messagesEvents()[0]!
    const paths: string[] = []
    await collect(fromMessagesStream(from([
      start,
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: {} } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "stop_sequence", stop_sequence: "END" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]), { onDropped: path => paths.push(path) }))
    assert.deepEqual(paths, ["content_block_delta.delta.citation", "message_delta.delta.stop_sequence"])
    await assert.rejects(collect(fromMessagesStream(from([start, { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "s", name: "web_search", input: {} } }]))), unsupported("content_block.type"))
    await assert.rejects(collect(fromMessagesStream(from([{ type: "content_block_stop", index: 0 }]))), /before message_start/)
  })
})

it("never replays a Pi tool call marked with invalid arguments", () => {
  const block = { type: "toolCall" as const, id: "bad", name: "test", arguments: {}, argumentsError: "invalid" }
  assert.throws(() => toMessagesResponse(assistant([block])), unsupported("content.0.argumentsError"))
})

describe("incremental partial arguments and batched Pi streams", () => {
  it("parses incremental deltas across escapes, cuts and caches unchanged reads", async () => {
    const parser = new PartialArguments()
    assert.deepEqual(parser.parse(), {})
    parser.push("{\"p\":\"a\\")
    assert.deepEqual(parser.parse(), { p: "a" })
    parser.push("\"b\",\"n\":")
    assert.deepEqual(parser.parse(), { p: "a\"b" })
    const cached = parser.parse()
    assert.equal(parser.parse(), cached)
    parser.push(" ")
    assert.deepEqual(parser.parse(), { p: "a\"b" })
    parser.push("42,\"k")
    assert.deepEqual(parser.parse(), { p: "a\"b", n: 42 })
    parser.push("\":[1,2]}")
    assert.deepEqual(parser.parse(), { p: "a\"b", n: 42, k: [1, 2] })

    const large = JSON.stringify({ path: "/tmp/out.ts", body: "a".repeat(50_000) })
    const step = Math.ceil(large.length / 1000)
    const events: Payload[] = [
      messagesEvents()[0]!,
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c1", name: "write", input: {} } },
    ]
    for (let i = 0; i < large.length; i += step) {
      events.push({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: large.slice(i, i + step) } })
    }
    events.push(
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 100 } },
      { type: "message_stop" },
    )
    const out = await collect(fromMessagesStream(from(events)))
    const end = out.find(event => event.type === "toolcall_end")!.toolCall as Payload
    assert.deepEqual(end.arguments, { path: "/tmp/out.ts", body: "a".repeat(50_000) })
    assert.equal(Object.getOwnPropertyDescriptor(end, "arguments")?.get, undefined)
  })

  it("matches reference partial parsing at every character prefix and avoids SyntaxErrors on key deltas", () => {
    const referenceParse = (source: string): Record<string, unknown> => {
      const stack: string[] = []
      let cut = 0
      let inString = false
      let escaped = false
      let lastNonWs = 0
      for (let i = 0; i < source.length; i++) {
        const code = source.charCodeAt(i)
        if (inString) {
          if (escaped) escaped = false
          else if (code === 92) escaped = true
          else if (code === 34) inString = false
          continue
        }
        if (code === 34) {
          inString = true
          lastNonWs = 34
        } else if (code === 123 || code === 91) {
          stack.push(code === 123 ? "}" : "]")
          cut = i + 1
          lastNonWs = code
        } else if (code === 125 || code === 93) {
          stack.pop()
          cut = i + 1
          lastNonWs = code
        } else if (code === 44) {
          cut = i
          lastNonWs = 44
        } else if (code > 32) {
          lastNonWs = code
        }
      }
      let suffix = ""
      for (let i = stack.length - 1; i >= 0; i--) suffix += stack[i]!
      if (inString || (lastNonWs !== 44 && lastNonWs !== 58)) {
        const whole = inString ? (escaped ? source.slice(0, -1) : source) + "\"" : source
        try {
          const val: unknown = JSON.parse(whole + suffix)
          if (val !== null && typeof val === "object" && !Array.isArray(val)) return { ...val }
        } catch {
          // Fall through to cut.
        }
      }
      try {
        const val: unknown = JSON.parse(source.slice(0, cut) + suffix)
        if (val !== null && typeof val === "object" && !Array.isArray(val)) return { ...val }
      } catch {
        // Fallback.
      }
      return {}
    }

    const payloads = [
      '{"a":"v","nested":{"k\\"1\\\\2":"x\\"y\\\\z","":[1,{"inner_key":"val","arr":["s1","s2"]}]},"flag":true,"n":-42.5,"nil":null}',
      '{  "ws_key"  :  {  "k:with,braces{}[]"  :  "ok" ,  "empty" : "" } ,  "list" : [ { "a" : 1 } , { "b" : "two" } ] }',
      '{"only_empty_key":""}',
    ]
    for (const payload of payloads) {
      const parser = new PartialArguments()
      for (let i = 0; i < payload.length; i++) {
        parser.push(payload[i]!)
        assert.deepEqual(parser.parse(), referenceParse(payload.slice(0, i + 1)), `mismatch at index ${i}: ${payload.slice(0, i + 1)}`)
      }
    }

    const keyParser = new PartialArguments()
    keyParser.push(`{"blob":"${"x".repeat(50_000)}",`)
    assert.deepEqual(keyParser.parse(), { blob: "x".repeat(50_000) })

    const origParse = JSON.parse
    let syntaxErrors = 0
    let parseCalls = 0
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls++
      try {
        return origParse(...args)
      } catch (error) {
        if (error instanceof SyntaxError) syntaxErrors++
        throw error
      }
    })
    try {
      const keySegment = '"very_long_escaped_\\"key\\\\_name_with_many_characters"  :'
      for (const ch of keySegment) {
        keyParser.push(ch)
        assert.equal(keyParser.parse().blob, "x".repeat(50_000))
      }
      assert.equal(syntaxErrors, 0)
      assert.equal(parseCalls, 0)
    } finally {
      JSON.parse = origParse
    }
    keyParser.push('"done"}')
    assert.equal(keyParser.source.endsWith('"done"}'), true)
    assert.deepEqual(keyParser.parse(), {
      blob: "x".repeat(50_000),
      'very_long_escaped_"key\\_name_with_many_characters': "done",
    })
  })

  it("preserves exact parity across escapes, unicode splits, control chars, __proto__, empty keys, random chunks, immutability, and 20k deltas", () => {
    const referenceParse = (source: string): Record<string, unknown> => {
      const stack: string[] = []
      let cut = 0
      let inString = false
      let escaped = false
      let lastNonWs = 0
      for (let i = 0; i < source.length; i++) {
        const code = source.charCodeAt(i)
        if (inString) {
          if (escaped) escaped = false
          else if (code === 92) escaped = true
          else if (code === 34) inString = false
          continue
        }
        if (code === 34) {
          inString = true
          lastNonWs = 34
        } else if (code === 123 || code === 91) {
          stack.push(code === 123 ? "}" : "]")
          cut = i + 1
          lastNonWs = code
        } else if (code === 125 || code === 93) {
          stack.pop()
          cut = i + 1
          lastNonWs = code
        } else if (code === 44) {
          cut = i
          lastNonWs = 44
        } else if (code > 32) {
          lastNonWs = code
        }
      }
      let suffix = ""
      for (let i = stack.length - 1; i >= 0; i--) suffix += stack[i]!
      if (inString || (lastNonWs !== 44 && lastNonWs !== 58)) {
        const whole = inString ? (escaped ? source.slice(0, -1) : source) + "\"" : source
        try {
          const val: unknown = JSON.parse(whole + suffix)
          if (val !== null && typeof val === "object" && !Array.isArray(val)) return { ...val }
        } catch {
          // Fall through to cut.
        }
      }
      try {
        const val: unknown = JSON.parse(source.slice(0, cut) + suffix)
        if (val !== null && typeof val === "object" && !Array.isArray(val)) return { ...val }
      } catch {
        // Fallback.
      }
      return {}
    }

    const payloads = [
      // All JSON escape forms including \uXXXX and surrogate pair \ud83d\ude80
      '{"esc":"q:\\" bs:\\\\ sl:\\/ b:\\b f:\\f n:\\n r:\\r t:\\t u:\\u0041 rocket:\\ud83d\\ude80 end"}',
      // Nested objects and arrays transitioning across multiple live strings
      '{"outer":{"arr":["first\\nline",{"inner":"val\\\\\\u007a\\ud83d\\ude80","empty":""},"third"],"next":"after"},"tail":"done"}',
      // __proto__ at root, nested inside object, and as parent container
      '{"__proto__":"root_val\\n2","nested":{"__proto__":"inner_val"},"ok":"yes"}',
      '{"__proto__":{"child":"inside_proto\\tvalue"},"after":"still_ok"}',
      // Empty keys at root and nested
      '{"":"root_empty","nested":{"":"nested_empty\\u0021"},"x":"y"}',
      // Duplicate key overwriting an earlier string
      '{"dup":"first","other":1,"dup":"second\\nupdated"}',
      // Invalid escape \q and unescaped control characters inside strings
      '{"good":"ok","bad_esc":"abc\\qdef","after":"x"}',
      '{"good":"ok","ctrl":"abc\x01def"}',
      '{"good":"ok","raw_nl":"line1\nline2"}',
      // Multiple consecutive backslashes and trailing backslash before quote
      '{"bs":"a\\\\\\\\b\\\\\\"c\\\\"}',
    ]

    // 1. Char-by-char parity on every payload
    for (const payload of payloads) {
      const parser = new PartialArguments()
      for (let i = 0; i < payload.length; i++) {
        parser.push(payload[i]!)
        const actual = parser.parse()
        const expected = referenceParse(payload.slice(0, i + 1))
        assert.deepEqual(actual, expected, `char-by-char mismatch at ${i} for ${JSON.stringify(payload.slice(0, i + 1))}`)
      }
    }

    // 2. Deterministic random-chunk-size parity across all payloads
    let seed = 0x1234_5678
    const nextRand = (max: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return (seed % max) + 1
    }
    for (let trial = 0; trial < 5; trial++) {
      for (const payload of payloads) {
        const parser = new PartialArguments()
        let pos = 0
        while (pos < payload.length) {
          const step = nextRand(7)
          const end = Math.min(payload.length, pos + step)
          parser.push(payload.slice(pos, end))
          pos = end
          assert.deepEqual(parser.parse(), referenceParse(payload.slice(0, pos)), `chunk mismatch trial ${trial} pos ${pos}`)
        }
      }
    }

    // 3. Explicit \uXXXX split at every byte position and surrogate pair split across deltas
    for (let split = 1; split < 6; split++) {
      const parser = new PartialArguments()
      const prefix = '{"u":"pre'
      const esc = "\\u0041"
      parser.push(prefix)
      assert.deepEqual(parser.parse(), { u: "pre" })
      parser.push(esc.slice(0, split))
      assert.deepEqual(parser.parse(), referenceParse(prefix + esc.slice(0, split)))
      parser.push(esc.slice(split))
      assert.deepEqual(parser.parse(), { u: "preA" })
      parser.push('post"}')
      assert.deepEqual(parser.parse(), { u: "preApost" })
    }
    {
      const parser = new PartialArguments()
      parser.push('{"e":"hi ')
      assert.deepEqual(parser.parse(), { e: "hi " })
      parser.push("\\ud83d")
      assert.deepEqual(parser.parse(), { e: "hi \uD83D" })
      parser.push("\\ude80")
      assert.deepEqual(parser.parse(), { e: "hi 🚀" })
      parser.push('!"}')
      assert.deepEqual(parser.parse(), { e: "hi 🚀!" })
    }

    // 4. Batched multi-push before parse() with split escapes
    {
      const parser = new PartialArguments()
      parser.push('{"k":"start')
      assert.deepEqual(parser.parse(), { k: "start" })
      parser.push("\\")
      parser.push("u00")
      parser.push("42")
      parser.push("\\nend")
      assert.deepEqual(parser.parse(), { k: "startB\nend" })
    }

    // 5. __proto__ safety (no prototype pollution, own data property preserved)
    {
      const parser = new PartialArguments()
      parser.push('{"__proto__":"a')
      const s1 = parser.parse()
      parser.push('b"}')
      const s2 = parser.parse()
      assert.equal(Object.hasOwn(s1, "__proto__"), true)
      assert.equal(Object.hasOwn(s2, "__proto__"), true)
      assert.equal(Object.getOwnPropertyDescriptor(s1, "__proto__")?.value, "a")
      assert.equal(Object.getOwnPropertyDescriptor(s2, "__proto__")?.value, "ab")
      assert.equal(Object.getPrototypeOf(s1), Object.prototype)
      assert.equal(Object.getPrototypeOf(s2), Object.prototype)
    }

    // 6. Snapshot immutability (earlier snapshots not mutated by later deltas, unchanged reads cached)
    {
      const parser = new PartialArguments()
      parser.push('{"nested":{"arr":["keep","v1')
      const snap1 = parser.parse()
      assert.equal(parser.parse(), snap1)
      parser.push('_v2')
      const snap2 = parser.parse()
      assert.notEqual(snap2, snap1)
      assert.deepEqual(snap1, { nested: { arr: ["keep", "v1"] } })
      assert.deepEqual(snap2, { nested: { arr: ["keep", "v1_v2"] } })
      // Mutating snap2 leaf must not corrupt subsequent delta updates or earlier snapshots.
      snap2.nested.arr[1] = "tampered"
      parser.push('_v3')
      const snap3 = parser.parse()
      // Unchanged read returns exact cached reference.
      assert.equal(parser.parse(), snap3)
      assert.deepEqual(snap1, { nested: { arr: ["keep", "v1"] } })
      assert.deepEqual(snap3, { nested: { arr: ["keep", "v1_v2_v3"] } })
      // Even replacing an intermediate container on the returned snapshot falls back cleanly.
      const broken: Payload = snap3
      broken.nested = "corrupted"
      parser.push('_v4"]}}')
      assert.deepEqual(parser.parse(), { nested: { arr: ["keep", "v1_v2_v3_v4"] } })
      assert.equal(parser.source, '{"nested":{"arr":["keep","v1_v2_v3_v4"]}}')
    }

    {
      const parser = new PartialArguments()
      parser.push('{"path":"a","meta":{"count":1},"content":"x')
      for (const delta of ["y", "z"]) {
        const snapshot = parser.parse()
        snapshot.path = "b"
        assert.deepEqual(snapshot.meta, { count: 1 })
        snapshot.meta.count = 2
        parser.push(delta)
      }
      assert.deepEqual(parser.parse(), { path: "a", meta: { count: 1 }, content: "xyz" })
    }

    // 7. 20,000-delta linear scaling test with zero JSON.parse calls during live string streaming
    {
      const parser = new PartialArguments()
      parser.push('{"path":"out.ts","content":"')
      assert.deepEqual(parser.parse(), { path: "out.ts", content: "" })

      const origParse = JSON.parse
      let parseCalls = 0
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        parseCalls++
        return origParse(...args)
      })
      const t0 = performance.now()
      try {
        for (let i = 0; i < 20_000; i++) {
          parser.push("line_content_0123456789\\n")
          const cur = parser.parse()
          if (i === 19_999) assert.equal(cur.path, "out.ts")
        }
      } finally {
        JSON.parse = origParse
      }
      const elapsedMs = performance.now() - t0
      assert.equal(parseCalls, 0)
      assert.equal(parser.parse().content, "line_content_0123456789\n".repeat(20_000))
      assert.equal(elapsedMs < 2000, true, `20k deltas took ${elapsedMs.toFixed(1)}ms`)
    }
  })

  it("streams incremental objects, arrays, numbers, literals, lazy siblings, and malformed fallbacks with exact parity", () => {
    const referenceParse = (source: string): Record<string, unknown> => {
      const stack: string[] = []
      let cut = 0
      let inString = false
      let escaped = false
      let lastNonWs = 0
      for (let i = 0; i < source.length; i++) {
        const code = source.charCodeAt(i)
        if (inString) {
          if (escaped) escaped = false
          else if (code === 92) escaped = true
          else if (code === 34) inString = false
          continue
        }
        if (code === 34) {
          inString = true
          lastNonWs = 34
        } else if (code === 123 || code === 91) {
          stack.push(code === 123 ? "}" : "]")
          cut = i + 1
          lastNonWs = code
        } else if (code === 125 || code === 93) {
          stack.pop()
          cut = i + 1
          lastNonWs = code
        } else if (code === 44) {
          cut = i
          lastNonWs = 44
        } else if (code > 32) {
          lastNonWs = code
        }
      }
      let suffix = ""
      for (let i = stack.length - 1; i >= 0; i--) suffix += stack[i]!
      if (inString || (lastNonWs !== 44 && lastNonWs !== 58)) {
        const whole = inString ? (escaped ? source.slice(0, -1) : source) + "\"" : source
        try {
          const val: unknown = JSON.parse(whole + suffix)
          if (val !== null && typeof val === "object" && !Array.isArray(val)) return { ...val }
        } catch {
          // Fall through to cut.
        }
      }
      try {
        const val: unknown = JSON.parse(source.slice(0, cut) + suffix)
        if (val !== null && typeof val === "object" && !Array.isArray(val)) return { ...val }
      } catch {
        // Fallback.
      }
      return {}
    }

    const payloads = [
      // Numbers: -0, ints, decimals, exponents, signs
      '{"nz":-0,"z":0,"neg":-42.5,"exp1":1e5,"exp2":1E+5,"exp3":-3.25e-2,"arr":[-0,1.5,2e3]}',
      // Booleans and null, plus partial literal transitions
      '{"t":true,"f":false,"n":null,"flags":[true,false,null,{"ok":true}]}',
      // Arrays of objects (edits pattern) and nested arrays
      '{"edits":[{"file":"a.ts","old":"x","next":"y"},{"file":"b.ts","old":"\\u0041","next":"\\ud83d\\ude80"}],"matrix":[[1,2],[3,4]]}',
      // Duplicate key overwritten by incomplete numbers/strings/objects
      '{"dup":"first","dup":12.5e+1,"dup":"sec\\u0041nd"}',
      '{"dup":{"old":1},"dup":{"fresh":[true,false]}}',
      // __proto__ with object and array values
      '{"__proto__":{"a":[1,2]},"__proto__":[3,4],"ok":true}',
      // Malformed JSON cases that must delegate to fallback identically
      '{"a":1,}',
      '{"a":[1,2,]}',
      '{"a":01}',
      '{"a":-01}',
      '{"a":1. }',
      '{"a":1e }',
      '{"a":truex}',
      '{"a":"\\u00g"}',
      '{"a":1} trailing',
      '[1,2,3]',
      '{unquoted:1}',
    ]

    // 1. Char-by-char strict parity (catches -0 vs +0 and exact structure)
    for (const payload of payloads) {
      const parser = new PartialArguments()
      for (let i = 0; i < payload.length; i++) {
        parser.push(payload[i]!)
        const actual = parser.parse()
        const expected = referenceParse(payload.slice(0, i + 1))
        assert.deepStrictEqual(actual, expected, `strict char-by-char mismatch at ${i} for ${JSON.stringify(payload.slice(0, i + 1))}`)
      }
    }

    // 2. Random-chunk strict parity
    let seed = 0x9e37_79b9
    const nextRand = (max: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return (seed % max) + 1
    }
    for (let trial = 0; trial < 4; trial++) {
      for (const payload of payloads) {
        const parser = new PartialArguments()
        let pos = 0
        while (pos < payload.length) {
          const end = Math.min(payload.length, pos + nextRand(6))
          parser.push(payload.slice(pos, end))
          pos = end
          assert.deepStrictEqual(parser.parse(), referenceParse(payload.slice(0, pos)), `chunk mismatch trial ${trial} pos ${pos}`)
        }
      }
    }

    // 3. Explicit partial number & literal states (1., 1e, 1e-, -, tru, nul)
    {
      const parser = new PartialArguments()
      parser.push('{"ok":1,"n":-')
      assert.deepStrictEqual(parser.parse(), { ok: 1 })
      parser.push('0')
      const negZeroSnap = parser.parse()
      assert.deepStrictEqual(negZeroSnap, { ok: 1, n: -0 })
      assert.equal(Object.is(negZeroSnap.n, -0), true)
      parser.push('.')
      assert.deepStrictEqual(parser.parse(), { ok: 1 })
      parser.push('5e')
      assert.deepStrictEqual(parser.parse(), { ok: 1 })
      parser.push('-')
      assert.deepStrictEqual(parser.parse(), { ok: 1 })
      parser.push('2,"b":tru')
      assert.deepStrictEqual(parser.parse(), { ok: 1, n: -0.005 })
      parser.push('e,"c":nul')
      assert.deepStrictEqual(parser.parse(), { ok: 1, n: -0.005, b: true })
      parser.push('l}')
      assert.deepStrictEqual(parser.parse(), { ok: 1, n: -0.005, b: true, c: null })
    }

    // 4. Zero JSON.parse calls across complex valid payloads + large sibling with 2k deltas
    {
      const bigSibling: Record<string, { idx: number, tags: string[] }> = {}
      for (let i = 0; i < 400; i++) bigSibling[`k_${i}`] = { idx: i, tags: ["a", "b"] }
      const parser = new PartialArguments()
      const origParse = JSON.parse
      let parseCalls = 0
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        parseCalls++
        return origParse(...args)
      })
      try {
        parser.push(`{"big":${JSON.stringify(bigSibling)},"edits":[{"a":1,"b":true,"c":null,"d":-0}],"content":"`)
        const snap0 = parser.parse()
        assert.equal(parser.parse(), snap0)
        for (let i = 0; i < 2000; i++) {
          parser.push(`seg_${i}\\n`)
          const cur = parser.parse()
          if (i === 1000) {
            // Mutate sibling on snapshot 1000; must not leak to later snapshots or structuredClone.
            const cloned = structuredClone(cur)
            assert.deepStrictEqual(cloned, cur)
            if (isRecord(cur.big)) {
              cur.big.k_0 = "tampered"
            }
          }
        }
        parser.push('"}')
        const final = parser.parse()
        assert.equal(parseCalls, 0)
        assert.deepStrictEqual(final.big, bigSibling)
        assert.deepStrictEqual(final.edits, [{ a: 1, b: true, c: null, d: -0 }])
        assert.equal(Array.isArray(final.edits) && Object.getOwnPropertyDescriptor(final.edits, 0)?.get === undefined, true)
      } finally {
        JSON.parse = origParse
      }
    }

    // 5. Lazy sibling isolation: deferred read of older snapshot after open array grows, plus direct overwrite & structuredClone
    {
      const parser = new PartialArguments()
      parser.push('{"meta":{"v":1},"edits":[{"id":1},{"id":2')
      const snap1 = parser.parse()
      // Do NOT read snap1.edits or snap1.meta yet! Advance the stream first.
      parser.push('},{"id":3}]}')
      const snap2 = parser.parse()

      // Reading snap1 AFTER snap2 closed must still reflect snap1's exact state.
      assert.deepStrictEqual(structuredClone(snap1), { meta: { v: 1 }, edits: [{ id: 1 }, { id: 2 }] })
      assert.deepStrictEqual(snap1, { meta: { v: 1 }, edits: [{ id: 1 }, { id: 2 }] })
      assert.deepStrictEqual(snap2, { meta: { v: 1 }, edits: [{ id: 1 }, { id: 2 }, { id: 3 }] })

      // Mutating snap1.edits and snap1.meta must not affect snap2.
      if (Array.isArray(snap1.edits)) snap1.edits.push({ id: 999 })
      if (isRecord(snap1.meta)) snap1.meta.v = 99
      assert.deepStrictEqual(snap2, { meta: { v: 1 }, edits: [{ id: 1 }, { id: 2 }, { id: 3 }] })

      // Direct overwrite on a fresh unread lazy property works cleanly.
      const p2 = new PartialArguments()
      p2.push('{"meta":{"v":1},"text":"a')
      const s = p2.parse()
      s.meta = { replaced: true }
      assert.deepStrictEqual(s, { meta: { replaced: true }, text: "a" })
      p2.push('b"}')
      assert.deepStrictEqual(p2.parse(), { meta: { v: 1 }, text: "ab" })
    }

    // 6. __proto__ as object/array stays an own data property without prototype pollution
    {
      const parser = new PartialArguments()
      parser.push('{"__proto__":[1,2')
      const s1 = parser.parse()
      assert.equal(Object.hasOwn(s1, "__proto__"), true)
      assert.equal(Object.getPrototypeOf(s1), Object.prototype)
      assert.equal(Object.getOwnPropertyDescriptor(s1, "__proto__")?.get, undefined)
      assert.deepStrictEqual(Object.getOwnPropertyDescriptor(s1, "__proto__")?.value, [1, 2])
      parser.push(',3]}')
      const s2 = parser.parse()
      assert.equal(Object.hasOwn(s2, "__proto__"), true)
      assert.equal(Object.getOwnPropertyDescriptor(s2, "__proto__")?.get, undefined)
      assert.deepStrictEqual(structuredClone(s2), s2)
      assert.deepStrictEqual(Object.getOwnPropertyDescriptor(s2, "__proto__")?.value, [1, 2, 3])
    }
  })

  it("handles malformed JSON streaming with exact char-by-char parity and linear scaling", () => {
    const referenceParse = (source: string): Record<string, unknown> => {
      const stack: string[] = []
      let cut = 0
      let inString = false
      let escaped = false
      let lastNonWs = 0
      for (let i = 0; i < source.length; i++) {
        const code = source.charCodeAt(i)
        if (inString) {
          if (escaped) escaped = false
          else if (code === 92) escaped = true
          else if (code === 34) inString = false
          continue
        }
        if (code === 34) {
          inString = true
          lastNonWs = 34
        } else if (code === 123 || code === 91) {
          stack.push(code === 123 ? "}" : "]")
          cut = i + 1
          lastNonWs = code
        } else if (code === 125 || code === 93) {
          stack.pop()
          cut = i + 1
          lastNonWs = code
        } else if (code === 44) {
          cut = i
          lastNonWs = 44
        } else if (code > 32) {
          lastNonWs = code
        }
      }
      let suffix = ""
      for (let i = stack.length - 1; i >= 0; i--) suffix += stack[i]!
      if (inString || (lastNonWs !== 44 && lastNonWs !== 58)) {
        const whole = inString ? (escaped ? source.slice(0, -1) : source) + "\"" : source
        try {
          const val: unknown = JSON.parse(whole + suffix)
          if (val !== null && typeof val === "object" && !Array.isArray(val)) return { ...val }
        } catch {
          // Fall through to cut.
        }
      }
      try {
        const val: unknown = JSON.parse(source.slice(0, cut) + suffix)
        if (val !== null && typeof val === "object" && !Array.isArray(val)) return { ...val }
      } catch {
        // Fallback.
      }
      return {}
    }

    const malformedPayloads = [
      // Raw unescaped newline and tab inside strings, with post-error keys
      '{"ok":1,"bad":"line1\nline2","k1":"v1","k2":2}',
      '{"ok":1,"bad":"col1\tcol2","k1":[1,2],"k2":{"x":3}}',
      // Invalid escape \q and invalid \uXXXX (both inline 4-char and split)
      '{"ok":1,"bad":"abc\\qdef","after":"x","more":2}',
      '{"ok":1,"bad":"\\u00g1","after":2}',
      '{"ok":1,"bad":"\\u00"}',
      // Trailing commas in objects and arrays
      '{"a":1,"b":2,}',
      '{"a":[1,2,],"b":3}',
      '{"a":1,,"b":2}',
      // Trailing garbage after completed root object
      '{"a":1} trailing',
      '{"a":1} trailing, more',
      '{"a":1} {"b":2}',
      '{"a":1},',
      '{"a":1}, {"b":2}',
      '{"a":1}}',
      // Malformed number/literal followed by post-error keys
      '{"a":1,"b":1e,"c":2}',
      '{"a":1,"b":01,"c":2}',
      '{"a":1,"b":truex,"c":2}',
      // Non-object root and garbage before any brace
      '[1,2,3], {"a":1}',
      'not_json_at_all,{"a":1}',
    ]

    // 1. Char-by-char strict parity across all malformed payloads
    for (const payload of malformedPayloads) {
      const parser = new PartialArguments()
      for (let i = 0; i < payload.length; i++) {
        parser.push(payload[i]!)
        assert.deepStrictEqual(
          parser.parse(),
          referenceParse(payload.slice(0, i + 1)),
          `malformed char-by-char mismatch at ${i} for ${JSON.stringify(payload.slice(0, i + 1))}`,
        )
      }
      assert.equal(parser.source, payload)
    }

    // 2. Random chunk parity across all malformed payloads
    let seed = 0x51a7_3c11
    const nextRand = (max: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return (seed % max) + 1
    }
    for (let trial = 0; trial < 4; trial++) {
      for (const payload of malformedPayloads) {
        const parser = new PartialArguments()
        let pos = 0
        while (pos < payload.length) {
          const end = Math.min(payload.length, pos + nextRand(7))
          parser.push(payload.slice(pos, end))
          pos = end
          assert.deepStrictEqual(
            parser.parse(),
            referenceParse(payload.slice(0, pos)),
            `malformed chunk mismatch trial ${trial} pos ${pos}`,
          )
        }
        assert.equal(parser.source, payload)
      }
    }

    // 3. Linear scaling on 200 KB malformed string (raw \n) + 5,000 post-error keys with 0 thrown JSON.parse calls
    {
      const parser = new PartialArguments()
      const origParse = JSON.parse
      let parseCalls = 0
      let parseThrows = 0
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        parseCalls++
        try {
          return origParse(...args)
        } catch (error) {
          parseThrows++
          throw error
        }
      })
      const t0 = performance.now()
      try {
        parser.push('{"ok":1,"bad":"start\n')
        assert.deepStrictEqual(parser.parse(), { ok: 1 })
        const callsAtError = parseCalls
        assert.equal(parseThrows, 0)

        const chunk = "x".repeat(100)
        for (let i = 0; i < 2000; i++) {
          parser.push(chunk)
          const snap = parser.parse()
          if (i === 1999) assert.deepStrictEqual(snap, { ok: 1 })
        }
        // Still on the cached valid cut before #errorPos: zero extra JSON.parse calls.
        assert.equal(parseCalls, callsAtError)
        assert.equal(parseThrows, 0)

        parser.push('"')
        assert.deepStrictEqual(parser.parse(), { ok: 1 })
        assert.equal(parseCalls, callsAtError)

        // Post-error keys move #fbCut past #errorPos: must return {} in O(1) with 0 JSON.parse calls.
        for (let i = 0; i < 5000; i++) {
          parser.push(`,"k_${i}":"v_${i}"`)
          const snap = parser.parse()
          if (i === 0 || i === 4999) assert.deepStrictEqual(snap, {})
        }
        parser.push("}")
        assert.deepStrictEqual(parser.parse(), {})
        assert.equal(parseCalls, callsAtError)
        assert.equal(parseThrows, 0)
      } finally {
        JSON.parse = origParse
      }
      const elapsedMs = performance.now() - t0
      assert.equal(parser.source.length > 200_000, true)
      assert.equal(elapsedMs < 2000, true, `200KB malformed + 5k keys took ${elapsedMs.toFixed(1)}ms`)
    }
  })

  it("lazily materializes nested wide objects with immutability, structuredClone, __proto__ safety, and linear scaling", () => {
    const referenceParse = (source: string): Record<string, unknown> => {
      const stack: string[] = []
      let cut = 0
      let inString = false
      let escaped = false
      let lastNonWs = 0
      for (let i = 0; i < source.length; i++) {
        const code = source.charCodeAt(i)
        if (inString) {
          if (escaped) escaped = false
          else if (code === 92) escaped = true
          else if (code === 34) inString = false
          continue
        }
        if (code === 34) {
          inString = true
          lastNonWs = 34
        } else if (code === 123 || code === 91) {
          stack.push(code === 123 ? "}" : "]")
          cut = i + 1
          lastNonWs = code
        } else if (code === 125 || code === 93) {
          stack.pop()
          cut = i + 1
          lastNonWs = code
        } else if (code === 44) {
          cut = i
          lastNonWs = 44
        } else if (code > 32) {
          lastNonWs = code
        }
      }
      let suffix = ""
      for (let i = stack.length - 1; i >= 0; i--) suffix += stack[i]!
      if (inString || (lastNonWs !== 44 && lastNonWs !== 58)) {
        const whole = inString ? (escaped ? source.slice(0, -1) : source) + "\"" : source
        try {
          const val: unknown = JSON.parse(whole + suffix)
          if (val !== null && typeof val === "object" && !Array.isArray(val)) return { ...val }
        } catch {
          // Fall through to cut.
        }
      }
      try {
        const val: unknown = JSON.parse(source.slice(0, cut) + suffix)
        if (val !== null && typeof val === "object" && !Array.isArray(val)) return { ...val }
      } catch {
        // Fallback.
      }
      return {}
    }

    // 1. Char-by-char parity for deep nesting (depth 3-4), nested wide maps, duplicate keys, and nested __proto__
    const nestedPayloads = [
      '{"action":"write","files":{"a.ts":{"v":1,"lines":["x","y"]},"b.ts":{"v":2},"a.ts":{"v":99}}}',
      '{"env":{"NODE_ENV":"prod","PORT":"3000","FLAGS":{"debug":false,"trace":[1,{"deep":"ok"}]}}}',
      '{"l1":{"l2":{"l3":{"l4":"leaf","arr":[{"k":"v"},2]}}}}',
      '{"outer":{"dup":1,"mid":2,"dup":{"v":99},"dup":"final"}}',
      '{"outer":{"__proto__":{"a":[1,2]},"mid":1,"__proto__":{"b":3},"ok":true}}',
    ]
    for (const payload of nestedPayloads) {
      const parser = new PartialArguments()
      for (let i = 0; i < payload.length; i++) {
        parser.push(payload[i]!)
        const actual = parser.parse()
        const expected = referenceParse(payload.slice(0, i + 1))
        assert.deepStrictEqual(actual, expected, `nested char-by-char mismatch at ${i} for ${JSON.stringify(payload.slice(0, i + 1))}`)
        assert.deepStrictEqual(structuredClone(actual), expected)
      }
    }

    // 2. Deferred read of earlier snapshot after duplicate-key overwrite + sibling mutation isolation
    {
      const parser = new PartialArguments()
      parser.push('{"action":"patch","files":{"a.ts":{"v":1},"b.ts":{"v":2')
      const snap1 = parser.parse()
      // files must still be a lazy getter on snap1 before any read.
      assert.equal(typeof Object.getOwnPropertyDescriptor(snap1, "files")?.get, "function")

      // Advance stream: finish b.ts, overwrite a.ts with duplicate key, add c.ts, and close.
      parser.push('},"a.ts":{"v":99},"c.ts":{"v":3}}}')
      const snap2 = parser.parse()

      // Reading snap1 AFTER duplicate-key overwrite must still yield snap1's exact state.
      assert.deepStrictEqual(structuredClone(snap1), {
        action: "patch",
        files: { "a.ts": { v: 1 }, "b.ts": { v: 2 } },
      })
      assert.deepStrictEqual(snap1, {
        action: "patch",
        files: { "a.ts": { v: 1 }, "b.ts": { v: 2 } },
      })
      assert.deepStrictEqual(snap2, {
        action: "patch",
        files: { "a.ts": { v: 99 }, "b.ts": { v: 2 }, "c.ts": { v: 3 } },
      })
      // Key insertion order on duplicate overwrite matches JSON.parse ("a.ts" stays first).
      if (isRecord(snap2.files)) {
        assert.deepStrictEqual(Object.keys(snap2.files), ["a.ts", "b.ts", "c.ts"])
      }

      // Mutating snap1.files and its nested objects must not affect snap2.
      if (isRecord(snap1.files)) {
        if (isRecord(snap1.files["b.ts"])) snap1.files["b.ts"].v = 777
        const mutableFiles: Payload = snap1.files
        mutableFiles["injected.ts"] = { v: 0 }
      }
      assert.deepStrictEqual(snap2, {
        action: "patch",
        files: { "a.ts": { v: 99 }, "b.ts": { v: 2 }, "c.ts": { v: 3 } },
      })
    }

    // 3. __proto__ inside LazyObject stays an own data property at depth 2 and depth 3 without prototype pollution
    {
      const parser = new PartialArguments()
      parser.push('{"outer":{"__proto__":{"inner":"a')
      const s1 = parser.parse()
      const outer1 = s1.outer
      assert.equal(isRecord(outer1), true)
      if (isRecord(outer1)) {
        assert.equal(Object.hasOwn(outer1, "__proto__"), true)
        assert.equal(Object.getPrototypeOf(outer1), Object.prototype)
        assert.equal(Object.getOwnPropertyDescriptor(outer1, "__proto__")?.get, undefined)
        assert.deepStrictEqual(Object.getOwnPropertyDescriptor(outer1, "__proto__")?.value, { inner: "a" })
      }
      assert.deepStrictEqual(structuredClone(s1), s1)

      parser.push('b"},"deep":{"__proto__":[1,2')
      const s2 = parser.parse()
      assert.deepStrictEqual(structuredClone(s2), s2)
      const outer2 = s2.outer
      assert.equal(isRecord(outer2), true)
      if (isRecord(outer2) && isRecord(outer2.deep)) {
        assert.equal(Object.hasOwn(outer2.deep, "__proto__"), true)
        assert.equal(Object.getPrototypeOf(outer2.deep), Object.prototype)
        assert.equal(Object.getOwnPropertyDescriptor(outer2.deep, "__proto__")?.get, undefined)
        assert.deepStrictEqual(Object.getOwnPropertyDescriptor(outer2.deep, "__proto__")?.value, [1, 2])
      }
      parser.push(',3]}}}')
      const s3 = parser.parse()
      assert.deepStrictEqual(structuredClone(s3), s3)
      if (isRecord(s3.outer) && isRecord(s3.outer.deep)) {
        assert.deepStrictEqual(Object.getOwnPropertyDescriptor(s3.outer.deep, "__proto__")?.value, [1, 2, 3])
      }
    }

    // 4. 1,000-key nested wide map linear scaling with 0 JSON.parse calls
    {
      const parser = new PartialArguments()
      const origParse = JSON.parse
      let parseCalls = 0
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        parseCalls++
        return origParse(...args)
      })
      const expectedFiles: Record<string, string> = {}
      const t0 = performance.now()
      try {
        parser.push('{"action":"write","files":{')
        for (let i = 0; i < 1000; i++) {
          const key = `file_${i}.ts`
          const val = `export const n_${i} = ${i}`
          expectedFiles[key] = val
          const prefix = i === 0 ? "" : ","
          parser.push(`${prefix}"${key}":"export const n_${i} = `)
          const mid = parser.parse()
          assert.equal(mid.action, "write")
          assert.equal(typeof Object.getOwnPropertyDescriptor(mid, "files")?.get, "function")
          parser.push(`${i}"`)
          const cur = parser.parse()
          assert.equal(cur.action, "write")
        }
        parser.push("}}")
        const final = parser.parse()
        assert.equal(parseCalls, 0)
        assert.deepStrictEqual(final, { action: "write", files: expectedFiles })
        assert.deepStrictEqual(structuredClone(final), { action: "write", files: expectedFiles })
      } finally {
        JSON.parse = origParse
      }
      const elapsedMs = performance.now() - t0
      assert.equal(elapsedMs < 2000, true, `1,000-key nested map took ${elapsedMs.toFixed(1)}ms`)
    }
  })

  it("stops reading batched SSE chunks once a terminal event arrives", async () => {
    const input = 'event: message_start\ndata: {"message":{"id":"msg_1"}}\n\nevent: message_stop\ndata: {}\n\ndata: invalid\n\n'
    const piEvents = translateStream("messages", "pi", readMessagesStream(new Response(input).body!))
    const events = translateStream("pi", "messages", piEvents)
    const reader = writeMessagesStream(events).getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    assert.match(first, /event: message_start/)
    assert.match(first, /event: message_stop/)
    assert.equal((await reader.read()).done, true)
  })
})
