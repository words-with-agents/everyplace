import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { UnsupportedFeatureError, type Payload } from "../src/contract.ts"
import { isRecord } from "../src/fields.ts"
import { writeGeminiStream } from "../src/gemini.ts"
import {
  fromMessagesRequest, fromMessagesResponse, fromMessagesStream, toMessagesRequest, toMessagesResponse, toMessagesStream,
} from "../src/gemini/index.ts"
import { openApiToJsonSchema } from "../src/gemini/request.ts"
import { readMessagesStream } from "../src/messages.ts"
import { REDACTED_PREFIX } from "../src/r2m/shared.ts"

async function* from(events: Payload[]): AsyncIterable<Payload> {
  yield* events
}

async function collect(events: AsyncIterable<Payload>): Promise<Payload[]> {
  const out: Payload[] = []
  for await (const event of events) out.push(event)
  return out
}

function unsupported(path: string) {
  return (error: unknown) => error instanceof UnsupportedFeatureError && error.path === path
}

function dropped(run: (onDropped: (path: string) => void) => unknown): string[] {
  const paths: string[] = []
  run((path) => paths.push(path))
  return paths
}

const user = (...parts: Payload[]): Payload => ({ role: "user", parts })
const model = (...parts: Payload[]): Payload => ({ role: "model", parts })

