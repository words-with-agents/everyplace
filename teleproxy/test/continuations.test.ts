import assert from "node:assert/strict"
import test from "node:test"
import { observeWebSocketTurnState } from "../src/continuations.ts"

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
