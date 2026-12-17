import { it } from "node:test"
import assert from "node:assert/strict"
import { readGeminiStream, writeGeminiStream, TruncatedStreamError } from "../src/gemini.ts"

async function* bytes(text: string) {
  for (const byte of new TextEncoder().encode(text)) yield Uint8Array.of(byte)
}

const first = { candidates: [{ content: { role: "model", parts: [{ text: "東京 ☕" }] } }] }
const stop = { candidates: [{ finishReason: "STOP" }] }
const usage = { usageMetadata: { totalTokenCount: 9 } }

it("reads data-only Gemini events with split UTF-8 and trailing usage", async () => {
  const events = [first, stop, usage]
  const wire = events.map(event => "data: " + JSON.stringify(event) + "\r\n\r\n").join("")
  const decoded = await Array.fromAsync(readGeminiStream(bytes(wire)))
  assert.deepEqual(decoded, events)
  const encoded = await new Response(writeGeminiStream((async function* () { yield* decoded })())).text()
  assert.equal(encoded, wire.replaceAll("\r\n", "\n"))
})

it("accepts a blocked prompt and an error as terminal Gemini events", async () => {
  for (const event of [{ promptFeedback: { blockReason: "SAFETY" } }, { error: { code: 429, message: "slow down" } }]) {
    const source = bytes("data: " + JSON.stringify(event) + "\n\n")
    assert.deepEqual(await Array.fromAsync(readGeminiStream(source)), [event])
  }
})

it("rejects a Gemini response missing the finish reason", async () => {
  const source = bytes("data: " + JSON.stringify(first) + "\n\n")
  await assert.rejects(Array.fromAsync(readGeminiStream(source)), TruncatedStreamError)
})