describe("toMessagesRequest", () => {
  it("translates text, instructions and generationConfig", () => {
    const out = toMessagesRequest({
      model: "models/gemini-3-pro",
      systemInstruction: { parts: [{ text: "Be brief." }, { text: "Use English." }] },
      contents: [user({ text: "Hi" }), model({ text: "Hello" }), { parts: [{ text: "Again" }] }],
      generationConfig: { maxOutputTokens: 256, temperature: 0.2, topP: 0.9, topK: 40, stopSequences: ["END"] },
    })
    assert.deepEqual(out, {
      model: "gemini-3-pro",
      max_tokens: 256,
      system: "Be brief.\nUse English.",
      messages: [
        { role: "user", content: [{ type: "text", text: "Hi" }] },
        { role: "assistant", content: [{ type: "text", text: "Hello" }] },
        { role: "user", content: [{ type: "text", text: "Again" }] },
      ],
      temperature: 0.2,
      top_p: 0.9,
      top_k: 40,
      stop_sequences: ["END"],
    })
  })

  it("leaves max_tokens and model absent unless options supply them", () => {
    const body = { contents: [user({ text: "Hi" })] }
    const bare = toMessagesRequest(body)
    assert.equal("max_tokens" in bare, false)
    assert.equal("model" in bare, false)
    assert.deepEqual(toMessagesRequest(body, { maxTokens: 1000, model: "claude-x" }), { ...bare, model: "claude-x", max_tokens: 1000 })
    assert.equal(toMessagesRequest({ ...body, generationConfig: { maxOutputTokens: 50 } }, { maxTokens: 1000 }).max_tokens, 50)
  })

  it("pairs parallel calls without ids with their results by name and order", () => {
    const out = toMessagesRequest({
      contents: [
        user({ text: "Weather in Paris and Rome?" }),
        model({ functionCall: { name: "weather", args: { city: "Paris" } } }, { functionCall: { name: "weather", args: { city: "Rome" } } }, { functionCall: { name: "time" } }),
        user({ text: "here you go" }, { functionResponse: { name: "time", response: { output: "noon" } } }),
        { role: "function", parts: [{ functionResponse: { name: "weather", response: { result: "sunny" } } }, { functionResponse: { name: "weather", response: { temp: 20 } } }] },
      ],
    })
    const messages = out.messages as Payload[]
    const calls = (messages[1]!.content as Payload[]).map((block) => block.id)
    assert.equal(new Set(calls).size, 3)
    assert.deepEqual(messages[1]!.content, [
      { type: "tool_use", id: calls[0], name: "weather", input: { city: "Paris" } },
      { type: "tool_use", id: calls[1], name: "weather", input: { city: "Rome" } },
      { type: "tool_use", id: calls[2], name: "time", input: {} },
    ])
    assert.deepEqual(messages[2], {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: calls[2], content: "noon" },
        { type: "tool_result", tool_use_id: calls[0], content: "sunny" },
        { type: "tool_result", tool_use_id: calls[1], content: "{\"temp\":20}" },
        { type: "text", text: "here you go" },
      ],
    })
    // Ids are stable, so a resent history keeps Messages prompt caching.
    assert.deepEqual(toMessagesRequest({ contents: [user({ text: "a" }), model({ functionCall: { name: "time" } })] }).messages, toMessagesRequest({ contents: [user({ text: "a" }), model({ functionCall: { name: "time" } })] }).messages)
  })

  it("matches results by id, sanitizes ids and marks errors", () => {
    const out = toMessagesRequest({
      contents: [
        user({ text: "go" }),
        model({ functionCall: { id: "call:1", name: "a", args: {} } }, { functionCall: { id: "call:2", name: "a", args: {} } }),
        user({ functionResponse: { id: "call:2", name: "a", response: { error: "boom" } } }, { functionResponse: { id: "call:1", name: "a", response: {} } }),
      ],
    })
    assert.deepEqual((out.messages as Payload[])[2], {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_2", is_error: true, content: "boom" },
        { type: "tool_result", tool_use_id: "call_1" },
      ],
    })
    assert.throws(() => toMessagesRequest({ contents: [user({ functionResponse: { name: "missing", response: {} } })] }), unsupported("contents.0.parts.0.functionResponse.name"))
  })

  it("resolves 2,000 colliding call ids while skipping pre-existing explicit suffixed ids", () => {
    const parts: Payload[] = [
      { functionCall: { id: "call_a_2", name: "a", args: {} } },
      { functionCall: { id: "call_a_3", name: "a", args: {} } },
      { functionCall: { id: "call_a_5", name: "a", args: {} } },
    ]
    const rawIds: string[] = []
    for (let i = 0; i < 2000; i++) {
      const id = `call${String.fromCodePoint(0x0100 + i)}a`
      rawIds.push(id)
      parts.push({ functionCall: { id, name: "a", args: {} } })
    }
    const out = toMessagesRequest({
      contents: [
        user({ text: "go" }),
        model(...parts),
        user(
          { functionResponse: { id: rawIds[0]!, name: "a", response: { output: "1" } } },
          { functionResponse: { id: rawIds[1]!, name: "a", response: { output: "2" } } },
          { functionResponse: { id: rawIds[2]!, name: "a", response: { output: "3" } } },
          { functionResponse: { id: rawIds[1999]!, name: "a", response: { output: "last" } } },
        ),
      ],
    })
    const messages = Array.isArray(out.messages) ? out.messages : []
    const toolUses = Array.isArray(messages[1]?.content) ? messages[1].content : []
    const assigned = toolUses.map((block: Payload) => block.id)

    const expected = ["call_a_2", "call_a_3", "call_a_5", "call_a", "call_a_4", "call_a_6"]
    for (let n = 7; expected.length < 2003; n++) expected.push(`call_a_${n}`)
    assert.deepEqual(assigned, expected)

    const results = Array.isArray(messages[2]?.content) ? messages[2].content : []
    assert.deepEqual(results.map((block: Payload) => block.tool_use_id), ["call_a", "call_a_4", "call_a_6", "call_a_2003"])
  })

  it("carries multimodal function responses as tool_result content", () => {
    const out = toMessagesRequest({
      contents: [
        user({ text: "shot" }),
        model({ functionCall: { name: "screenshot" } }),
        user({ functionResponse: { name: "screenshot", response: { output: "done" }, parts: [{ inlineData: { mimeType: "image/png", data: "AAA" } }] } }),
      ],
    })
    assert.deepEqual(((out.messages as Payload[])[2]!.content as Payload[])[0]!.content, [
      { type: "text", text: "done" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
    ])
  })

  it("merges thought parts into signed thinking and drops unsigned ones", () => {
    const paths = dropped((onDropped) => {
      const out = toMessagesRequest({
        contents: [
          user({ text: "q" }),
          model({ text: "Let me ", thought: true }, { text: "think.", thought: true }, { text: "", thought: true, thoughtSignature: "sig-1" }, { text: "Answer" }),
          user({ text: "q2" }),
          model({ text: "unsigned", thought: true }, { text: "A2", thoughtSignature: "gemini-only" }, { text: "", thought: true, thoughtSignature: `${REDACTED_PREFIX}opaque` }),
        ],
      }, { onDropped })
      const messages = out.messages as Payload[]
      assert.deepEqual(messages[1]!.content, [{ type: "thinking", thinking: "Let me think.", signature: "sig-1" }, { type: "text", text: "Answer" }])
      assert.deepEqual(messages[3]!.content, [{ type: "text", text: "A2" }, { type: "redacted_thinking", data: "opaque" }])
    })
    // A signature Gemini issued on a plain part means nothing to Messages.
    assert.deepEqual(paths, ["contents.3.parts.1.thoughtSignature", "contents.3.parts.0"])
  })

  it("translates images and rejects media Messages cannot fetch", () => {
    const out = toMessagesRequest({
      contents: [user(
        { inlineData: { mimeType: "image/jpeg", data: "/9j/" } },
        { fileData: { mimeType: "image/png", fileUri: "https://example.com/a.png" } },
        { inlineData: { mimeType: "application/pdf", data: "JVBE" } },
        { inlineData: { mimeType: "text/plain", data: btoa("hello") } },
      )],
    })
    assert.deepEqual((out.messages as Payload[])[0]!.content, [
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/" } },
      { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBE" } },
      { type: "document", source: { type: "text", media_type: "text/plain", data: "hello" } },
    ])
    assert.throws(() => toMessagesRequest({ contents: [user({ fileData: { mimeType: "image/png", fileUri: "gs://bucket/a.png" } })] }), unsupported("contents.0.parts.0.fileData.fileUri"))
    assert.throws(() => toMessagesRequest({ contents: [user({ inlineData: { mimeType: "audio/wav", data: "x" } })] }), unsupported("contents.0.parts.0.inlineData.mimeType"))
    assert.throws(() => toMessagesRequest({ contents: [model({ inlineData: { mimeType: "image/png", data: "x" } })] }), unsupported("contents.0.parts.0"))
  })

  it("translates function declarations, OpenAPI schemas and tool config", () => {
    const out = toMessagesRequest({
      contents: [user({ text: "Hi" })],
      tools: [{ functionDeclarations: [
        { name: "a", description: "A", parameters: { type: "OBJECT", properties: { n: { type: "INTEGER", nullable: true }, tags: { type: "ARRAY", items: { type: "STRING" }, maxItems: "3" } }, required: ["n"], propertyOrdering: ["n", "tags"] } },
        { name: "b", parametersJsonSchema: { type: "object", properties: { q: { type: "string" } } } },
        { name: "c" },
      ] }],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["b"] } },
    })
    assert.deepEqual(out.tools, [
      { name: "a", description: "A", input_schema: { type: "object", properties: { n: { type: ["integer", "null"] }, tags: { type: "array", items: { type: "string" }, maxItems: 3 } }, required: ["n"] } },
      { name: "b", input_schema: { type: "object", properties: { q: { type: "string" } } } },
      { name: "c", input_schema: { type: "object", properties: {} } },
    ])
    assert.deepEqual(out.tool_choice, { type: "tool", name: "b" })
    const tools = [{ functionDeclarations: [{ name: "a" }, { name: "b" }, { name: "c" }] }]
    const choice = (functionCallingConfig: Payload) => toMessagesRequest({ contents: [user({ text: "x" })], tools, toolConfig: { functionCallingConfig } }).tool_choice
    assert.deepEqual(choice({ mode: "AUTO" }), { type: "auto" })
    assert.deepEqual(choice({ mode: "ANY" }), { type: "any" })
    assert.deepEqual(choice({ mode: "NONE" }), { type: "none" })
    assert.throws(() => choice({ mode: "ANY", allowedFunctionNames: ["a", "b"] }), unsupported("toolConfig.functionCallingConfig.allowedFunctionNames"))
    assert.throws(() => toMessagesRequest({ contents: [user({ text: "x" })], tools: [{ googleSearch: {} }] }), unsupported("tools.0.googleSearch"))
    assert.throws(() => toMessagesRequest({ contents: [user({ text: "x" })], tools: [{ functionDeclarations: [{ name: "a", behavior: "NON_BLOCKING" }] }] }), unsupported("tools.0.functionDeclarations.0.behavior"))
  })

  it("maps thinking config to adaptive effort or a manual budget", () => {
    const body = (thinkingConfig: Payload, extra: Payload = {}) => ({ contents: [user({ text: "x" })], generationConfig: { maxOutputTokens: 4000, thinkingConfig, ...extra } })
    const adaptive = toMessagesRequest(body({ thinkingLevel: "HIGH", includeThoughts: true }))
    assert.deepEqual([adaptive.thinking, adaptive.output_config], [{ type: "adaptive" }, { effort: "high" }])
    assert.deepEqual(toMessagesRequest(body({ thinkingBudget: 2048 })).output_config, { effort: "medium" })
    assert.equal(toMessagesRequest(body({ thinkingBudget: 0 })).thinking, undefined)
    assert.deepEqual(toMessagesRequest(body({ thinkingBudget: 2048 }), { messagesThinking: "manual" }).thinking, { type: "enabled", budget_tokens: 2048 })
    assert.deepEqual(toMessagesRequest(body({ thinkingLevel: "HIGH" }), { messagesThinking: "manual" }).thinking, { type: "enabled", budget_tokens: 3999 })
    assert.throws(() => toMessagesRequest(body({ thinkingBudget: 2048 }, { temperature: 0.5 })), unsupported("generationConfig.temperature"))
  })

  it("translates structured output", () => {
    const schema = { type: "object", properties: { a: { type: "string" } } }
    assert.deepEqual(toMessagesRequest({ contents: [user({ text: "x" })], generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema } }).output_config, { format: { type: "json_schema", schema } })
    assert.deepEqual(toMessagesRequest({ contents: [user({ text: "x" })], generationConfig: { responseMimeType: "application/json", responseSchema: { type: "OBJECT", properties: { a: { type: "STRING" } } } } }).output_config, { format: { type: "json_schema", schema } })
    assert.throws(() => toMessagesRequest({ contents: [user({ text: "x" })], generationConfig: { responseMimeType: "application/json" } }), unsupported("generationConfig.responseMimeType"))
  })

  it("rejects features Messages lacks and reports what it drops", () => {
    const base = { contents: [user({ text: "x" })] }
    assert.throws(() => toMessagesRequest({ ...base, cachedContent: "cachedContents/1" }), unsupported("cachedContent"))
    assert.throws(() => toMessagesRequest({ ...base, generationConfig: { candidateCount: 2 } }), unsupported("generationConfig.candidateCount"))
    assert.throws(() => toMessagesRequest({ ...base, generationConfig: { responseModalities: ["IMAGE"] } }), unsupported("generationConfig.responseModalities"))
    assert.throws(() => toMessagesRequest({ contents: [model({ executableCode: { code: "1" } })] }), unsupported("contents.0.parts.0.executableCode"))
    assert.throws(() => toMessagesRequest({ contents: [] }), unsupported("contents"))
    assert.throws(() => toMessagesRequest({ ...base, safetySettings: [{}] }), unsupported("safetySettings"))
    const paths = dropped((onDropped) => toMessagesRequest({ ...base, generationConfig: { seed: 1 }, futureField: 1 }, { onDropped }))
    assert.deepEqual(paths, ["futureField", "generationConfig.seed"])
  })
})

