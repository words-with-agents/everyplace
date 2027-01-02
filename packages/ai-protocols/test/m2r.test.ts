// Tests marked "Ported from CLIProxyAPI" adapt cases from
// https://github.com/router-for-me/CLIProxyAPI internal/translator/codex/claude/*_test.go (MIT, see NOTICE).
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { UnsupportedFeatureError } from "../src/contract.ts"
import type { Payload } from "../src/contract.ts"
import { request, response, stream } from "../src/m2r/index.ts"

function dropped(run: (onDropped: (path: string) => void) => void): string[] {
  const paths: string[] = []
  run((path) => paths.push(path))
  return paths
}

function unsupported(path: string) {
  return (error: unknown) => error instanceof UnsupportedFeatureError && error.path === path
}

async function* source(events: Payload[]): AsyncIterable<Payload> {
  yield* events
}

async function collect(events: Payload[], onDropped?: (path: string) => void): Promise<Payload[]> {
  const out: Payload[] = []
  for await (const event of stream(source(events), { onDropped })) out.push(event)
  return out
}

interface Block {
  index: number
  type: string
  id?: unknown
  name?: unknown
  text: string
  args: string
  signature: string
  data?: unknown
}

/** Checks the Messages block lifecycle: one block open at a time, sequential indexes, start before deltas before stop. */
function blocks(events: Payload[]): Block[] {
  const result: Block[] = []
  let open: Block | undefined
  for (const event of events) {
    if (event.type === "content_block_start") {
      assert.equal(open, undefined, "a block started while another was open")
      assert.equal(event.index, result.length)
      const block = event.content_block as Payload
      open = { index: event.index as number, type: block.type as string, id: block.id, name: block.name, data: block.data, text: "", args: "", signature: "" }
      result.push(open)
    } else if (event.type === "content_block_delta") {
      assert.ok(open && open.index === event.index, "delta outside its open block")
      const delta = event.delta as Payload
      open.text += (delta.text ?? delta.thinking ?? "") as string
      open.args += (delta.partial_json ?? "") as string
      open.signature += (delta.signature ?? "") as string
    } else if (event.type === "content_block_stop") {
      assert.ok(open && open.index === event.index, "stop outside its open block")
      open = undefined
    }
  }
  assert.equal(open, undefined, "a block was left open")
  return result
}

function final(events: Payload[]): Payload {
  const delta = events.find((event) => event.type === "message_delta")
  assert.ok(delta)
  assert.deepEqual(events.at(-1), { type: "message_stop" })
  return delta
}

const created = { type: "response.created", response: { id: "resp_1", model: "gpt-5" } }
const completed = (extra: Payload = {}) => ({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 }, ...extra } })

