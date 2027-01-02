// Several cases are ported from CLIProxyAPI's Claude <-> OpenAI Responses
// translator tests (internal/translator/claude/openai/responses, MIT, see
// NOTICE). Provider-specific behaviour (model registries, web search, apply
// patch, namespaces) is left out.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { UnsupportedFeatureError, type Payload } from "../src/contract.ts"
import { REDACTED_PREFIX, request, response, stream } from "../src/r2m/index.ts"

async function* from(events: Payload[]): AsyncIterable<Payload> {
  yield* events
}

async function collect(events: Payload[]): Promise<Payload[]> {
  const out: Payload[] = []
  for await (const event of stream(from(events))) out.push(event)
  return out
}

function droppedPaths(run: (onDropped: (path: string) => void) => unknown): string[] {
  const paths: string[] = []
  run((path) => paths.push(path))
  return paths
}

function unsupported(path: string) {
  return (error: unknown) => error instanceof UnsupportedFeatureError && error.path === path
}

const start = (id = "msg_1", usage: Payload = { input_tokens: 10, output_tokens: 1 }): Payload => ({
  type: "message_start",
  message: { id, type: "message", role: "assistant", model: "claude-test", content: [], usage },
})
const blockStart = (index: number, content_block: Payload): Payload => ({ type: "content_block_start", index, content_block })
const delta = (index: number, value: Payload): Payload => ({ type: "content_block_delta", index, delta: value })
const blockStop = (index: number): Payload => ({ type: "content_block_stop", index })
const messageDelta = (stop_reason: string, output_tokens = 5): Payload => ({ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens } })
const stop: Payload = { type: "message_stop" }