describe("fromMessagesRequest", () => {
  it("translates system, sampling, tools and thinking", () => {
    const out = fromMessagesRequest({
      model: "gemini-3-pro",
      max_tokens: 1024,
      system: [{ type: "text", text: "Be brief." }],
      messages: [{ role: "user", content: "Hi" }],
      temperature: 0.3,
      top_p: 0.8,
      top_k: 10,
      stop_sequences: ["X"],
      tools: [{ name: "a", description: "A", input_schema: { type: "object", properties: {} } }],
      tool_choice: { type: "tool", name: "a" },
      thinking: { type: "enabled", budget_tokens: 2000 },
      output_config: { format: { type: "json_schema", schema: { type: "object" } } },
      stream: true,
    })
    assert.deepEqual(out, {
      model: "gemini-3-pro",
      systemInstruction: { parts: [{ text: "Be brief." }] },
      contents: [{ role: "user", parts: [{ text: "Hi" }] }],
      tools: [{ functionDeclarations: [{ name: "a", description: "A", parametersJsonSchema: { type: "object", properties: {} } }] }],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["a"] } },
      generationConfig: {
        maxOutputTokens: 1024, temperature: 0.3, topP: 0.8, topK: 10, stopSequences: ["X"],
        thinkingConfig: { includeThoughts: true, thinkingBudget: 2000 },
        responseMimeType: "application/json", responseJsonSchema: { type: "object" },
      },
    })
    assert.deepEqual(fromMessagesRequest({ messages: [{ role: "user", content: "x" }], thinking: { type: "adaptive" }, output_config: { effort: "high" } }).generationConfig, { thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } })
  })

  it("resolves function response names from history and keeps signatures", () => {
    const out = fromMessagesRequest({
      max_tokens: 100,
      messages: [
        { role: "user", content: [{ type: "text", text: "go" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }] },
        { role: "assistant", content: [
          { type: "thinking", thinking: "plan", signature: "s-plan" },
          { type: "thinking", thinking: "", signature: "s-call" },
          { type: "tool_use", id: "toolu_1", name: "a", input: { x: 1 } },
          { type: "tool_use", id: "toolu_gemini_7", name: "b", input: {} },
        ] },
        { role: "user", content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "ok" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "BBB" } }] },
          { type: "tool_result", tool_use_id: "toolu_gemini_7", content: "bad", is_error: true },
        ] },
        { role: "assistant", content: [{ type: "text", text: "done" }, { type: "thinking", thinking: "", signature: "s-end" }] },
      ],
    })
    assert.deepEqual(out.contents, [
      { role: "user", parts: [{ text: "go" }, { inlineData: { mimeType: "image/png", data: "AAA" } }] },
      { role: "model", parts: [
        { text: "plan", thought: true, thoughtSignature: "s-plan" },
        { functionCall: { name: "a", args: { x: 1 }, id: "toolu_1" }, thoughtSignature: "s-call" },
        { functionCall: { name: "b", args: {} } },
      ] },
      { role: "user", parts: [
        { functionResponse: { name: "a", response: { output: "ok" }, id: "toolu_1", parts: [{ inlineData: { mimeType: "image/png", data: "BBB" } }] } },
        { functionResponse: { name: "b", response: { error: "bad" } } },
      ] },
      { role: "model", parts: [{ text: "done" }, { text: "", thoughtSignature: "s-end" }] },
    ])
    assert.throws(() => fromMessagesRequest({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "nope" }] }] }), unsupported("messages.0.content.0.tool_use_id"))
  })

  it("rejects server tools and Messages-only state", () => {
    assert.throws(() => fromMessagesRequest({ messages: [{ role: "user", content: "x" }], tools: [{ type: "web_search_20250305", name: "web_search" }] }), unsupported("tools.0.type"))
    assert.throws(() => fromMessagesRequest({ messages: [{ role: "user", content: "x" }], mcp_servers: [{}] }), unsupported("mcp_servers"))
    const paths = dropped((onDropped) => fromMessagesRequest({ messages: [{ role: "assistant", content: [{ type: "redacted_thinking", data: "x" }] }], metadata: { user_id: "u" } }, { onDropped }))
    assert.deepEqual(paths, ["metadata.user_id", "messages.0.content.0"])
  })
})

