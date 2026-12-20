import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { readMessagesStream, writeMessagesStream } from "../src/messages.ts"
import { readResponsesStream, writeResponsesStream } from "../src/responses.ts"
import { TruncatedStreamError, translateRequest, translateResponse, translateStream } from "../src/translate.ts"

import type { MessagesRequest, MessagesResponse, MessagesStreamEvent, MessagesContentBlock } from "../src/messages.ts"
import type { ResponsesRequest, ResponsesResponse, ResponsesStreamEvent, ResponsesInputItem, ResponsesOutputItem } from "../src/responses.ts"

const weatherSchema = {
  type: "object",
  properties: { city: { type: "string", description: "City name" } },
  required: ["city"],
}

const encoder = new TextEncoder()

/** Formats events the way the upstream APIs put them on the wire, in uneven byte chunks. */
async function* wire<T extends { type: string }>(events: T[], { crlf = false } = {}) {
  let text = ": connected\n\n"
  for (const event of events) text += `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
  if (crlf) text = text.replaceAll("\n", "\r\n")
  const bytes = encoder.encode(text)
  for (let offset = 0, size = 1; offset < bytes.length; offset += size, size = (size % 7) + 1) {
    yield bytes.subarray(offset, offset + size)
  }
}

/** Rebuilds the final Messages message from its stream, as an SDK would. */
function accumulateMessages(events: MessagesStreamEvent[]): MessagesResponse {
  let message: MessagesResponse | undefined
  const json: Record<number, string> = {}
  for (const event of events) {
    if (event.type === "message_start") message = structuredClone(event.message)
    else if (event.type === "content_block_start") message!.content[event.index] = structuredClone(event.content_block)
    else if (event.type === "content_block_delta") {
      const block = message!.content[event.index]
      if (event.delta.type === "text_delta" && block.type === "text") block.text += event.delta.text
      else if (event.delta.type === "input_json_delta") json[event.index] = (json[event.index] ?? "") + event.delta.partial_json
      else if (event.delta.type === "thinking_delta" && block.type === "thinking") block.thinking += event.delta.thinking
      else if (event.delta.type === "signature_delta" && block.type === "thinking") block.signature = event.delta.signature
    }
    else if (event.type === "content_block_stop" && json[event.index] !== undefined) {
      const tool = message!.content[event.index]
      assert.equal(tool.type, "tool_use")
      tool.input = JSON.parse(json[event.index] || "{}")
    }
    else if (event.type === "message_delta") {
      Object.assign(message!, event.delta)
      Object.assign(message!.usage, event.usage)
    }
  }
  assert.ok(message, "stream had no message_start")
  return message
}

function assertMessagesStreamShape(events: MessagesStreamEvent[]) {
  assert.equal(events[0].type, "message_start")
  assert.equal(events.at(-1)!.type, "message_stop")
  const open = new Set<number>()
  for (const event of events) {
    if (event.type === "content_block_start") open.add(event.index)
    if (event.type === "content_block_delta") assert.ok(open.has(event.index), `delta for unopened block ${event.index}`)
    if (event.type === "content_block_stop") open.delete(event.index)
  }
  assert.equal(open.size, 0, "every content block is closed")
}

function assertResponsesStreamShape(events: ResponsesStreamEvent[]) {
  assert.equal(events[0].type, "response.created")
  assert.equal(events.at(-1)!.type, "response.completed")
  const numbers = events.map((event) => event.sequence_number).filter((value) => value !== undefined)
  for (let index = 1; index < numbers.length; index++) assert.ok(numbers[index] > numbers[index - 1], "sequence numbers increase")
}

function relay(to: "messages", body: AsyncIterable<Uint8Array>): Promise<MessagesStreamEvent[]>
function relay(to: "responses", body: AsyncIterable<Uint8Array>): Promise<ResponsesStreamEvent[]>
async function relay(to: "messages" | "responses", body: AsyncIterable<Uint8Array>): Promise<MessagesStreamEvent[] | ResponsesStreamEvent[]> {
  if (to === "messages") {
    const events = translateStream("responses", "messages", readResponsesStream(body))
    return Array.fromAsync(readMessagesStream(writeMessagesStream(events)))
  }
  const events = translateStream("messages", "responses", readMessagesStream(body))
  return Array.fromAsync(readResponsesStream(writeResponsesStream(events)))
}

function itemsOfType<T extends "function_call" | "function_call_output" | "message">(input: ResponsesInputItem[], type: T) {
  return input.filter((item): item is Extract<ResponsesInputItem, { type: T }> => item.type === type)
}

function blocks<T extends MessagesContentBlock["type"]>(message: { content: string | MessagesContentBlock[] }, type: T) {
  if (typeof message.content === "string") return []
  return message.content.filter((block): block is Extract<MessagesContentBlock, { type: T }> => block.type === type)
}

describe("same protocol", () => {
  it("returns requests, responses and events untouched, unknown fields included", async () => {
    const request = { model: "m", max_tokens: 10, messages: [{ role: "user", content: "hi" }], x_future: { a: 1 } }
    assert.deepEqual(translateRequest("messages", "messages", request), request)
    const response = { id: "resp_1", object: "response", created_at: 1, model: "m", status: "completed", output: [], x_future: true }
    assert.deepEqual(translateResponse("responses", "responses", response), response)
    const events = [{ type: "future.event", payload: [1, 2] }]
    assert.deepEqual(await Array.fromAsync(translateStream("responses", "responses", (async function* () { yield* events })())), events)
  })

  it("rejects unknown protocol names", () => {
    // @ts-expect-error JavaScript callers can pass an invalid protocol.
    assert.throws(() => translateRequest("chat", "messages", {}), TypeError)
  })
})

describe("Messages client, Responses upstream", () => {
  const tools = [{ name: "get_weather", description: "Current weather for a city", input_schema: weatherSchema }]
  const firstTurn: MessagesRequest = {
    model: "gpt-5",
    max_tokens: 512,
    system: "Answer in one sentence.",
    tools,
    messages: [{ role: "user", content: "What is the weather in Lisbon?" }],
  }

  function assertFirstRequest(upstream: ResponsesRequest) {
    assert.equal(upstream.model, "gpt-5")
    assert.equal(upstream.max_output_tokens, 512)
    assert.match(JSON.stringify(upstream.input), /weather in Lisbon/)
    assert.match(JSON.stringify([upstream.instructions, upstream.input]), /Answer in one sentence/)
    const tool = upstream.tools?.find((candidate) => candidate.name === "get_weather")
    assert.ok(tool)
    assert.equal(tool.type, "function")
    assert.deepEqual(tool.parameters?.properties, weatherSchema.properties)
  }

  function assertSecondRequest(upstream: ResponsesRequest, callId: string) {
    assert.ok(Array.isArray(upstream.input))
    const [call] = itemsOfType(upstream.input, "function_call")
    const [output] = itemsOfType(upstream.input, "function_call_output")
    assert.equal(call.name, "get_weather")
    assert.deepEqual(JSON.parse(call.arguments), { city: "Lisbon" })
    assert.equal(call.call_id, callId)
    assert.equal(output.call_id, call.call_id)
    assert.match(JSON.stringify(output.output), /19°C and sunny/)
    assert.ok(upstream.input.indexOf(call) < upstream.input.indexOf(output), "the call comes before its output")
  }

  function secondTurn(assistant: MessagesResponse): MessagesRequest {
    const toolUse = blocks(assistant, "tool_use")[0]
    return {
      ...firstTurn,
      messages: [
        ...firstTurn.messages,
        { role: "assistant", content: assistant.content },
        { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "19°C and sunny" }] },
      ],
    }
  }

  it("runs a tool call over two non-streaming turns", () => {
    assertFirstRequest(translateRequest("messages", "responses", firstTurn))

    const toolCall: ResponsesResponse = {
      id: "resp_1",
      object: "response",
      created_at: 1767225600,
      model: "gpt-5",
      status: "completed",
      output: [{ type: "function_call", id: "fc_1", call_id: "call_weather_1", name: "get_weather", arguments: "{\"city\":\"Lisbon\"}", status: "completed" }],
      usage: { input_tokens: 61, output_tokens: 17, total_tokens: 78 },
    }
    const assistant = translateResponse("responses", "messages", toolCall)
    assert.equal(assistant.type, "message")
    assert.equal(assistant.role, "assistant")
    assert.equal(assistant.stop_reason, "tool_use")
    const [toolUse] = blocks(assistant, "tool_use")
    assert.equal(toolUse.id, "call_weather_1")
    assert.equal(toolUse.name, "get_weather")
    assert.deepEqual(toolUse.input, { city: "Lisbon" })
    assert.equal(assistant.usage.input_tokens, 61)
    assert.equal(assistant.usage.output_tokens, 17)

    assertSecondRequest(translateRequest("messages", "responses", secondTurn(assistant)), "call_weather_1")

    const answer: ResponsesResponse = {
      id: "resp_2",
      object: "response",
      created_at: 1767225602,
      model: "gpt-5",
      status: "completed",
      output: [{ type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Lisbon is 19°C and sunny.", annotations: [] }] }],
      usage: { input_tokens: 95, output_tokens: 9, total_tokens: 104 },
    }
    const final = translateResponse("responses", "messages", answer)
    assert.equal(final.type, "message")
    assert.equal(final.stop_reason, "end_turn")
    assert.equal(blocks(final, "text").map((block) => block.text).join(""), "Lisbon is 19°C and sunny.")
  })

  it("runs a tool call over two streaming turns", async () => {
    const created = { id: "resp_1", object: "response", created_at: 1767225600, model: "gpt-5", status: "in_progress", output: [] }
    const call = { type: "function_call", id: "fc_1", call_id: "call_weather_1", name: "get_weather", arguments: "{\"city\":\"Lisbon\"}", status: "completed" }
    const firstStream = [
      { type: "response.created", sequence_number: 0, response: created },
      { type: "response.in_progress", sequence_number: 1, response: created },
      { type: "response.output_item.added", sequence_number: 2, output_index: 0, item: { ...call, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", sequence_number: 3, item_id: "fc_1", output_index: 0, delta: "{\"city\":" },
      { type: "response.function_call_arguments.delta", sequence_number: 4, item_id: "fc_1", output_index: 0, delta: "\"Lisbon\"}" },
      { type: "response.function_call_arguments.done", sequence_number: 5, item_id: "fc_1", output_index: 0, arguments: call.arguments },
      { type: "response.output_item.done", sequence_number: 6, output_index: 0, item: call },
      { type: "response.completed", sequence_number: 7, response: { ...created, status: "completed", output: [call], usage: { input_tokens: 61, output_tokens: 17, total_tokens: 78 } } },
    ]
    const events = await relay("messages", wire(firstStream, { crlf: true }))
    assertMessagesStreamShape(events)
    const assistant = accumulateMessages(events)
    assert.equal(assistant.stop_reason, "tool_use")
    const [toolUse] = blocks(assistant, "tool_use")
    assert.equal(toolUse.name, "get_weather")
    assert.deepEqual(toolUse.input, { city: "Lisbon" })

    assertSecondRequest(translateRequest("messages", "responses", secondTurn(assistant)), toolUse.id)

    const text = { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Lisbon is 19°C and sunny.", annotations: [] }] }
    const created2 = { ...created, id: "resp_2" }
    const part = { type: "output_text", text: "", annotations: [] }
    const secondStream = [
      { type: "response.created", sequence_number: 0, response: created2 },
      { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...text, status: "in_progress", content: [] } },
      { type: "response.content_part.added", sequence_number: 2, item_id: "msg_2", output_index: 0, content_index: 0, part },
      { type: "response.output_text.delta", sequence_number: 3, item_id: "msg_2", output_index: 0, content_index: 0, delta: "Lisbon is 19°C" },
      { type: "response.output_text.delta", sequence_number: 4, item_id: "msg_2", output_index: 0, content_index: 0, delta: " and sunny." },
      { type: "response.output_text.done", sequence_number: 5, item_id: "msg_2", output_index: 0, content_index: 0, text: "Lisbon is 19°C and sunny." },
      { type: "response.content_part.done", sequence_number: 6, item_id: "msg_2", output_index: 0, content_index: 0, part: text.content[0] },
      { type: "response.output_item.done", sequence_number: 7, output_index: 0, item: text },
      { type: "response.completed", sequence_number: 8, response: { ...created2, status: "completed", output: [text], usage: { input_tokens: 95, output_tokens: 9, total_tokens: 104 } } },
    ]
    const finalEvents = await relay("messages", wire(secondStream))
    assertMessagesStreamShape(finalEvents)
    const final = accumulateMessages(finalEvents)
    assert.equal(final.stop_reason, "end_turn")
    assert.equal(blocks(final, "text").map((block) => block.text).join(""), "Lisbon is 19°C and sunny.")
  })
})

describe("Responses client, Messages upstream", () => {
  const firstTurn: ResponsesRequest & { input: ResponsesInputItem[] } = {
    model: "claude-sonnet-5-5",
    max_output_tokens: 512,
    instructions: "Answer in one sentence.",
    tools: [{ type: "function", name: "get_weather", description: "Current weather for a city", parameters: weatherSchema }],
    input: [{ role: "user", content: [{ type: "input_text", text: "What is the weather in Lisbon?" }] }],
  }

  function assertFirstRequest(upstream: MessagesRequest) {
    assert.equal(upstream.model, "claude-sonnet-5-5")
    assert.equal(upstream.max_tokens, 512)
    assert.match(JSON.stringify(upstream.system), /Answer in one sentence/)
    assert.match(JSON.stringify(upstream.messages), /weather in Lisbon/)
    const tool = upstream.tools?.find((candidate) => candidate.name === "get_weather")
    assert.ok(tool)
    assert.deepEqual(tool.input_schema.properties, weatherSchema.properties)
  }

  function assertSecondRequest(upstream: MessagesRequest, callId: string) {
    const messages = upstream.messages
    const assistantIndex = messages.findIndex((message) => blocks(message, "tool_use").length > 0)
    assert.ok(assistantIndex > 0, "the tool call is replayed as an assistant turn")
    const assistant = messages[assistantIndex]
    const result = messages[assistantIndex + 1]
    assert.equal(assistant.role, "assistant")
    const [toolUse] = blocks(assistant, "tool_use")
    assert.equal(toolUse.id, callId)
    assert.equal(toolUse.name, "get_weather")
    assert.deepEqual(toolUse.input, { city: "Lisbon" })
    assert.equal(result.role, "user")
    const [toolResult] = blocks(result, "tool_result")
    assert.equal(toolResult.tool_use_id, toolUse.id)
    assert.match(JSON.stringify(toolResult.content), /19°C and sunny/)
  }

  function secondTurn(output: ResponsesOutputItem[]): ResponsesRequest {
    const [call] = itemsOfType(output, "function_call")
    return { ...firstTurn, input: [...firstTurn.input, ...output, { type: "function_call_output", call_id: call.call_id, output: "19°C and sunny" }] }
  }

  it("needs a token limit for the Messages upstream", () => {
    const { max_output_tokens: _, ...withoutLimit } = firstTurn
    assert.throws(() => translateRequest("responses", "messages", withoutLimit))
    assert.equal(translateRequest("responses", "messages", withoutLimit, { maxTokens: 256 }).max_tokens, 256)
  })

  it("runs a tool call over two non-streaming turns", () => {
    assertFirstRequest(translateRequest("responses", "messages", firstTurn))

    const toolCall: MessagesResponse = {
      id: "msg_01",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [
        { type: "text", text: "Let me check." },
        { type: "tool_use", id: "toolu_01", name: "get_weather", input: { city: "Lisbon" } },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 70, output_tokens: 22 },
    }
    const response = translateResponse("messages", "responses", toolCall)
    assert.equal(response.object, "response")
    assert.equal(response.status, "completed")
    const [call] = itemsOfType(response.output, "function_call")
    assert.equal(call.call_id, "toolu_01")
    assert.equal(call.name, "get_weather")
    assert.deepEqual(JSON.parse(call.arguments), { city: "Lisbon" })
    assert.match(JSON.stringify(itemsOfType(response.output, "message")), /Let me check/)
    assert.equal(response.usage?.input_tokens, 70)
    assert.equal(response.usage?.output_tokens, 22)

    assertSecondRequest(translateRequest("responses", "messages", secondTurn(response.output)), "toolu_01")

    const answer: MessagesResponse = {
      id: "msg_02",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "Lisbon is 19°C and sunny." }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 110, output_tokens: 9 },
    }
    const final = translateResponse("messages", "responses", answer)
    assert.equal(final.status, "completed")
    assert.match(JSON.stringify(itemsOfType(final.output, "message")), /Lisbon is 19°C and sunny\./)
  })

  it("runs a tool call over two streaming turns", async () => {
    const start = { id: "msg_01", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 70, output_tokens: 1 } }
    const firstStream = [
      { type: "message_start", message: start },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "ping" },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me check." } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_01", name: "get_weather", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"city\": \"Lis" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "bon\"}" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 22 } },
      { type: "message_stop" },
    ]
    const events = await relay("responses", wire(firstStream))
    assertResponsesStreamShape(events)
    const completedEvent = events.at(-1)!
    assert.equal(completedEvent.type, "response.completed")
    const completed = completedEvent.response
    const [call] = itemsOfType(completed.output, "function_call")
    assert.equal(call.name, "get_weather")
    assert.deepEqual(JSON.parse(call.arguments), { city: "Lisbon" })
    const streamed = events.filter((event) => event.type === "response.function_call_arguments.delta").map((event) => event.delta).join("")
    assert.deepEqual(JSON.parse(streamed), { city: "Lisbon" })
    const text = events.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta).join("")
    assert.equal(text, "Let me check.")

    assertSecondRequest(translateRequest("responses", "messages", secondTurn(completed.output)), call.call_id)

    const secondStream = [
      { type: "message_start", message: { ...start, id: "msg_02" } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Lisbon is 19°C" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " and sunny." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ]
    const finalEvents = await relay("responses", wire(secondStream, { crlf: true }))
    assertResponsesStreamShape(finalEvents)
    const finalEvent = finalEvents.at(-1)!
    assert.equal(finalEvent.type, "response.completed")
    const final = finalEvent.response
    assert.equal(final.status, "completed")
    assert.match(JSON.stringify(itemsOfType(final.output, "message")), /Lisbon is 19°C and sunny\./)
  })
})

it("exposes a failed Responses reply as a typed Messages error", () => {
  const reply = translateResponse("responses", "messages", {
    id: "resp_1", object: "response", created_at: 1, model: "m", status: "failed",
    output: [], error: { code: "rate_limit_exceeded", message: "Too many requests" },
  })
  assert.equal(reply.type, "error")
  assert.equal(reply.error.type, "rate_limit_error")
  assert.equal(translateResponse("messages", "responses", reply).status, "failed")
})

it("batches translated deltas and cancels a pending upstream read", async () => {
  const started = Promise.withResolvers<void>()
  let cancelled: unknown
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('event: response.output_text.delta\ndata: {"delta":"hi","output_index":0}\n\n'.repeat(2)))
    },
    pull() {
      started.resolve()
    },
    cancel(reason) {
      cancelled = reason
    },
  }, { highWaterMark: 0 })
  const events = translateStream("responses", "messages", readResponsesStream(body))
  const reader = writeMessagesStream(events).getReader()
  const first = new TextDecoder().decode((await reader.read()).value)
  assert.equal(first.match(/event: content_block_delta/g)?.length, 2)
  const pending = reader.read()
  await started.promise
  await reader.cancel("client closed")
  assert.equal((await pending).done, true)
  assert.equal(cancelled, "client closed")
  assert.equal(body.locked, false)
})

it("stops translating at a terminal event even when more data shares its chunk", async () => {
  const input = 'event: message_start\ndata: {"message":{"id":"msg_1"}}\n\nevent: message_stop\ndata: {}\n\ndata: invalid\n\n'
  const events = translateStream("messages", "responses", readMessagesStream(new Response(input).body!))
  const reader = writeResponsesStream(events).getReader()
  const first = new TextDecoder().decode((await reader.read()).value)
  assert.match(first, /event: response.created/)
  assert.match(first, /event: response.completed/)
  assert.equal((await reader.read()).done, true)
})

describe("cut off upstream responses", () => {
  it("writes a Messages error after the last partial delta", async () => {
    const events = await relay("messages", wire([{ type: "response.output_text.delta", delta: "Hel" }]))
    assert.equal(events.at(-1)?.type, "error")
    assert.ok(!events.some(event => event.type === "message_stop"))
  })

  it("writes response.failed for a truncated Messages body", async () => {
    const events = await relay("responses", wire([{ type: "ping" }]))
    assert.equal(events.at(-1)?.type, "response.failed")
  })

  it("rejects truncated same-protocol streams unless the hook requests EOF", async () => {
    const delta = { type: "response.output_text.delta", delta: "Hel" }
    const source = () => readResponsesStream(wire([delta]))
    const errors: unknown[] = []
    const truncatedRelay = translateStream("responses", "responses", source(), {
      onSourceError(error) { errors.push(error) },
    })
    await assert.rejects(Array.fromAsync(truncatedRelay), error => error instanceof TruncatedStreamError && error === errors[0])
    assert.equal(errors.length, 1)

    const recovered = translateStream("responses", "responses", source(), {
      onSourceError(error) {
        errors.push(error)
        return "eof"
      },
    })
    assert.deepEqual(await Array.fromAsync(recovered), [delta])
    assert.ok(errors[1] instanceof TruncatedStreamError)
  })

  it("propagates unrelated transport errors", async () => {
    const cause = new Error("transport")
    async function* broken() {
      yield new Uint8Array()
      throw cause
    }
    await assert.rejects(relay("messages", broken()), cause)
  })

  it("preserves batching with onEvent and converts source errors when onSourceError returns eof", async () => {
    const seen: string[] = []
    const deltas = 'event: response.output_text.delta\ndata: {"delta":"hi","output_index":0}\n\n'.repeat(20)
    const malformed = `${deltas}event: response.output_text.delta\ndata: {bad json\n\n`
    const events = translateStream("responses", "messages", readResponsesStream(new Response(malformed).body!), {
      onSourceError: () => "eof",
      onEvent(event) {
        seen.push(event.type)
      },
    })
    const reader = writeMessagesStream(events).getReader()
    const chunks: string[] = []
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      chunks.push(new TextDecoder().decode(next.value))
    }
    // 20 deltas fit in one 16 KB batch; error event is emitted at EOF without shattering per-event.
    assert.ok(chunks.length <= 3, `expected batched output, got ${chunks.length} chunks`)
    assert.equal(seen.filter(t => t === "content_block_delta").length, 20)
    assert.equal(seen.at(-1), "error")
    assert.match(chunks.join(""), /event: error/)
  })
})