describe("request", () => {
  it("translates text, instructions and max_output_tokens", () => {
    const out = request({ model: "claude-test", instructions: "Be brief.", input: "Hi", max_output_tokens: 256, temperature: 0.2, stream: true })
    assert.deepEqual(out, {
      model: "claude-test",
      max_tokens: 256,
      system: "Be brief.",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      temperature: 0.2,
      stream: true,
    })
  })

  it("uses options.maxTokens only when the request has no max_output_tokens", () => {
    assert.equal(request({ input: "Hi" }, { maxTokens: 1000 }).max_tokens, 1000)
    assert.equal(request({ input: "Hi", max_output_tokens: 50 }, { maxTokens: 1000 }).max_tokens, 50)
    assert.throws(() => request({ input: "Hi" }), unsupported("max_output_tokens"))
  })

  it("hoists only leading system and developer items", () => {
    const out = request({
      instructions: "Top",
      max_output_tokens: 10,
      input: [
        { role: "developer", content: "Dev" },
        { type: "message", role: "system", content: [{ type: "input_text", text: "Sys" }] },
        { role: "user", content: "Q1" },
        { role: "assistant", content: [{ type: "output_text", text: "A1", annotations: [] }] },
        { role: "user", content: "Q2" },
      ],
    })
    assert.deepEqual(out.system, [{ type: "text", text: "Top" }, { type: "text", text: "Dev" }, { type: "text", text: "Sys" }])
    assert.deepEqual(out.messages, [
      { role: "user", content: [{ type: "text", text: "Q1" }] },
      { role: "assistant", content: [{ type: "text", text: "A1" }] },
      { role: "user", content: [{ type: "text", text: "Q2" }] },
    ])
  })

  it("rejects mid-conversation instructions instead of changing their authority", () => {
    for (const role of ["developer", "system"]) {
      const input = [{ role: "user", content: "First" }, { role, content: "Later" }]
      assert.throws(() => request({ input, max_output_tokens: 32 }), unsupported("input.1.role"))
    }
  })

  it("rejects invalid reasoning effort values inherited from Object", () => {
    assert.throws(() => request({ input: "Hi", max_output_tokens: 2048, reasoning: { effort: "constructor" } }), unsupported("reasoning.effort"))
  })

  it("strips a UTF-8 BOM and rejects malformed base64 in text files", () => {
    const translate = (data: string) => request({
      max_output_tokens: 10,
      input: [{ role: "user", content: [{ type: "input_file", file_data: `data:text/plain;base64,${data}` }] }],
    })
    assert.deepEqual((translate("77u/YQ==").messages as Payload[])[0]!.content, [
      { type: "document", source: { type: "text", media_type: "text/plain", data: "a" } },
    ])
    // Multi-byte UTF-8 (accented, CJK, emoji) with leading BOM stripped and interior BOM preserved.
    const multiByte = "\uFEFFcafé 東京 🚀\uFEFFtail"
    const encodedMulti = Buffer.from(multiByte, "utf8").toString("base64")
    assert.deepEqual((translate(encodedMulti).messages as Payload[])[0]!.content, [
      { type: "document", source: { type: "text", media_type: "text/plain", data: "café 東京 🚀\uFEFFtail" } },
    ])
    assert.deepEqual((translate("").messages as Payload[])[0]!.content, [
      { type: "document", source: { type: "text", media_type: "text/plain", data: "" } },
    ])
    for (const invalid of ["YQ==!", "a", "@@@@", "YWJjZA="]) {
      assert.throws(() => translate(invalid), { name: "InvalidCharacterError" })
    }
  })

  it("handles parseDataUrl edge cases including parameters, commas, newlines and 10 MB payloads", () => {
    const imageReq = (imageUrl: string) => request({
      max_output_tokens: 10,
      input: [{ role: "user", content: [{ type: "input_image", image_url: imageUrl }] }],
    })

    // Reject extra parameters, commas in media type, empty media type, uppercase scheme
    for (const bad of [
      "data:image/png;charset=utf-8;base64,AAAA",
      "data:image/png,extra;base64,AAAA",
      "data:;base64,AAAA",
      "DATA:image/png;base64,AAAA",
      "data:image/png;notbase64,AAAA",
    ]) {
      assert.throws(() => imageReq(bad), unsupported("input.0.content.0.image_url"), `expected rejection for ${bad}`)
    }

    // Uppercase media type normalized to lowercase
    assert.deepEqual((imageReq("data:IMAGE/PNG;base64,AAAA").messages as Payload[])[0]!.content, [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ])

    // Empty data payload
    assert.deepEqual((imageReq("data:image/png;base64,").messages as Payload[])[0]!.content, [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
    ])

    // Newlines and repeated ";base64," inside payload preserved verbatim
    assert.deepEqual((imageReq("data:image/png;base64,AA\nBB\r\nCC;base64,DD").messages as Payload[])[0]!.content, [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AA\nBB\r\nCC;base64,DD" } },
    ])

    // Large 10 MB base64 image payload
    const largeData = "A".repeat(10 * 1024 * 1024)
    const largeOut = imageReq(`data:image/webp;base64,${largeData}`)
    const content = (largeOut.messages as Payload[])[0]!.content as Payload[]
    const source = content[0]!.source as Payload
    assert.equal(source.media_type, "image/webp")
    assert.equal(source.data, largeData)
  })

  it("translates images and files", () => {
    const paths = droppedPaths((onDropped) => {
      const out = request({
        max_output_tokens: 10,
        input: [{
          role: "user",
          content: [
            { type: "input_text", text: "Look" },
            { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "high" },
            { type: "input_image", image_url: "https://example.com/a.jpg" },
            { type: "input_file", file_data: "data:application/pdf;base64,JVBE", filename: "a.pdf" },
            { type: "input_file", file_data: `data:text/plain;base64,${btoa(String.fromCharCode(...new TextEncoder().encode("héllo")))}` },
          ],
        }],
      }, { onDropped })
      assert.deepEqual((out.messages as Payload[])[0]!.content, [
        { type: "text", text: "Look" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        { type: "image", source: { type: "url", url: "https://example.com/a.jpg" } },
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBE" }, title: "a.pdf" },
        { type: "document", source: { type: "text", media_type: "text/plain", data: "héllo" } },
      ])
    })
    assert.deepEqual(paths, ["input.0.content.1.detail"])
    assert.throws(
      () => request({ max_output_tokens: 10, input: [{ role: "user", content: [{ type: "input_image", file_id: "file_1" }] }] }),
      unsupported("input.0.content.0.file_id"),
    )
    assert.throws(
      () => request({ max_output_tokens: 10, input: [{ role: "user", content: [{ type: "input_audio", input_audio: {} }] }] }),
      unsupported("input.0.content.0.type"),
    )
  })

  it("translates function tools and tool choice", () => {
    const tools = [{ type: "function", name: "get_weather", description: "Weather", parameters: { type: "object", properties: { city: { type: "string" } } }, strict: true }]
    const out = request({ max_output_tokens: 10, input: "Hi", tools, tool_choice: { type: "function", name: "get_weather" }, parallel_tool_calls: false })
    assert.deepEqual(out.tools, [{ name: "get_weather", description: "Weather", input_schema: tools[0]!.parameters, strict: true }])
    assert.deepEqual(out.tool_choice, { type: "tool", name: "get_weather", disable_parallel_tool_use: true })
    assert.deepEqual(request({ max_output_tokens: 10, input: "Hi", tools, tool_choice: "required" }).tool_choice, { type: "any" })
    assert.deepEqual(request({ max_output_tokens: 10, input: "Hi", tools, tool_choice: "none" }).tool_choice, { type: "none" })
    assert.deepEqual(request({ max_output_tokens: 10, input: "Hi", tools, parallel_tool_calls: false }).tool_choice, { type: "auto", disable_parallel_tool_use: true })
    assert.throws(() => request({ max_output_tokens: 10, input: "Hi", tools: [{ type: "web_search" }] }), unsupported("tools.0.type"))
    assert.throws(() => request({ max_output_tokens: 10, input: "Hi", tools, tool_choice: { type: "allowed_tools", tools: [] } }), unsupported("tool_choice"))
  })

  // Ported: GroupsAssistantAndToolResultTurns, MovesToolResultsAheadOfInjectedText.
  it("groups tool calls and results into alternating turns with tool results first", () => {
    const out = request({
      max_output_tokens: 10,
      input: [
        { role: "user", content: "Weather in Tokyo and Paris?" },
        { type: "reasoning", id: "rs_1_0", summary: [{ type: "summary_text", text: "Need both" }], encrypted_content: "sig_1" },
        { type: "function_call", call_id: "toolu_a", name: "get_weather", arguments: "{\"city\":\"Tokyo\"}" },
        { type: "function_call", call_id: "toolu_b", name: "get_weather", arguments: "" },
        { role: "user", content: "hurry" },
        { type: "function_call_output", call_id: "toolu_a", output: "Sunny" },
        { type: "function_call_output", call_id: "toolu_b", output: [{ type: "input_text", text: "Rain" }, { type: "input_image", image_url: "https://example.com/r.png" }], status: "incomplete" },
      ],
    })
    assert.deepEqual(out.messages, [
      { role: "user", content: [{ type: "text", text: "Weather in Tokyo and Paris?" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Need both", signature: "sig_1" },
          { type: "tool_use", id: "toolu_a", name: "get_weather", input: { city: "Tokyo" } },
          { type: "tool_use", id: "toolu_b", name: "get_weather", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_a", content: "Sunny" },
          { type: "tool_result", tool_use_id: "toolu_b", content: [{ type: "text", text: "Rain" }, { type: "image", source: { type: "url", url: "https://example.com/r.png" } }], is_error: true },
          { type: "text", text: "hurry" },
        ],
      },
    ])
  })

  // Ported: SanitizesToolCallIDsForClaude.
  it("sanitizes call ids, keeps pairs together and resolves collisions in order", () => {
    const input = [
      { type: "function_call", call_id: "call:a", name: "Read", arguments: "{\"path\":\"1\"}" },
      { type: "function_call", call_id: "call_a", name: "Read", arguments: "{\"path\":\"2\"}" },
      { type: "function_call", call_id: "call/a", name: "Read", arguments: "{\"path\":\"3\"}" },
      { type: "function_call_output", call_id: "call/a", output: "res3" },
      { type: "function_call_output", call_id: "call:a", output: "res1" },
      { type: "function_call_output", call_id: "call_a", output: "res2" },
    ]
    const ids = (out: Payload) => (out.messages as Payload[]).map((turn) => (turn.content as Payload[]).flatMap((block) => block.id ?? block.tool_use_id ?? []))
    const first = request({ max_output_tokens: 10, input })
    assert.deepEqual(ids(first), [["call_a", "call_a_2", "call_a_3"], ["call_a_3", "call_a", "call_a_2"]])
    const next = request({ max_output_tokens: 10, input: [...input, { role: "user", content: "again" }] })
    assert.deepEqual(ids(next).slice(0, 2), ids(first))
    assert.throws(() => request({ max_output_tokens: 10, input: [{ type: "function_call_output", call_id: "nope", output: "x" }] }), unsupported("input.0.call_id"))
    assert.throws(() => request({ max_output_tokens: 10, input: [{ type: "function_call", call_id: "c", name: "f", arguments: "{bad" }] }), unsupported("input.0.arguments"))
  })

  it("resolves 2,000 colliding call ids while skipping pre-existing explicit suffixed ids", () => {
    const input: Payload[] = [
      { type: "function_call", call_id: "call_a_2", name: "Read", arguments: "{}" },
      { type: "function_call", call_id: "call_a_3", name: "Read", arguments: "{}" },
      { type: "function_call", call_id: "call_a_5", name: "Read", arguments: "{}" },
    ]
    const rawIds: string[] = []
    for (let i = 0; i < 2000; i++) {
      const id = `call${String.fromCodePoint(0x0100 + i)}a`
      rawIds.push(id)
      input.push({ type: "function_call", call_id: id, name: "Read", arguments: "{}" })
    }
    input.push(
      { type: "function_call_output", call_id: rawIds[0]!, output: "first" },
      { type: "function_call_output", call_id: rawIds[1]!, output: "second" },
      { type: "function_call_output", call_id: rawIds[2]!, output: "third" },
      { type: "function_call_output", call_id: rawIds[1999]!, output: "last" },
    )
    const out = request({ max_output_tokens: 10, input })
    const turns = Array.isArray(out.messages) ? out.messages : []
    const toolUses = Array.isArray(turns[0]?.content) ? turns[0].content : []
    const assigned = toolUses.map((block: Payload) => block.id)

    const expected = ["call_a_2", "call_a_3", "call_a_5", "call_a", "call_a_4", "call_a_6"]
    for (let n = 7; expected.length < 2003; n++) expected.push(`call_a_${n}`)
    assert.deepEqual(assigned, expected)

    const results = Array.isArray(turns[1]?.content) ? turns[1].content : []
    assert.deepEqual(results.map((block: Payload) => block.tool_use_id), ["call_a", "call_a_4", "call_a_6", "call_a_2003"])
  })

  // Ported: RedactedReasoningItemRestoresRedactedThinking, EmptyRedactedReasoningItemIsDropped.
  it("replays signed and redacted reasoning and reports unsigned reasoning", () => {
    const paths = droppedPaths((onDropped) => {
      const out = request({
        max_output_tokens: 10,
        input: [
          { role: "user", content: "Q" },
          { type: "reasoning", summary: [], encrypted_content: `${REDACTED_PREFIX}opaque` },
          { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "From content" }], encrypted_content: "sig" },
          { type: "reasoning", summary: [{ type: "summary_text", text: "No signature" }] },
          { type: "reasoning", summary: [], encrypted_content: REDACTED_PREFIX },
          { role: "assistant", content: "A" },
        ],
      }, { onDropped })
      assert.deepEqual((out.messages as Payload[])[1]!.content, [
        { type: "redacted_thinking", data: "opaque" },
        { type: "thinking", thinking: "From content", signature: "sig" },
        { type: "text", text: "A" },
      ])
    })
    assert.deepEqual(paths, ["input.3", "input.4"])
  })

  it("uses adaptive thinking with structured output without a legacy token budget", () => {
    const schema = { type: "object" }
    const result = request({
      input: "Hi", max_output_tokens: 1000, reasoning: { effort: "xhigh" },
      text: { format: { type: "json_schema", schema } },
    })
    assert.deepEqual(result.thinking, { type: "adaptive" })
    assert.deepEqual(result.output_config, { effort: "xhigh", format: { type: "json_schema", schema } })
    assert.deepEqual(request({ input: "Hi", max_output_tokens: 2000, reasoning: { effort: "minimal" } }).output_config, { effort: "low" })
  })

  it("rejects forced tools and sampling controls when reasoning is requested", () => {
    const payload = { input: "Hi", max_output_tokens: 32000, reasoning: { effort: "high" } }
    for (const messagesThinking of ["adaptive", "manual"] as const) {
      for (const tool_choice of ["required", { type: "function", name: "lookup" }]) {
        assert.throws(() => request({ ...payload, tool_choice }, { messagesThinking }), unsupported("tool_choice"))
      }
      assert.throws(() => request({ ...payload, temperature: 0.2 }, { messagesThinking }), unsupported("temperature"))
      assert.throws(() => request({ ...payload, top_p: 0.8 }, { messagesThinking }), unsupported("top_p"))
      assert.deepEqual(request({ ...payload, tool_choice: "auto" }, { messagesThinking }).tool_choice, { type: "auto" })
    }
  })

  it("caps a manual thinking budget below max_tokens on legacy models", () => {
    const manual = { messagesThinking: "manual" } as const
    assert.deepEqual(request({ max_output_tokens: 32000, input: "Hi", reasoning: { effort: "high" } }, manual).thinking, { type: "enabled", budget_tokens: 24576 })
    assert.deepEqual(request({ max_output_tokens: 4000, input: "Hi", reasoning: { effort: "high" } }, manual).thinking, { type: "enabled", budget_tokens: 3999 })
    assert.equal(request({ max_output_tokens: 4000, input: "Hi", reasoning: { effort: "none" } }, manual).thinking, undefined)
    assert.throws(() => request({ max_output_tokens: 1000, input: "Hi", reasoning: { effort: "low" } }, manual), unsupported("reasoning.effort"))
  })

  it("maps structured output and metadata, reports dropped fields and rejects server state", () => {
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false }
    const paths = droppedPaths((onDropped) => {
      const out = request({
        max_output_tokens: 10,
        input: "Hi",
        text: { format: { type: "json_schema", name: "out", schema, strict: true }, verbosity: "low" },
        user: "u1",
        metadata: { trace: "x" },
        store: true,
        service_tier: "priority",
        include: ["reasoning.encrypted_content", "message.output_text.logprobs"],
        future_field: 1,
      }, { onDropped })
      assert.deepEqual(out.output_config, { format: { type: "json_schema", schema } })
      assert.deepEqual(out.metadata, { user_id: "u1" })
    })
    assert.deepEqual(paths.toSorted(), ["future_field", "include.1", "metadata.trace", "service_tier", "store", "text.verbosity"])
    assert.throws(() => request({ max_output_tokens: 10, input: "Hi", previous_response_id: "resp_1" }), unsupported("previous_response_id"))
    assert.throws(() => request({ max_output_tokens: 10, input: [{ type: "item_reference", id: "x" }] }), unsupported("input.0.type"))
    assert.throws(() => request({ max_output_tokens: 10, input: "Hi", text: { format: { type: "json_object" } } }), unsupported("text.format"))
  })

  it("drops whitespace-only text and refuses an empty conversation", () => {
    const paths = droppedPaths((onDropped) => assert.throws(() => request({ max_output_tokens: 10, input: [{ role: "user", content: "  " }] }, { onDropped }), unsupported("input")))
    assert.deepEqual(paths, ["input.0.content"])
  })
})