describe("toMessagesResponse", () => {
  it("translates text, thoughts, calls and usage", () => {
    const out = toMessagesResponse({
      responseId: "r1",
      modelVersion: "gemini-3-pro",
      candidates: [{
        index: 0,
        finishReason: "STOP",
        content: { role: "model", parts: [
          { text: "Thinking", thought: true },
          { text: "Checking.", thoughtSignature: "s-text" },
          { functionCall: { id: "c1", name: "a", args: { x: 1 } }, thoughtSignature: "s-call" },
          { functionCall: { name: "b" } },
        ] },
      }],
      usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 10, thoughtsTokenCount: 5, totalTokenCount: 115 },
    })
    const content = out.content as Payload[]
    assert.match(content[5]!.id as string, /^toolu_gemini_/)
    assert.deepEqual(out, {
      id: "msg_r1",
      type: "message",
      role: "assistant",
      model: "gemini-3-pro",
      content: [
        { type: "thinking", thinking: "Thinking", signature: "" },
        { type: "thinking", thinking: "", signature: "s-text" },
        { type: "text", text: "Checking." },
        { type: "thinking", thinking: "", signature: "s-call" },
        { type: "tool_use", id: "c1", name: "a", input: { x: 1 } },
        { type: "tool_use", id: content[5]!.id, name: "b", input: {} },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 60, output_tokens: 15, cache_read_input_tokens: 40 },
    })
  })

  it("round-trips Gemini signatures through a Messages client", () => {
    const parts = [
      { text: "Checking.", thoughtSignature: "s-text" },
      { functionCall: { id: "c1", name: "a", args: { x: 1 } }, thoughtSignature: "s-call" },
      { functionCall: { name: "b", args: {} } },
    ]
    const messages = toMessagesResponse({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] })
    const back = fromMessagesRequest({ messages: [{ role: "user", content: "x" }, { role: "assistant", content: messages.content }] })
    assert.deepEqual((back.contents as Payload[])[1], { role: "model", parts })
  })

  it("maps finish reasons, blocked prompts and errors", () => {
    const finish = (finishReason: string) => toMessagesResponse({ candidates: [{ content: { parts: [{ text: "x" }] }, finishReason }] })
    assert.equal(finish("MAX_TOKENS").stop_reason, "max_tokens")
    assert.equal(finish("SAFETY").stop_reason, "refusal")
    assert.deepEqual(dropped((onDropped) => toMessagesResponse({ candidates: [{ finishReason: "OTHER" }] }, { onDropped })), ["candidates.0.finishReason"])
    assert.deepEqual(finish("MALFORMED_FUNCTION_CALL"), { type: "error", error: { type: "api_error", message: "Gemini finished with MALFORMED_FUNCTION_CALL" } })
    const blocked = toMessagesResponse({ promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 3 } })
    assert.deepEqual([blocked.stop_reason, blocked.content], ["refusal", []])
    assert.deepEqual(toMessagesResponse({ error: { code: 429, message: "slow down", status: "RESOURCE_EXHAUSTED" } }), { type: "error", error: { type: "rate_limit_error", message: "slow down" } })
  })
})

