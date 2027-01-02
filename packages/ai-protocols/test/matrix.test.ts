import assert from "node:assert/strict"
import { it } from "node:test"
import { translateRequest, translateResponse, translateStream, type Protocol, type Payload } from "../src/translate.ts"

const protocols: Protocol[] = ["messages", "responses"]
const options = { maxTokens: 512 }
const prompt = "Weather in 東京?"
const answer = "☀️ 21°C"
const tool = { type: "tool_use", id: "call_1", name: "weather", input: { city: "東京" } }
const history: Payload = {
  model: "test", max_tokens: 512, system: "Keep it short.",
  tools: [{ name: "weather", description: "Weather", input_schema: { type: "object", properties: { city: { type: "string" } } } }],
  messages: [
    { role: "user", content: prompt },
    { role: "assistant", content: [tool] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, content: answer }] },
  ],
}
const reply: Payload = {
  id: "msg_1", model: "test", type: "message", role: "assistant", content: [{ type: "text", text: answer }],
  stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 4 },
}

async function* events() {
  yield { type: "message_start", message: { ...reply, content: [], stop_reason: null } }
  yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }
  yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } }
  yield { type: "content_block_stop", index: 0 }
  yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: reply.usage }
  yield { type: "message_stop" }
}

for (const from of protocols) {
  for (const to of protocols) {
    it(`${from} → ${to} keeps the tool conversation, reply and streamed text`, async () => {
      const request = translateRequest("messages", from, history, options)
      const response = translateResponse("messages", from, reply, options)
      const stream = translateStream("messages", from, events(), options)
      const snapshot = structuredClone({ request, response })
      const sent = translateRequest(from, to, request, options)
      const received = translateResponse(from, to, response, options)
      const translated = translateStream(from, to, stream, options)
      if (from === to) {
        assert.equal(sent, request)
        assert.equal(received, response)
        assert.equal(translated, stream)
      }
      const back = translateRequest(to, "messages", sent, options)
      assert.equal(back.max_tokens, 512)
      assert.match(JSON.stringify(back.system), /Keep it short/)
      assert.ok(JSON.stringify(back.messages).includes(prompt))
      const turns = back.messages as { content: Payload[] }[]
      const [call] = turns[1].content
      const [result] = turns[2].content
      assert.equal(call.type, "tool_use")
      assert.equal(call.name, tool.name)
      assert.deepEqual(call.input, tool.input)
      assert.ok(call.id)
      assert.equal(result.tool_use_id, call.id)
      assert.ok(JSON.stringify(result.content).includes(answer))
      const final = translateResponse(to, "messages", received, options)
      assert.equal(final.type, "message")
      assert.deepEqual(final.content, reply.content)
      assert.equal(final.stop_reason, "end_turn")
      assert.equal((final.usage as Payload).output_tokens, 4)
      const output = await Array.fromAsync(translateStream(to, "messages", translated, options))
      assert.equal(output.at(-1)?.type, "message_stop")
      const deltas = output.filter(e => e.type === "content_block_delta")
      assert.equal(deltas.map(event => (event.delta as Payload).text).join(""), answer)
      assert.deepEqual({ request, response }, snapshot)
    })
  }
}