describe("response", () => {
  // Ported: NonStream_PreservesContentBlockOrder, NonStream_ThinkingIncludesSignature, NonStream_ReportsCacheTokens.
  it("keeps block order, signatures, tool calls and cached usage", () => {
    const out = response({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [
        { type: "thinking", thinking: "plan", signature: "sig" },
        { type: "text", text: "Checking " },
        { type: "text", text: "now." },
        { type: "tool_use", id: "toolu_1", name: "exec", input: { cmd: "pwd" } },
        { type: "redacted_thinking", data: "opaque" },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 7, cache_creation_input_tokens: 3, cache_read_input_tokens: 5 },
    })
    assert.equal(out.id, "resp_1")
    assert.equal(out.status, "completed")
    assert.deepEqual(out.output, [
      { type: "reasoning", id: "rs_1_0", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: "sig", status: "completed" },
      {
        type: "message", id: "msg_1_1", status: "completed", role: "assistant",
        content: [{ type: "output_text", text: "Checking ", annotations: [], logprobs: [] }, { type: "output_text", text: "now.", annotations: [], logprobs: [] }],
      },
      { type: "function_call", id: "fc_toolu_1", call_id: "toolu_1", name: "exec", arguments: "{\"cmd\":\"pwd\"}", status: "completed" },
      { type: "reasoning", id: "rs_1_4", summary: [], encrypted_content: `${REDACTED_PREFIX}opaque`, status: "completed" },
    ])
    assert.deepEqual(out.usage, { input_tokens: 18, input_tokens_details: { cached_tokens: 5 }, output_tokens: 7, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 25 })
  })

  // Ported: NonStream_MaxTokensPreservesPartialText.
  it("marks max_tokens and refusals incomplete and keeps partial text", () => {
    const truncated = response({ id: "msg_2", content: [{ type: "text", text: "Partial" }], stop_reason: "max_tokens", usage: { input_tokens: 1, output_tokens: 2 } })
    assert.equal(truncated.status, "incomplete")
    assert.deepEqual(truncated.incomplete_details, { reason: "max_output_tokens" })
    assert.equal((truncated.output as Payload[])[0]!.status, "incomplete")
    assert.equal(((truncated.output as Payload[])[0]!.content as Payload[])[0]!.text, "Partial")
    assert.deepEqual(response({ id: "msg_3", content: [], stop_reason: "refusal" }).incomplete_details, { reason: "content_filter" })
  })

  // Ported: NonStream_ErrorEvent.
  it("turns an error body into a failed response and rejects server tools", () => {
    const failed = response({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })
    assert.equal(failed.status, "failed")
    assert.deepEqual(failed.error, { code: "overloaded_error", message: "Overloaded" })
    assert.throws(() => response({ id: "msg_4", content: [{ type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} }] }), unsupported("content.0.type"))
    assert.throws(() => response({ id: "msg_5", content: [], stop_reason: "pause_turn" }), unsupported("stop_reason"))
  })
})