describe("fromMessagesResponse", () => {
  it("translates content, stop reason and usage", () => {
    const out = fromMessagesResponse({
      id: "msg_abc",
      type: "message",
      role: "assistant",
      model: "claude-x",
      content: [
        { type: "thinking", thinking: "hmm", signature: "s1" },
        { type: "redacted_thinking", data: "opaque" },
        { type: "text", text: "Hi" },
        { type: "tool_use", id: "toolu_1", name: "a", input: { x: 1 } },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 7 },
    })
    assert.deepEqual(out, {
      candidates: [{
        content: { role: "model", parts: [
          { text: "hmm", thought: true, thoughtSignature: "s1" },
          { text: "", thought: true, thoughtSignature: `${REDACTED_PREFIX}opaque` },
          { text: "Hi" },
          { functionCall: { name: "a", args: { x: 1 }, id: "toolu_1" } },
        ] },
        finishReason: "STOP",
        index: 0,
      }],
      usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 7, totalTokenCount: 24, cachedContentTokenCount: 5 },
      modelVersion: "claude-x",
      responseId: "abc",
    })
    // A Gemini client sending that history back reaches Messages unchanged.
    const back = toMessagesRequest({ contents: [user({ text: "q" }), (out.candidates as Payload[])[0]!.content as Payload] })
    assert.deepEqual((back.messages as Payload[])[1]!.content, [
      { type: "thinking", thinking: "hmm", signature: "s1" },
      { type: "redacted_thinking", data: "opaque" },
      { type: "text", text: "Hi" },
      { type: "tool_use", id: "toolu_1", name: "a", input: { x: 1 } },
    ])
  })

  it("maps stop reasons and errors", () => {
    const stop = (stop_reason: string) => ((fromMessagesResponse({ content: [], stop_reason, usage: {} }).candidates as Payload[])[0]!.finishReason)
    assert.equal(stop("max_tokens"), "MAX_TOKENS")
    assert.equal(stop("refusal"), "SAFETY")
    assert.throws(() => stop("pause_turn"), unsupported("stop_reason"))
    assert.deepEqual(fromMessagesResponse({ type: "error", error: { type: "overloaded_error", message: "busy" } }), { error: { code: 503, message: "busy", status: "UNAVAILABLE" } })
  })
})