describe("request", () => {
  test("maps text, system blocks and sampling", () => {
    const paths = dropped((onDropped) => {
      assert.deepEqual(
        request({
          model: "m",
          max_tokens: 64,
          stream: true,
          temperature: 0.2,
          top_k: 5,
          system: [{ type: "text", text: "one", cache_control: { type: "ephemeral" } }, { type: "text", text: "two" }],
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "text", text: "there" }] }],
        }, { onDropped }),
        {
          model: "m",
          max_output_tokens: 64,
          stream: true,
          temperature: 0.2,
          instructions: "one\n\ntwo",
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }, { type: "input_text", text: "there" }] }],
        },
      )
    })
    assert.deepEqual(paths, ["top_k", "system[0].cache_control"])
  })

  test("uses options.maxTokens only when max_tokens is missing", () => {
    assert.equal(request({ messages: [] }, { maxTokens: 7 }).max_output_tokens, 7)
    assert.equal(request({ max_tokens: 3, messages: [] }, { maxTokens: 7 }).max_output_tokens, 3)
  })

  test("maps images and documents", () => {
    const { input } = request({
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
          { type: "image", source: { type: "url", url: "https://x.test/a.png" } },
          { type: "document", title: "spec.pdf", source: { type: "base64", media_type: "application/pdf", data: "JVBE" } },
          { type: "document", source: { type: "url", url: "https://x.test/a.pdf" } },
          { type: "document", source: { type: "text", media_type: "text/plain", data: "plain" } },
        ],
      }],
    })
    assert.deepEqual(input, [{
      type: "message",
      role: "user",
      content: [
        { type: "input_image", image_url: "data:image/png;base64,AAA", detail: "auto" },
        { type: "input_image", image_url: "https://x.test/a.png", detail: "auto" },
        { type: "input_file", filename: "spec.pdf", file_data: "data:application/pdf;base64,JVBE" },
        { type: "input_file", file_url: "https://x.test/a.pdf" },
        { type: "input_text", text: "plain" },
      ],
    }])
  })

  test("refuses provider file references instead of dropping them", () => {
    assert.throws(
      () => request({ messages: [{ role: "user", content: [{ type: "image", source: { type: "file", file_id: "file_1" } }] }] }),
      unsupported("messages[0].content[0].source.type"),
    )
  })

  test("maps tools, tool_choice and parallel tool use", () => {
    const out = request({
      tools: [
        { name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } }, cache_control: { type: "ephemeral" } },
        { name: "Strict", input_schema: { type: "object" }, strict: true },
      ],
      tool_choice: { type: "tool", name: "Read", disable_parallel_tool_use: true },
      messages: [],
    })
    assert.deepEqual(out.tools, [
      { type: "function", name: "Read", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } } }, strict: false },
      { type: "function", name: "Strict", parameters: { type: "object" }, strict: true },
    ])
    assert.deepEqual(out.tool_choice, { type: "function", name: "Read" })
    assert.equal(out.parallel_tool_calls, false)
  })

  // Ported from CLIProxyAPI: TestConvertClaudeRequestToCodex_ToolChoiceModeMapping
  test("maps tool_choice modes", () => {
    for (const [type, expected] of [["auto", "auto"], ["any", "required"], ["none", "none"]]) {
      assert.equal(request({ tool_choice: { type }, messages: [] }).tool_choice, expected)
    }
  })

  test("refuses server tools", () => {
    assert.throws(() => request({ tools: [{ type: "web_search_20250305", name: "web_search" }], messages: [] }), unsupported("tools[0].type"))
  })

  // Ported from CLIProxyAPI: TestConvertClaudeRequestToCodex_ParallelToolCalls and
  // TestConvertClaudeRequestToCodex_PreservesContentOrderAcrossToolAndReasoningItems
  test("keeps tool calls, results and text in order with their ids", () => {
    const { input } = request({
      messages: [
        { role: "user", content: "read both" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan", signature: "enc_1" },
            { type: "text", text: "Reading." },
            { type: "tool_use", id: "call_a", name: "Read", input: { path: "a" } },
            { type: "tool_use", id: "call_b", name: "Read" },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_a", content: "A" },
            { type: "tool_result", tool_use_id: "call_b", is_error: true, content: [{ type: "text", text: "B" }, { type: "image", source: { type: "url", url: "https://x.test/b.png" } }] },
            { type: "text", text: "continue" },
          ],
        },
      ],
    })
    assert.deepEqual(input, [
      { type: "message", role: "user", content: [{ type: "input_text", text: "read both" }] },
      { type: "reasoning", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: "enc_1" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reading." }] },
      { type: "function_call", call_id: "call_a", name: "Read", arguments: "{\"path\":\"a\"}" },
      { type: "function_call", call_id: "call_b", name: "Read", arguments: "{}" },
      { type: "function_call_output", call_id: "call_a", output: "A" },
      {
        type: "function_call_output",
        call_id: "call_b",
        output: [{ type: "input_text", text: "B" }, { type: "input_image", image_url: "https://x.test/b.png", detail: "auto" }],
      },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ])
  })

  test("reports tool errors and unsigned thinking it cannot replay", () => {
    const paths = dropped((onDropped) => request({
      messages: [
        { role: "assistant", content: [{ type: "thinking", thinking: "no signature", signature: "" }, { type: "tool_use", id: "t", name: "x", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t", is_error: true, content: "boom" }] },
      ],
    }, { onDropped }))
    assert.deepEqual(paths, ["messages[0].content[0]", "messages[1].content[0].is_error"])
  })

  test("replays redacted thinking as encrypted reasoning", () => {
    const { input } = request({ messages: [{ role: "assistant", content: [{ type: "redacted_thinking", data: "enc" }] }] })
    assert.deepEqual(input, [{ type: "reasoning", summary: [], encrypted_content: "enc" }])
  })

  test("preserves xhigh effort from Messages", () => {
    assert.deepEqual(request({ output_config: { effort: "xhigh" }, messages: [] }).reasoning, { effort: "xhigh" })
  })

  test("maps thinking and effort to reasoning", () => {
    assert.deepEqual(request({ thinking: { type: "enabled", budget_tokens: 2048 }, messages: [] }), {
      input: [],
      reasoning: { effort: "low", summary: "auto" },
      include: ["reasoning.encrypted_content"],
    })
    assert.deepEqual(request({ thinking: { type: "adaptive" }, output_config: { effort: "max" }, messages: [] }).reasoning, { effort: "xhigh", summary: "auto" })
    assert.deepEqual(request({ thinking: { type: "enabled", budget_tokens: 20000 }, messages: [] }).reasoning, { effort: "high", summary: "auto" })
    assert.deepEqual(request({ thinking: { type: "disabled" }, messages: [] }), { input: [] })
  })

  // Ported from CLIProxyAPI: TestConvertClaudeRequestToCodex_OutputConfigFormat
  test("maps structured output and keeps strict only for strict-compatible schemas", () => {
    const loose = { type: "object", properties: { a: { type: "string" } } }
    const strict = { ...loose, required: ["a"], additionalProperties: false }
    assert.deepEqual(request({ output_config: { format: { type: "json_schema", schema: strict } }, messages: [] }).text, {
      format: { type: "json_schema", name: "output", schema: strict, strict: true },
    })
    assert.equal((request({ output_config: { format: { type: "json_schema", schema: loose } }, messages: [] }).text as { format: Payload }).format.strict, false)
    const emptyStrict = { type: "object", properties: {}, additionalProperties: false }
    assert.equal((request({ output_config: { format: { type: "json_schema", schema: emptyStrict } }, messages: [] }).text as { format: Payload }).format.strict, true)
    const props = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, { type: "string" }]))
    const keys = Object.keys(props)
    assert.equal((request({ output_config: { format: { type: "json_schema", schema: { type: "object", properties: props, required: keys, additionalProperties: false } } }, messages: [] }).text as { format: Payload }).format.strict, true)
    assert.equal((request({ output_config: { format: { type: "json_schema", schema: { type: "object", properties: props, required: keys.slice(0, -1), additionalProperties: false } } }, messages: [] }).text as { format: Payload }).format.strict, false)
  })

  test("refuses features Responses cannot honour", () => {
    assert.throws(() => request({ stop_sequences: ["END"], messages: [] }), unsupported("stop_sequences"))
    assert.throws(() => request({ mcp_servers: [], messages: [] }), unsupported("mcp_servers"))
    assert.throws(() => request({ messages: [{ role: "system", content: "x" }] }), unsupported("messages[0].role"))
    assert.throws(() => request({ messages: [{ role: "user", content: [{ type: "search_result" }] }] }), unsupported("messages[0].content[0].type"))
  })
})

