import assert from "node:assert/strict"
import test from "node:test"
import { discardLimitResponse, observeWebSocketTurnState } from "../src/continuations.ts"

function metadata(state: string) {
  return Buffer.from(JSON.stringify({ type: "response.metadata", headers: { "x-codex-turn-state": state } }))
}

test("observe turn state only after the final text fragment", () => {
  const states: string[] = []
  const observe = observeWebSocketTurnState(state => states.push(state))
  const message = metadata("é".repeat(128))
  const split = message.indexOf(0xc3) + 1
  const continuation = Buffer.from([0x80, 126, 0, 0])
  continuation.writeUInt16BE(message.length - split, 2)
  const frames = Buffer.concat([
    Buffer.from([0x01, split]), message.subarray(0, split),
    Buffer.from([0x89, 0]), continuation, message.subarray(split),
  ])
  for (const byte of frames.subarray(0, -1)) observe(Buffer.from([byte]))
  assert.deepEqual(states, [])
  observe(frames.subarray(-1))
  assert.deepEqual(states, ["é".repeat(128)])
})

test("skip oversized and binary frames without losing the next text frame", () => {
  const states: string[] = []
  const observe = observeWebSocketTurnState(state => states.push(state))
  const oversized = Buffer.alloc(1024 * 1024 + 1)
  const header = Buffer.from([0x81, 127, 0, 0, 0, 0, 0, 0, 0, 0])
  header.writeBigUInt64BE(BigInt(oversized.length), 2)
  const binary = metadata("ignored")
  const text = metadata("observed")
  observe(header.subarray(0, 4))
  observe(header.subarray(4))
  observe(oversized)
  observe(Buffer.concat([Buffer.from([0x82, binary.length]), binary, Buffer.from([0x81, text.length]), text]))
  assert.deepEqual(states, ["observed"])
})

test("only complete terminal usage errors report a limit, even across control frames", () => {
  const resets: Array<number | undefined> = []
  const observe = observeWebSocketTurnState(() => {}, reset => resets.push(reset))
  const error = { type: "usage_limit_reached", resets_at: 1893456000 }
  for (const event of [
    { type: "error", status: 403, error },
    { type: "error", status: 429, error: { code: "rate_limit_exceeded" } },
    { type: "response.output_text.delta", error },
    { type: "error", status: 429, error },
  ]) {
    const data = Buffer.from(JSON.stringify(event))
    observe(Buffer.concat([Buffer.from([1, 2]), data.subarray(0, 2), Buffer.from([137, 0])]))
    assert.deepEqual(resets, [])
    observe(Buffer.concat([Buffer.from([128, data.length - 2]), data.subarray(2)]))
  }
  assert.deepEqual(resets, [1893456000000])
})

test("discarded generic and oversized 429 bodies do not signal subscription exhaustion", async () => {
  const resets: Array<number | undefined> = []
  const observe = (response: Response) => discardLimitResponse(response, reset => resets.push(reset))
  await observe(Response.json({ error: { type: "rate_limit_exceeded" } }, { status: 429 }))
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.alloc(1024 * 1024 + 1, " "))
    },
    cancel() { cancelled = true },
  })
  await observe(new Response(body, { status: 429, headers: { "content-type": "application/json" } }))
  assert.equal(cancelled, true)
  assert.deepEqual(resets, [])
})