const chunk = (parts: Payload[], extra: Payload = {}): Payload => ({ candidates: [{ content: { role: "model", parts }, index: 0, ...extra }], modelVersion: "gemini-3-pro", responseId: "r1" })

describe("toMessagesStream", () => {
  it("streams thoughts, text and calls as Messages events", async () => {
    const events = await collect(toMessagesStream(from([
      { ...chunk([{ text: "Hmm ", thought: true }]), usageMetadata: { promptTokenCount: 9 } },
      chunk([{ text: "ok", thought: true, thoughtSignature: "s1" }, { text: "Hel" }]),
      chunk([{ text: "lo" }]),
      chunk([{ functionCall: { id: "c1", name: "a", args: { x: 1 } }, thoughtSignature: "s2" }]),
      { ...chunk([{ text: "" }], { finishReason: "STOP" }), usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, thoughtsTokenCount: 2 } },
    ])))
    assert.deepEqual(events, [
      { type: "message_start", message: { id: "msg_r1", type: "message", role: "assistant", model: "gemini-3-pro", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, output_tokens: 0, cache_read_input_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hmm " } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "ok" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "s1" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hel" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" } },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 2, delta: { type: "signature_delta", signature: "s2" } },
      { type: "content_block_stop", index: 2 },
      { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "c1", name: "a", input: {} } },
      { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: "{\"x\":1}" } },
      { type: "content_block_stop", index: 3 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { input_tokens: 9, output_tokens: 6, cache_read_input_tokens: 0 } },
      { type: "message_stop" },
    ])
  })

  it("reports errors, truncation and blocked prompts", async () => {
    assert.deepEqual(await collect(toMessagesStream(from([{ error: { code: 400, message: "bad", status: "INVALID_ARGUMENT" } }]))), [{ type: "error", error: { type: "invalid_request_error", message: "bad" } }])
    const truncated = await collect(toMessagesStream(from([chunk([{ text: "Hi" }])])))
    assert.deepEqual(truncated.at(-1), { type: "error", error: { type: "api_error", message: "Gemini stream ended before finishReason" } })
    const malformed = await collect(toMessagesStream(from([chunk([], { finishReason: "MALFORMED_FUNCTION_CALL" })])))
    assert.equal((malformed.at(-1)!.error as Payload).type, "api_error")
    const blocked = await collect(toMessagesStream(from([{ promptFeedback: { blockReason: "SAFETY" } }])))
    assert.deepEqual(blocked.slice(1).map((event) => event.type), ["message_delta", "message_stop"])
    assert.equal((blocked[1]!.delta as Payload).stop_reason, "refusal")
  })
})