describe("response", () => {
  test("maps text, reasoning, tool calls and usage", () => {
    assert.deepEqual(
      response({
        id: "resp_1",
        model: "gpt-5",
        status: "completed",
        output: [
          { type: "reasoning", summary: [{ type: "summary_text", text: "a" }, { type: "summary_text", text: "b" }], encrypted_content: "enc" },
          { type: "reasoning", summary: [], encrypted_content: "enc_2" },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello", annotations: [] }] },
          { type: "function_call", call_id: "call_a", name: "Read", arguments: "{\"path\":\"a\"}" },
        ],
        usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 9, output_tokens_details: { reasoning_tokens: 4 } },
      }),
      {
        id: "resp_1",
        type: "message",
        role: "assistant",
        model: "gpt-5",
        content: [
          { type: "thinking", thinking: "a\n\nb", signature: "enc" },
          { type: "redacted_thinking", data: "enc_2" },
          { type: "text", text: "hello" },
          { type: "tool_use", id: "call_a", name: "Read", input: { path: "a" } },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 60, output_tokens: 9, cache_read_input_tokens: 40 },
      },
    )
  })

  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaudeNonStream_StopReasonMapping and
  // TestConvertCodexResponseToClaude_RefusalStreamAndNonStream
  test("maps partial finishes and refusals", () => {
    const cut = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "function_call", call_id: "c", name: "x", arguments: "{}" }] }
    assert.equal(response(cut).stop_reason, "max_tokens")
    assert.equal(response({ status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] }).stop_reason, "refusal")
    const refused = response({ status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] })
    assert.deepEqual([refused.stop_reason, refused.content], ["refusal", [{ type: "text", text: "no" }]])
    assert.equal(response({ type: "response.completed", response: { status: "completed", output: [] } }).stop_reason, "end_turn")
  })

  test("maps failed replies to a Messages error", () => {
    assert.deepEqual(response({ status: "failed", error: { code: "rate_limit_exceeded", message: "slow down" } }), {
      type: "error",
      error: { type: "rate_limit_error", message: "slow down" },
    })
    assert.deepEqual(response({ status: "cancelled" }), { type: "error", error: { type: "api_error", message: "Responses reply cancelled" } })
  })

  test("reports annotations without losing the text", () => {
    let result: Payload = {}
    const paths = dropped((onDropped) => {
      result = response({
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "x", annotations: [{ type: "url_citation" }] }] },
        ],
      }, { onDropped })
    })
    assert.deepEqual(paths, ["output[0].content[0].annotations"])
    assert.deepEqual([result.stop_reason, result.content], ["end_turn", [{ type: "text", text: "x" }]])
  })

  test("rejects malformed calls instead of returning an empty successful reply", () => {
    for (const args of ['{"a":', "[]", "null"]) {
      const call = { type: "function_call", call_id: "c", name: "x", arguments: args }
      assert.throws(() => response({ status: "completed", output: [call] }), unsupported("output[0].arguments"))
    }
    assert.throws(() => response({ output: [null] }), unsupported("output.0"))
  })

  test("refuses output items Messages cannot carry", () => {
    assert.throws(() => response({ status: "completed", output: [{ type: "web_search_call" }] }), unsupported("output[0].type"))
  })
})

