import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { jsonLines } from "../shared/json-lines.ts"

const text = "before\u2028middle\u2029after é😀"

async function collect(lines: AsyncIterable<string>) {
  const all = []
  for await (const line of lines) all.push(line)
  return all
}

function listeners(input: PassThrough) {
  return ["data", "end", "error"].map(event => input.listenerCount(event))
}

test("lines survive any chunk boundary, CRLF and a last line without a newline", async () => {
  const bytes = Buffer.from(`${text}\r\n\n${text}\n${text}`)
  for (let size = 1; size <= bytes.length; size++) {
    const input = new PassThrough()
    for (let start = 0; start < bytes.length; start += size) input.write(bytes.subarray(start, start + size))
    input.end()
    assert.deepEqual(await collect(jsonLines(input)), [text, "", text, text])
  }
})

test("closing ends a waiting loop, pauses the input and removes the listeners", async () => {
  const input = new PassThrough()
  const before = listeners(input)
  const lines = jsonLines(input)
  const read = collect(lines)
  input.write("one\ntwo")
  await new Promise(resolve => setImmediate(resolve))
  lines.close()
  assert.deepEqual(await read, ["one"])
  assert.equal(input.isPaused(), true)
  assert.equal(input.destroyed, false)
  assert.deepEqual(listeners(input), before)
})

test("leaving the loop early removes the listeners, and an input error reaches the loop", async () => {
  const input = new PassThrough()
  const before = listeners(input)
  input.write("one\ntwo\n")
  for await (const line of jsonLines(input)) {
    assert.equal(line, "one")
    break
  }
  assert.deepEqual(listeners(input), before)
  const broken = new PassThrough()
  const read = collect(jsonLines(broken))
  broken.destroy(new Error("lost"))
  await assert.rejects(read, /lost/)
  assert.deepEqual(listeners(broken), before)
})

test("a slow loop holds the input back", async () => {
  const input = new PassThrough()
  const lines = jsonLines(input)
  const loop = lines[Symbol.asyncIterator]()
  input.write("{}\n".repeat(3000))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(input.isPaused(), true)
  input.end()
  let count = 0
  for await (const _ of loop) count++
  assert.equal(count, 3000)
})