describe("stream", () => {
  // Ported: FinalizesMessageBeforeFunctionCall, multiple partial argument deltas.
  it("closes the message before a function call and streams argument deltas", async () => {
    const events = await collect([
      start(),
      blockStart(0, { type: "text", text: "" }),
      delta(0, { type: "text_delta", text: "Checking " }),
      delta(0, { type: "text_delta", text: "the workspace." }),
      blockStop(0),
      blockStart(1, { type: "tool_use", id: "toolu_1", name: "exec", input: {} }),
      delta(1, { type: "input_json_delta", partial_json: "" }),
      delta(1, { type: "input_json_delta", partial_json: "{\"cmd\":" }),
      delta(1, { type: "input_json_delta", partial_json: "\"pw" }),
      delta(1, { type: "input_json_delta", partial_json: "d\"}" }),
      blockStop(1),
      messageDelta("tool_use", 9),
      stop,
    ])
    assert.deepEqual(events.map((event) => event.sequence_number), events.map((_, index) => index))
    assert.deepEqual(events.map((event) => event.type), [
      "response.created", "response.in_progress",
      "response.output_item.added", "response.content_part.added",
      "response.output_text.delta", "response.output_text.delta", "response.output_text.done", "response.content_part.done",
      "response.output_item.done",
      "response.output_item.added",
      "response.function_call_arguments.delta", "response.function_call_arguments.delta", "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ])
    const argDeltas = events.filter((event) => event.type === "response.function_call_arguments.delta")
    assert.deepEqual(argDeltas.map((event) => event.delta), ["{\"cmd\":", "\"pw", "d\"}"])
    assert.deepEqual(argDeltas.map((event) => [event.item_id, event.output_index]), [["fc_toolu_1", 1], ["fc_toolu_1", 1], ["fc_toolu_1", 1]])
    const completed = events.at(-1)!.response as Payload
    assert.deepEqual(completed.output, [
      { type: "message", id: "msg_1_0", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Checking the workspace.", annotations: [], logprobs: [] }] },
      { type: "function_call", id: "fc_toolu_1", call_id: "toolu_1", name: "exec", arguments: "{\"cmd\":\"pwd\"}", status: "completed" },
    ])
    assert.deepEqual(completed.usage, { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 9, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 19 })
    assert.equal(events[0]!.response && (events[0]!.response as Payload).usage, null)
  })

  // Ported: ThinkingIncludesSignature, NormalizesEmptyFunctionArguments.
  it("streams reasoning with its signature and normalizes empty arguments", async () => {
    const events = await collect([
      start(),
      blockStart(0, { type: "thinking", thinking: "" }),
      delta(0, { type: "thinking_delta", thinking: "internal " }),
      delta(0, { type: "thinking_delta", thinking: "reasoning" }),
      delta(0, { type: "signature_delta", signature: "claude_sig_123" }),
      blockStop(0),
      blockStart(1, { type: "tool_use", id: "toolu_2", name: "now", input: {} }),
      blockStop(1),
      messageDelta("tool_use"),
      stop,
    ])
    const reasoningDone = events.find((event) => event.type === "response.output_item.done" && (event.item as Payload).type === "reasoning")!
    assert.equal((reasoningDone.item as Payload).encrypted_content, "claude_sig_123")
    assert.deepEqual((reasoningDone.item as Payload).summary, [{ type: "summary_text", text: "internal reasoning" }])
    assert.deepEqual(events.filter((event) => event.type === "response.reasoning_summary_text.delta").map((event) => event.delta), ["internal ", "reasoning"])
    assert.equal(events.find((event) => event.type === "response.function_call_arguments.done")!.arguments, "{}")
    const output = (events.at(-1)!.response as Payload).output as Payload[]
    assert.equal(output[0]!.encrypted_content, "claude_sig_123")
    assert.equal(output[1]!.arguments, "{}")
  })

  // Ported: MaxTokensEmitsIncomplete, MaxTokensReasoningWithoutBlockStop.
  it("ends a max_tokens stream as incomplete and closes an unfinished block", async () => {
    const events = await collect([
      start("msg_max"),
      blockStart(0, { type: "thinking", thinking: "" }),
      delta(0, { type: "thinking_delta", thinking: "unfinished reasoning" }),
      messageDelta("max_tokens", 64000),
      stop,
    ])
    assert.ok(!events.some((event) => event.type === "response.completed"))
    const terminal = events.at(-1)!
    assert.equal(terminal.type, "response.incomplete")
    const result = terminal.response as Payload
    assert.equal(result.status, "incomplete")
    assert.deepEqual(result.incomplete_details, { reason: "max_output_tokens" })
    const item = (result.output as Payload[])[0]!
    assert.equal(item.status, "incomplete")
    assert.deepEqual(item.summary, [{ type: "summary_text", text: "unfinished reasoning" }])
    assert.equal((result.usage as Payload).output_tokens, 64000)
  })

  // Ported: ErrorEventStream (standalone and mid-stream).
  it("fails on a stream error, keeps partial output and stops reading", async () => {
    const standalone = await collect([{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, stop])
    assert.equal(standalone.length, 1)
    assert.equal(standalone[0]!.type, "response.failed")
    assert.deepEqual((standalone[0]!.response as Payload).error, { code: "overloaded_error", message: "Overloaded" })

    const events = await collect([
      start("msg_err", { input_tokens: 7, output_tokens: 2 }),
      blockStart(0, { type: "text", text: "" }),
      delta(0, { type: "text_delta", text: "partial text" }),
      blockStop(0),
      blockStart(1, { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} }),
      delta(1, { type: "input_json_delta", partial_json: "{\"city\":\"Tok" }),
      { type: "error", error: { type: "api_error", message: "Internal server error" } },
      stop,
    ])
    const failed = events.at(-1)!
    assert.equal(failed.type, "response.failed")
    assert.ok(!events.some((event) => event.type === "response.function_call_arguments.done"))
    const result = failed.response as Payload
    assert.equal(result.id, "resp_err")
    assert.deepEqual(result.error, { code: "api_error", message: "Internal server error" })
    assert.equal((result.usage as Payload).input_tokens, 7)
    const [message, call] = result.output as Payload[]
    assert.equal(((message!.content as Payload[])[0]!).text, "partial text")
    assert.equal(call!.status, "incomplete")
    assert.equal(call!.arguments, "{\"city\":\"Tok")
  })

  it("fails when the Messages stream ends before message_stop", async () => {
    const events = await collect([start(), blockStart(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text: "cut" })])
    const failed = events.at(-1)!
    assert.equal(failed.type, "response.failed")
    assert.equal(((failed.response as Payload).error as Payload).code, "server_error")
  })

  it("closes the Messages stream when the consumer stops early", async () => {
    let closed = false
    async function* source(): AsyncIterable<Payload> {
      try {
        yield start()
        yield blockStart(0, { type: "text", text: "" })
        for (;;) yield delta(0, { type: "text_delta", text: "x" })
      } finally {
        closed = true
      }
    }
    let seen = 0
    for await (const event of stream(source())) {
      if (event.type === "response.output_text.delta" && ++seen === 3) break
    }
    assert.equal(closed, true)
  })

  it("rejects server tool blocks and reports citation deltas", async () => {
    await assert.rejects(collect([start(), blockStart(0, { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} })]), unsupported("content_block.type"))
    await assert.rejects(collect([start(), blockStart(0, { type: "text", text: "" }), delta(0, { type: "constructor" })]), unsupported("content_block_delta.delta.type"))
    const paths: string[] = []
    const events: Payload[] = []
    const source = from([start(), blockStart(0, { type: "text", text: "" }), delta(0, { type: "citations_delta", citation: {} }), blockStop(0), messageDelta("end_turn"), stop])
    for await (const event of stream(source, { onDropped: (path) => paths.push(path) })) events.push(event)
    assert.deepEqual(paths, ["content_block_delta.delta.citation"])
    assert.equal(events.at(-1)!.type, "response.completed")
  })

  it("isolates emitted item and part snapshots from later mutations", async () => {
    const events = await collect([
      start(),
      blockStart(0, { type: "thinking", thinking: "" }),
      delta(0, { type: "thinking_delta", thinking: "plan" }),
      delta(0, { type: "signature_delta", signature: "sig" }),
      blockStop(0),
      blockStart(1, { type: "text", text: "" }),
      delta(1, { type: "text_delta", text: "hello" }),
      blockStop(1),
      messageDelta("end_turn"),
      stop,
    ])
    const created = events[0]!.response as Payload
    const inProgress = events[1]!.response as Payload
    assert.deepEqual(created.output, [])
    assert.notEqual(created.output, inProgress.output)
    const addedMsg = events.find((e) => e.type === "response.output_item.added" && (e.item as Payload).type === "message")!.item as Payload
    assert.equal(addedMsg.status, "in_progress")
    assert.deepEqual(addedMsg.content, [])
    const addedPart = events.find((e) => e.type === "response.content_part.added")!.part as Payload
    assert.equal(addedPart.text, "")
    const donePart = events.find((e) => e.type === "response.content_part.done")!.part as Payload
    donePart.text = "mutated"
    const doneItem = events.find((e) => e.type === "response.output_item.done" && (e.item as Payload).type === "message")!.item as Payload
    ;((doneItem.content as Payload[])[0]!).text = "mutated-item"
    const completed = events.at(-1)!.response as Payload
    assert.equal((((completed.output as Payload[])[1]!.content as Payload[])[0]!).text, "hello")
  })
})

describe("multi-turn tools", () => {
  it("keeps tool ids stable from a streamed reply into the next request", async () => {
    const events = await collect([
      start("msg_t1"),
      blockStart(0, { type: "thinking", thinking: "" }),
      delta(0, { type: "thinking_delta", thinking: "call it" }),
      delta(0, { type: "signature_delta", signature: "sig_t1" }),
      blockStop(0),
      blockStart(1, { type: "tool_use", id: "toolu_01A", name: "get_weather", input: {} }),
      delta(1, { type: "input_json_delta", partial_json: "{\"city\"" }),
      delta(1, { type: "input_json_delta", partial_json: ":\"Paris\"}" }),
      blockStop(1),
      messageDelta("tool_use"),
      stop,
    ])
    const output = (events.at(-1)!.response as Payload).output as Payload[]
    const turn = (input: Payload[]) => request({ max_output_tokens: 2048, input })
    const history: Payload[] = [{ role: "user", content: "Weather?" }, ...output, { type: "function_call_output", call_id: "toolu_01A", output: "18C" }]
    const second = turn(history)
    assert.deepEqual(second.messages, [
      { role: "user", content: [{ type: "text", text: "Weather?" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "call it", signature: "sig_t1" }, { type: "tool_use", id: "toolu_01A", name: "get_weather", input: { city: "Paris" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01A", content: "18C" }] },
    ])
    const final = response({ id: "msg_t2", content: [{ type: "text", text: "It is 18C." }], stop_reason: "end_turn" })
    const third = turn([...history, ...(final.output as Payload[]), { role: "user", content: "Thanks" }])
    assert.deepEqual((third.messages as Payload[]).slice(0, 3), second.messages)
    assert.deepEqual((third.messages as Payload[]).slice(3), [
      { role: "assistant", content: [{ type: "text", text: "It is 18C." }] },
      { role: "user", content: [{ type: "text", text: "Thanks" }] },
    ])
  })
})