describe("stream", () => {
  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaude_StreamFinalAnswerOnlyUnchanged
  test("streams a text reply", async () => {
    const events = await collect([
      created,
      { type: "response.in_progress", response: {} },
      { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
      { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text" } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Hel" },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "lo" },
      { type: "response.output_text.done", output_index: 0, content_index: 0, text: "Hello" },
      { type: "response.content_part.done", output_index: 0, content_index: 0, part: { type: "output_text" } },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", content: [{ type: "output_text", text: "Hello" }] } },
      completed({ usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens: 2 } }),
    ])
    assert.deepEqual(events[0], {
      type: "message_start",
      message: { id: "resp_1", type: "message", role: "assistant", model: "gpt-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    })
    assert.deepEqual(blocks(events).map((block) => [block.type, block.text]), [["text", "Hello"]])
    assert.deepEqual(final(events), {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { input_tokens: 6, output_tokens: 2, cache_read_input_tokens: 4 },
    })
  })

  test("emits each text snapshot once across missing, partial and complete deltas", async () => {
    const content = ["hello", "world", "again", "late"].map((text) => ({ type: "output_text", text }))
    const events = await collect([
      created,
      { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
      { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text" } },
      { type: "response.output_text.done", output_index: 0, content_index: 0, text: "hello" },
      { type: "response.content_part.done", output_index: 0, content_index: 0, part: content[0] },
      { type: "response.content_part.added", output_index: 0, content_index: 1, part: { type: "output_text" } },
      { type: "response.output_text.delta", output_index: 0, content_index: 1, delta: "wor" },
      { type: "response.content_part.done", output_index: 0, content_index: 1, part: content[1] },
      { type: "response.output_text.delta", output_index: 0, content_index: 2, delta: "again" },
      { type: "response.output_text.done", output_index: 0, content_index: 2, text: "again" },
      { type: "response.content_part.added", output_index: 0, content_index: 3, part: { type: "output_text" } },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", content } },
      completed(),
    ])
    assert.deepEqual(blocks(events).map((block) => block.text), content.map((part) => part.text))
  })

  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaude_StreamEmptyOutputUsesOutputItemDoneMessageFallback
  test("falls back to the finished message when no deltas arrived", async () => {
    const events = await collect([
      created,
      { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", content: [{ type: "output_text", text: "late" }] } },
      completed(),
    ])
    assert.deepEqual(blocks(events).map((block) => block.text), ["late"])
  })

  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaude_StreamSerializesInterleavedNamedFunctionCalls
  for (const [name, order] of [["first call finishes first", ["a", "b"]], ["second call finishes first", ["b", "a"]]] as const) {
    test(`serializes interleaved tool calls when the ${name}`, async () => {
      const index = { a: 1, b: 2 }
      const finish = (id: "a" | "b") => [
        { type: "response.function_call_arguments.done", output_index: index[id], arguments: `{"file_path":"${id}"}` },
        { type: "response.output_item.done", output_index: index[id], item: { type: "function_call", call_id: `call_${id}`, name: "Read", arguments: `{"file_path":"${id}"}` } },
      ]
      const events = await collect([
        created,
        { type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "call_a", name: "Read", arguments: "" } },
        { type: "response.output_item.added", output_index: 2, item: { type: "function_call", call_id: "call_b", name: "Read", arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 2, delta: "{\"file_path\":" },
        { type: "response.function_call_arguments.delta", output_index: 1, delta: "{\"file_path\":" },
        { type: "response.function_call_arguments.delta", output_index: 2, delta: "\"b\"}" },
        { type: "response.function_call_arguments.delta", output_index: 1, delta: "\"a\"}" },
        ...finish(order[0]),
        ...finish(order[1]),
        completed(),
      ])
      assert.deepEqual(blocks(events).map((block) => [block.type, block.id, block.name, block.args]), [
        ["tool_use", "call_a", "Read", "{\"file_path\":\"a\"}"],
        ["tool_use", "call_b", "Read", "{\"file_path\":\"b\"}"],
      ])
      assert.equal((final(events).delta as Payload).stop_reason, "tool_use")
    })
  }

  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaude_StreamDefersOtherContentUntilFunctionCallsClose
  test("holds later text until the open tool call closes", async () => {
    const events = await collect([
      created,
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_a", name: "Read" } },
      { type: "response.output_item.added", output_index: 1, item: { type: "message" } },
      { type: "response.content_part.added", output_index: 1, content_index: 0, part: { type: "output_text" } },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "done" },
      { type: "response.content_part.done", output_index: 1, content_index: 0, part: { type: "output_text" } },
      { type: "response.output_item.done", output_index: 1, item: { type: "message" } },
      { type: "response.function_call_arguments.done", output_index: 0, arguments: "{\"file_path\":\"a\"}" },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_a", name: "Read", arguments: "{\"file_path\":\"a\"}" } },
      completed(),
    ])
    assert.deepEqual(blocks(events).map((block) => [block.index, block.type, block.args || block.text]), [
      [0, "tool_use", "{\"file_path\":\"a\"}"],
      [1, "text", "done"],
    ])
  })

  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaude_StreamDeferredTextClosesBeforeThinkingStarts
  test("closes deferred text before a later thinking block starts", async () => {
    const events = await collect([
      created,
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_a", name: "Read" } },
      { type: "response.content_part.added", output_index: 1, content_index: 0, part: { type: "output_text" } },
      { type: "response.output_text.delta", output_index: 1, delta: "answer" },
      { type: "response.output_item.added", output_index: 2, item: { type: "reasoning", encrypted_content: "enc_initial" } },
      { type: "response.reasoning_summary_part.added", output_index: 2 },
      { type: "response.reasoning_summary_text.delta", output_index: 2, delta: "thought" },
      { type: "response.output_item.done", output_index: 2, item: { type: "reasoning", encrypted_content: "enc_final" } },
      { type: "response.function_call_arguments.done", output_index: 0, arguments: "{\"file_path\":\"a\"}" },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_a", name: "Read", arguments: "{\"file_path\":\"a\"}" } },
      completed(),
    ])
    assert.deepEqual(blocks(events).map((block) => [block.type, block.args || block.text, block.signature]), [
      ["tool_use", "{\"file_path\":\"a\"}", ""],
      ["text", "answer", ""],
      ["thinking", "thought", "enc_final"],
    ])
  })

  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaude_StreamTerminalHydratesInterleavedFunctionCalls
  for (const terminal of ["response.completed", "response.incomplete"]) {
    test(`hydrates unfinished tool calls from ${terminal}`, async () => {
      const events = await collect([
        created,
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_a", name: "Read" } },
        { type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "call_b", name: "Read" } },
        { type: "response.function_call_arguments.delta", output_index: 0, delta: "{\"file_path\":" },
        {
          type: terminal,
          response: {
            status: terminal === "response.completed" ? "completed" : "incomplete",
            incomplete_details: terminal === "response.completed" ? null : { reason: "max_output_tokens" },
            usage: { input_tokens: 1, output_tokens: 1 },
            output: [
              { type: "function_call", call_id: "call_a", name: "Read", arguments: "{\"file_path\":\"a\"}" },
              { type: "function_call", call_id: "call_b", name: "Read", arguments: "{\"file_path\":\"b\"}" },
            ],
          },
        },
      ])
      assert.deepEqual(blocks(events).map((block) => [block.id, block.args]), [["call_a", "{\"file_path\":\"a\"}"], ["call_b", "{\"file_path\":\"b\"}"]])
      assert.equal((final(events).delta as Payload).stop_reason, terminal === "response.completed" ? "tool_use" : "max_tokens")
    })
  }

  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaude_StreamTerminalMatchesFunctionCallsByOutputIndex
  test("matches terminal tool calls by output index when ids are missing", async () => {
    const events = await collect([
      created,
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_a", name: "Read" } },
      { type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "call_b", name: "Read" } },
      completed({ output: [{ type: "function_call", name: "Read", arguments: "{\"file_path\":\"a\"}" }, { type: "function_call", name: "Read", arguments: "{\"file_path\":\"b\"}" }] }),
    ])
    assert.deepEqual(blocks(events).map((block) => block.args), ["{\"file_path\":\"a\"}", "{\"file_path\":\"b\"}"])
  })

  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaude_StreamFunctionCallDefersStartUntilDoneName
  test("waits for a tool name before starting the block", async () => {
    const events = await collect([
      created,
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_a" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: "{\"q\":1}" },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_a", name: "Search", arguments: "{\"q\":1}" } },
      completed(),
    ])
    assert.deepEqual(blocks(events).map((block) => [block.name, block.args]), [["Search", "{\"q\":1}"]])
  })

  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaude_StreamThinkingKeepsSingleBlockAcrossSummaryParts,
  // TestConvertCodexResponseToClaude_StreamThinkingUsesEarlyCapturedSignatureWhenDoneOmitsIt and
  // TestConvertCodexResponseToClaude_StreamSignatureOnlyReasoningEmitsThinkingSignature
  test("streams reasoning as one thinking block per item with its signature", async () => {
    const events = await collect([
      created,
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", encrypted_content: "enc_early" } },
      { type: "response.reasoning_summary_part.added", output_index: 0 },
      { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "first" },
      { type: "response.reasoning_summary_part.added", output_index: 0 },
      { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "second" },
      { type: "response.output_item.done", output_index: 0, item: { type: "reasoning" } },
      { type: "response.output_item.added", output_index: 1, item: { type: "reasoning" } },
      { type: "response.output_item.done", output_index: 1, item: { type: "reasoning", encrypted_content: "enc_opaque" } },
      completed(),
    ])
    assert.deepEqual(blocks(events).map((block) => [block.type, block.text, block.signature, block.data]), [
      ["thinking", "first\n\nsecond", "enc_early", undefined],
      ["redacted_thinking", "", "", "enc_opaque"],
    ])
  })

  test("recovers a refusal from its final snapshot without deltas", async () => {
    const events = await collect([
      created,
      { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "refusal" } },
      { type: "response.refusal.done", output_index: 0, content_index: 0, refusal: "no" },
      completed(),
    ])
    assert.deepEqual(blocks(events).map((block) => block.text), ["no"])
    assert.equal((final(events).delta as Payload).stop_reason, "refusal")
  })

  test("maps refusals to the refusal stop reason", async () => {
    const events = await collect([
      created,
      { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "refusal" } },
      { type: "response.refusal.delta", output_index: 0, delta: "no" },
      { type: "response.output_item.done", output_index: 0, item: { type: "message" } },
      completed(),
    ])
    assert.deepEqual(blocks(events).map((block) => block.text), ["no"])
    assert.equal((final(events).delta as Payload).stop_reason, "refusal")
  })

  // Ported from CLIProxyAPI: TestConvertCodexResponseToClaude_StreamCyberPolicyError (shape only, no provider codes)
  test("turns failures into a Messages error event and stops", async () => {
    const events = await collect([
      created,
      { type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "boom" } } },
      { type: "response.output_text.delta", output_index: 0, delta: "ignored" },
    ])
    assert.deepEqual(events.slice(1), [{ type: "error", error: { type: "api_error", message: "boom" } }])
    assert.deepEqual((await collect([{ type: "error", code: "rate_limit_exceeded", message: "later" }])), [
      { type: "error", error: { type: "rate_limit_error", message: "later" } },
    ])
  })

  test("reports a stream cut off before its terminal event", async () => {
    const events = await collect([created, { type: "response.output_text.delta", output_index: 0, delta: "par" }])
    assert.deepEqual(events.at(-1), { type: "error", error: { type: "api_error", message: "Responses stream ended before the reply completed" } })
  })

  test("closes the source when the consumer cancels", async () => {
    let closed = false
    async function* events(): AsyncGenerator<Payload> {
      try {
        yield created
        yield { type: "response.output_text.delta", output_index: 0, delta: "a" }
        yield { type: "response.output_text.delta", output_index: 0, delta: "b" }
      } finally {
        closed = true
      }
    }
    for await (const event of stream(events())) {
      if (event.type === "content_block_delta") break
    }
    assert.equal(closed, true)
  })

  test("reports events it does not translate and refuses unknown output items", async () => {
    const paths: string[] = []
    await collect([created, { type: "response.output_text.annotation.added", output_index: 0, content_index: 0 }, { type: "response.custom.event" }, completed()], (path) => paths.push(path))
    assert.deepEqual(paths, ["output[0].content[0].annotations", "response.custom.event"])
    await assert.rejects(collect([created, { type: "response.output_item.added", output_index: 0, item: { type: "web_search_call" } }]), unsupported("output[0].type"))
  })

  test("preserves first-lane match when duplicate call_ids appear and terminal output shifts indexes", async () => {
    const events = await collect([
      created,
      { type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "call_dup", name: "Read" } },
      { type: "response.output_item.added", output_index: 2, item: { type: "function_call", call_id: "call_dup", name: "Read" } },
      { type: "response.function_call_arguments.delta", output_index: 1, delta: "{\"slot\":" },
      { type: "response.function_call_arguments.delta", output_index: 2, delta: "{\"slot\":\"second\"}" },
      completed({
        output: [
          { type: "function_call", call_id: "call_dup", name: "Read", arguments: "{\"slot\":\"first\"}" },
        ],
      }),
    ])
    assert.deepEqual(blocks(events).map((block) => [block.id, block.args]), [
      ["call_dup", "{\"slot\":\"first\"}"],
      ["call_dup", "{\"slot\":\"second\"}"],
    ])
  })

  test("indexes call_id arriving only on output_item.done so terminal completion does not duplicate the lane", async () => {
    const events = await collect([
      created,
      { type: "response.function_call_arguments.delta", output_index: 1, delta: "{\"q\":\"ok\"}" },
      { type: "response.output_item.done", output_index: 1, item: { type: "function_call", call_id: "call_late", name: "Search", arguments: "{\"q\":\"ok\"}" } },
      completed({
        output: [
          { type: "function_call", call_id: "call_late", name: "Search", arguments: "{\"q\":\"ok\"}" },
        ],
      }),
    ])
    assert.deepEqual(blocks(events).map((block) => [block.type, block.id, block.name, block.args]), [
      ["tool_use", "call_late", "Search", "{\"q\":\"ok\"}"],
    ])
  })

  test("drains interleaved buffered items across queue compaction and reset, then accepts further items", async () => {
    const input: Payload[] = [created]
    // Wave 1: finish 70 items in order while item 70 stays open and 71..74 finish early (triggers head compaction).
    for (let i = 0; i < 70; i++) {
      input.push(
        { type: "response.output_item.added", output_index: i, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: i, content_index: 0, delta: `w1_${i}` },
      )
    }
    input.push(
      { type: "response.output_item.added", output_index: 70, item: { type: "message" } },
      { type: "response.output_text.delta", output_index: 70, content_index: 0, delta: "head_" },
    )
    for (let i = 0; i < 70; i++) {
      input.push({ type: "response.output_item.done", output_index: i, item: { type: "message", content: [{ type: "output_text", text: `w1_${i}` }] } })
    }
    for (let i = 71; i <= 74; i++) {
      input.push(
        { type: "response.output_item.added", output_index: i, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: i, content_index: 0, delta: `buf_${i}` },
        { type: "response.output_item.done", output_index: i, item: { type: "message", content: [{ type: "output_text", text: `buf_${i}` }] } },
      )
    }
    // Finish item 70 -> drains 70..74 and resets queue to empty.
    input.push(
      { type: "response.output_text.delta", output_index: 70, content_index: 0, delta: "done" },
      { type: "response.output_item.done", output_index: 70, item: { type: "message", content: [{ type: "output_text", text: "head_done" }] } },
    )
    // Wave 2: further interleaved items after full queue reset.
    input.push(
      { type: "response.output_item.added", output_index: 75, item: { type: "function_call", call_id: "c_75", name: "Read" } },
      { type: "response.output_item.added", output_index: 76, item: { type: "message" } },
      { type: "response.output_text.delta", output_index: 76, content_index: 0, delta: "after_reset" },
      { type: "response.output_item.done", output_index: 76, item: { type: "message", content: [{ type: "output_text", text: "after_reset" }] } },
      { type: "response.output_item.done", output_index: 75, item: { type: "function_call", call_id: "c_75", name: "Read", arguments: "{\"p\":1}" } },
      completed(),
    )
    const out = blocks(await collect(input))
    assert.equal(out.length, 77)
    assert.equal(out[0]?.text, "w1_0")
    assert.equal(out[69]?.text, "w1_69")
    assert.equal(out[70]?.text, "head_done")
    assert.equal(out[74]?.text, "buf_74")
    assert.deepEqual([out[75]?.type, out[75]?.id, out[75]?.args], ["tool_use", "c_75", "{\"p\":1}"])
    assert.equal(out[76]?.text, "after_reset")
  })

  test("scales linearly across 3,000 shifted and reordered call_id items on completion", async () => {
    const count = 3000
    const input: Payload[] = [created]
    for (let i = 0; i < count; i++) {
      // Shift output_index past output.length so #lanes.get(index) always misses in response.completed.
      input.push({
        type: "response.output_item.added",
        output_index: i + count,
        item: { type: "function_call", call_id: `call_${i}`, name: "Read" },
      })
    }
    const output: Payload[] = []
    for (let i = count - 1; i >= 0; i--) {
      output.push({
        type: "function_call",
        call_id: `call_${i}`,
        name: "Read",
        arguments: `{"i":${i}}`,
      })
    }
    input.push(completed({ output }))
    const t0 = performance.now()
    const out = blocks(await collect(input))
    const elapsedMs = performance.now() - t0
    assert.equal(out.length, count)
    assert.deepEqual([out[0]?.id, out[0]?.args], ["call_0", "{\"i\":0}"])
    assert.deepEqual([out[count - 1]?.id, out[count - 1]?.args], [`call_${count - 1}`, `{"i":${count - 1}}`])
    assert.equal(elapsedMs < 2000, true, `3,000 shifted call_ids took ${elapsedMs.toFixed(1)}ms`)
  })
})