const messagesEvents: Payload[] = [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-x", content: [], usage: { input_tokens: 12, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Let me " } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "see." } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi " } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "there" } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "a", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"x\":" } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "1}" } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } },
  { type: "message_stop" },
]

describe("fromMessagesStream", () => {
  it("streams deltas as chunks and buffers call arguments until the block stops", async () => {
    const chunks = await collect(fromMessagesStream(from(messagesEvents)))
    const meta = { modelVersion: "claude-x", responseId: "1" }
    const part = (parts: Payload[]) => ({ candidates: [{ content: { role: "model", parts }, index: 0 }], ...meta })
    assert.deepEqual(chunks, [
      part([{ text: "Let me ", thought: true }]),
      part([{ text: "see.", thought: true }]),
      part([{ text: "", thought: true, thoughtSignature: "sig" }]),
      part([{ text: "Hi " }]),
      part([{ text: "there" }]),
      part([{ functionCall: { id: "toolu_1", name: "a", args: { x: 1 } } }]),
      {
        candidates: [{ content: { role: "model", parts: [{ text: "" }] }, index: 0, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 20, totalTokenCount: 32 },
        ...meta,
      },
    ])
  })

  it("survives a Gemini client resending the streamed parts", async () => {
    const chunks = await collect(fromMessagesStream(from(messagesEvents)))
    const parts = chunks.flatMap((entry) => (((entry.candidates as Payload[])[0]!.content as Payload).parts as Payload[]))
    const back = toMessagesRequest({ contents: [user({ text: "q" }), model(...parts)] })
    assert.deepEqual((back.messages as Payload[])[1]!.content, [
      { type: "thinking", thinking: "Let me see.", signature: "sig" },
      { type: "text", text: "Hi " },
      { type: "text", text: "there" },
      { type: "tool_use", id: "toolu_1", name: "a", input: { x: 1 } },
    ])
  })

  it("round-trips through toMessagesStream", async () => {
    const events = await collect(toMessagesStream(fromMessagesStream(from(messagesEvents))))
    const text = events.filter((event) => isDelta(event, "text_delta")).map((event) => (event.delta as Payload).text).join("")
    const thinking = events.filter((event) => isDelta(event, "thinking_delta")).map((event) => (event.delta as Payload).thinking).join("")
    assert.deepEqual([thinking, text], ["Let me see.", "Hi there"])
    assert.deepEqual(events.at(-2), { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { input_tokens: 12, output_tokens: 20, cache_read_input_tokens: 0 } })
  })

  it("forwards errors and reports truncation", async () => {
    const start = messagesEvents[0]!
    assert.deepEqual(await collect(fromMessagesStream(from([start, { type: "error", error: { type: "rate_limit_error", message: "slow" } }]))), [{ error: { code: 429, message: "slow", status: "RESOURCE_EXHAUSTED" } }])
    assert.deepEqual((await collect(fromMessagesStream(from(messagesEvents.slice(0, 8))))).at(-1), { error: { code: 500, message: "Messages stream ended before message_stop", status: "INTERNAL" } })
    await assert.rejects(collect(fromMessagesStream(from([...messagesEvents.slice(0, 11), { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{oops" } }, { type: "content_block_stop", index: 2 }]))), unsupported("content_block_delta.delta.partial_json"))
  })
})

function isDelta(event: Payload, type: string): boolean {
  return event.type === "content_block_delta" && (event.delta as Payload).type === type
}

it("rejects unrepresentable thought controls and inherited mapping keys", () => {
  const request = (thinkingConfig: Payload) => toMessagesRequest({ contents: [user({ text: "hi" })], generationConfig: { thinkingConfig } })
  assert.throws(() => request({ thinkingLevel: "constructor" }), unsupported("generationConfig.thinkingConfig.thinkingLevel"))
  assert.throws(() => request({ thinkingLevel: "HIGH", includeThoughts: false }), unsupported("generationConfig.thinkingConfig.includeThoughts"))
  assert.deepEqual(fromMessagesResponse({ type: "error", error: { type: "constructor", message: "x" } }).error,
    { code: 500, status: "INTERNAL", message: "x" })
})

it("resolves mixed id/nameless tool calls in order and preserves multibyte base64 documents", () => {
  const out = toMessagesRequest({
    contents: [
      user({ text: "go" }),
      model(
        { functionCall: { id: "c1", name: "dup", args: { n: 1 } } },
        { functionCall: { name: "dup", args: { n: 2 } } },
        { functionCall: { id: "c2", name: "dup", args: { n: 3 } } },
      ),
      user(
        // Unknown id falls back to the unanswered nameless call with matching name.
        { functionResponse: { id: "unseen", name: "dup", response: { output: "second" } } },
        // Response without id matches the earliest remaining unanswered call by name (c1).
        { functionResponse: { name: "dup", response: { output: "first" } } },
        { functionResponse: { id: "c2", name: "dup", response: { output: "third" } } },
      ),
    ],
  })
  const messages = out.messages as Payload[]
  const callIds = (messages[1]!.content as Payload[]).map((b) => b.id)
  assert.deepEqual((messages[2]!.content as Payload[]).map((b) => [b.tool_use_id, b.content]), [
    [callIds[1], "second"],
    [callIds[0], "first"],
    [callIds[2], "third"],
  ])

  const text = "héllo 日本語 🚀 ".repeat(500)
  const geminiReq = fromMessagesRequest({
    messages: [{ role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: text } }] }],
  })
  const back = toMessagesRequest(geminiReq)
  assert.equal((((back.messages as Payload[])[0]!.content as Payload[])[0]!.source as Payload).data, text)
})

it("stops translating batched Gemini streams at message_stop even with trailing chunk data", async () => {
  const input = 'event: message_start\ndata: {"message":{"id":"msg_1","model":"claude-x"}}\n\nevent: message_stop\ndata: {}\n\ndata: invalid\n\n'
  const reader = writeGeminiStream(fromMessagesStream(readMessagesStream(new Response(input).body!))).getReader()
  const first = new TextDecoder().decode((await reader.read()).value)
  assert.match(first, /"finishReason":"STOP"/)
  assert.equal((await reader.read()).done, true)
})

describe("openApiToJsonSchema", () => {
  it("converts deeply nested schemas and preserves __proto__ safely without polluting Object.prototype", () => {
    const nested = openApiToJsonSchema({
      type: "OBJECT",
      description: "Root",
      propertyOrdering: ["id", "items", "choice"],
      minProperties: "1",
      maxProperties: "10",
      properties: {
        id: { type: "STRING", minLength: "2", maxLength: "64", example: "abc", nullable: true },
        items: {
          type: "ARRAY",
          minItems: "0",
          maxItems: "5",
          items: {
            type: "OBJECT",
            properties: {
              score: { type: "NUMBER", nullable: false },
              meta: { nullable: true, anyOf: [{ type: "STRING" }, { type: "INTEGER" }] },
              bareNull: { nullable: true },
            },
          },
        },
        passthrough: { format: "uuid", pattern: "^[a-f0-9-]+$", customFlag: true },
      },
      required: ["id"],
    })

    assert.deepEqual(nested, {
      type: "object",
      description: "Root",
      minProperties: 1,
      maxProperties: 10,
      properties: {
        id: { type: ["string", "null"], minLength: 2, maxLength: 64, examples: ["abc"] },
        items: {
          type: "array",
          minItems: 0,
          maxItems: 5,
          items: {
            type: "object",
            properties: {
              score: { type: "number" },
              meta: { anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }] },
              bareNull: { anyOf: [{ type: "null" }] },
            },
          },
        },
        passthrough: { format: "uuid", pattern: "^[a-f0-9-]+$", customFlag: true },
      },
      required: ["id"],
    })

    const rawWithProto: unknown = JSON.parse(
      '{"type":"OBJECT","__proto__":{"polluted":true},"properties":{"__proto__":{"type":"STRING","__proto__":"kept"},"safe":{"type":"INTEGER"}}}',
    )
    if (!isRecord(rawWithProto)) throw new Error("expected object")
    const converted = openApiToJsonSchema(rawWithProto)
    assert.equal(Object.getPrototypeOf(converted), Object.prototype)
    assert.equal(Object.hasOwn(converted, "__proto__"), true)
    assert.deepEqual(Object.getOwnPropertyDescriptor(converted, "__proto__")?.value, { polluted: true })
    const props = converted.properties
    assert.ok(typeof props === "object" && props !== null && !Array.isArray(props))
    assert.equal(Object.getPrototypeOf(props), Object.prototype)
    assert.equal(Object.hasOwn(props, "__proto__"), true)
    const protoProp = Object.getOwnPropertyDescriptor(props, "__proto__")?.value
    assert.ok(typeof protoProp === "object" && protoProp !== null && !Array.isArray(protoProp))
    assert.equal(Object.getPrototypeOf(protoProp), Object.prototype)
    assert.equal(Object.hasOwn(protoProp, "__proto__"), true)
    assert.equal(Object.getOwnPropertyDescriptor(protoProp, "__proto__")?.value, "kept")
    assert.equal(Object.getOwnPropertyDescriptor(protoProp, "type")?.value, "string")
    assert.equal(Object.hasOwn(Object.prototype, "polluted"), false)
  })
})