describe("multi-turn", () => {
  test("sends the same events when finished items are repeated by later snapshots", async () => {
    const reasoning = { type: "reasoning", encrypted_content: "sig-0", summary: [{ type: "summary_text", text: "first" }, { type: "summary_text", text: "second" }] }
    const message = { type: "message", content: [{ type: "output_text", text: "Hello" }, { type: "output_text", text: "again" }] }
    const call = { type: "function_call", call_id: "call_1", name: "look", arguments: '{"a":1}' }
    const later = { type: "reasoning", encrypted_content: "sig-3", summary: [{ type: "summary_text", text: "third" }] }
    const hidden = { type: "reasoning", encrypted_content: "sig-4", summary: [] }
    const events = await collect([
      { type: "response.created", response: { id: "r", model: "g" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", encrypted_content: "early" } },
      { type: "response.reasoning_summary_part.added", output_index: 0, summary_index: 0 },
      { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "first" },
      { type: "response.reasoning_summary_part.added", output_index: 0, summary_index: 1 },
      // The message starts while the reasoning is open, so its events wait.
      { type: "response.output_item.added", output_index: 1, item: { type: "message" } },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "Hel" },
      { type: "response.output_text.done", output_index: 1, content_index: 0, text: "Hello" },
      { type: "response.output_item.done", output_index: 1, item: message },
      { type: "response.output_item.added", output_index: 2, item: { type: "function_call", call_id: "call_1", name: "look" } },
      { type: "response.output_item.done", output_index: 2, item: call },
      // The finished call is still queued behind the open reasoning block.
      { type: "response.function_call_arguments.done", output_index: 2, arguments: call.arguments },
      { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "second" },
      { type: "response.output_item.done", output_index: 0, item: reasoning },
      // Repeats of items that already ended add nothing.
      { type: "response.output_item.done", output_index: 0, item: reasoning },
      { type: "response.output_text.done", output_index: 1, content_index: 1, text: "again" },
      { type: "response.content_part.done", output_index: 1, content_index: 0, part: { type: "output_text", text: "Hello" } },
      // No deltas: the text and the signature come from the finished item.
      { type: "response.output_item.done", output_index: 3, item: later },
      { type: "response.output_item.done", output_index: 4, item: hidden },
      { type: "response.completed", response: { status: "completed", output: [reasoning, message, call, later, hidden] } },
    ])
    const start = (index: number, content_block: Payload) => ({ type: "content_block_start", index, content_block })
    const delta = (index: number, value: Payload) => ({ type: "content_block_delta", index, delta: value })
    const stop = (index: number) => ({ type: "content_block_stop", index })
    const thinking = { type: "thinking", thinking: "", signature: "" }
    assert.deepEqual(events.slice(1, -2), [
      start(0, thinking),
      delta(0, { type: "thinking_delta", thinking: "first" }),
      delta(0, { type: "thinking_delta", thinking: "\n\n" }),
      delta(0, { type: "thinking_delta", thinking: "second" }),
      delta(0, { type: "signature_delta", signature: "sig-0" }),
      stop(0),
      start(1, { type: "text", text: "" }),
      delta(1, { type: "text_delta", text: "Hel" }),
      delta(1, { type: "text_delta", text: "lo" }),
      stop(1),
      start(2, { type: "text", text: "" }),
      delta(2, { type: "text_delta", text: "again" }),
      stop(2),
      start(3, { type: "tool_use", id: "call_1", name: "look", input: {} }),
      delta(3, { type: "input_json_delta", partial_json: '{"a":1}' }),
      stop(3),
      start(4, thinking),
      delta(4, { type: "thinking_delta", thinking: "third" }),
      delta(4, { type: "signature_delta", signature: "sig-3" }),
      stop(4),
      start(5, { type: "redacted_thinking", data: "sig-4" }),
      stop(5),
    ])
    assert.equal((final(events).delta as Payload).stop_reason, "tool_use")
  })

  for (const [type, deltaType] of [
    ["message", "response.output_text.delta"],
    ["reasoning", "response.reasoning_summary_text.delta"],
    ["function_call", "response.function_call_arguments.delta"],
  ] as const) {
    test(`does not keep the text of finished ${type} items until the stream ends`, async () => {
      setFlagsFromString("--expose-gc")
      const gc = runInNewContext("gc") as () => void
      const items = 8
      const deltas = 2048
      // The test runner tracks promises, and lets go of them a turn after the first collection.
      const heap = async () => {
        gc()
        await new Promise((resolve) => setImmediate(resolve))
        gc()
        return process.memoryUsage().heapUsed
      }
      const run = async () => {
        let bytes = 0
        async function* events(): AsyncIterable<Payload> {
          yield { type: "response.created", response: { id: "r", model: "g" } }
          const before = await heap()
          for (let index = 0; index < items; index++) {
            const item = type === "function_call" ? { type, name: "Read", call_id: `call_${index}` } : { type, encrypted_content: `${index}`.padEnd(8192, "s") }
            yield { type: "response.output_item.added", output_index: index, item }
            for (let i = 0; i < deltas; i++) {
              yield { type: deltaType, output_index: index, delta: `${index}-${i} `.padEnd(16, "x") }
            }
            yield { type: "response.output_item.done", output_index: index, item: { type } }
            // Late deltas must not refill a lane the pump already drained.
            yield { type: deltaType, output_index: index, delta: "x".repeat(128 * 1024).slice(1) }
          }
          bytes = await heap() - before
          yield { type: "response.completed", response: { output: [] } }
        }
        let length = 0
        for await (const event of stream(events())) {
          const delta = event.delta as Payload | undefined
          length += String(delta?.text ?? delta?.thinking ?? delta?.partial_json ?? "").length
        }
        assert.equal(length, items * deltas * 16)
        return bytes
      }
      await run()
      const bytes = await run()
      assert.ok(bytes < 256 * 1024, `${items} finished items keep ${bytes} bytes`)
    })
  }

  test("keeps tool ids stable from a streamed reply into the next request", async () => {
    const events = await collect([
      created,
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_xyz", name: "Read" } },
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: "{\"path\":\"a\"}" },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_xyz", name: "Read", arguments: "{\"path\":\"a\"}" } },
      completed(),
    ])
    const [block] = blocks(events)
    assert.ok(block)
    const next = request({
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: block.id, name: block.name, input: JSON.parse(block.args) }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: block.id, content: "ok" }] },
      ],
    })
    const calls = (next.input as Payload[]).filter((item) => item.type !== "message")
    assert.deepEqual(calls.map((item) => [item.type, item.call_id]), [["function_call", "call_xyz"], ["function_call_output", "call_xyz"]])
    assert.deepEqual(response({ status: "completed", output: [{ type: "function_call", call_id: "call_xyz", name: "Read", arguments: "{}" }] }).content, [
      { type: "tool_use", id: "call_xyz", name: "Read", input: {} },
    ])
  })
})

test("rejects unknown effort names even when they match object properties", () => {
  assert.throws(() => request({ output_config: { effort: "constructor" } }), UnsupportedFeatureError)
})

test("maps unrecognized error codes to api_error", () => {
  const reply = response({ status: "failed", error: { code: "toString", message: "Failed" } })
  assert.deepEqual(reply.error, { type: "api_error", message: "Failed" })
})
