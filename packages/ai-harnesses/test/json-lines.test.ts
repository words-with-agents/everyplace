import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { expect, onTestFinished, test } from "vitest"
import { connectCodex } from "../src/codex-rpc.js"
import { jsonLines } from "../src/json-lines.js"
import { stdioRpc } from "../src/stdio-rpc.js"

const text = "before\u2028middle\u2029after é😀"
// Answers each request with its own fields, in the reply shape of all three protocols.
const echo = `
let input = ""
process.stdin.setEncoding("utf8").on("data", chunk => {
  const lines = (input += chunk).split("\\n")
  input = lines.pop()
  for (const line of lines) {
    const frame = JSON.parse(line)
    const data = frame.params ?? frame
    console.log(JSON.stringify({ type: "response", id: frame.id, data, result: data }))
  }
})`

test("the Codex connection keeps U+2028 and U+2029 in a reply", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "json-lines-"))
  onTestFinished(() => rm(cwd, { force: true, recursive: true }))
  // `node app-server` runs this file.
  await writeFile(join(cwd, "app-server"), echo)
  const codex = connectCodex({ command: process.execPath, args: [], environment: {} }, cwd)
  onTestFinished(() => codex.close())
  expect(await codex.request("echo", { text })).toEqual({ text })
})

test.each(["pi", "muse"] as const)("the %s connection keeps U+2028 and U+2029 in a reply", async provider => {
  const rpc = stdioRpc({ command: process.execPath, args: ["-e", echo], environment: {}, settings: {} }, provider, [])
  onTestFinished(() => rpc.close())
  expect(await rpc.request("echo", { text })).toMatchObject({ text })
})

test("lines survive any chunk boundary, CRLF and a last line without a newline", async () => {
  const bytes = Buffer.from(`${text}\r\n\n${text}\n${text}`)
  for (let size = 1; size <= bytes.length; size++) {
    const input = new PassThrough()
    for (let start = 0; start < bytes.length; start += size) input.write(bytes.subarray(start, start + size))
    input.end()
    expect(await collect(jsonLines(input))).toEqual([text, "", text, text])
  }
})

async function collect(lines: AsyncIterable<string>) {
  const all = []
  for await (const line of lines) all.push(line)
  return all
}

function listeners(input: PassThrough) {
  return ["data", "end", "error"].map(event => input.listenerCount(event))
}

test("closing ends a waiting loop, pauses the input and removes the listeners", async () => {
  const input = new PassThrough()
  const before = listeners(input)
  const lines = jsonLines(input)
  const read = collect(lines)
  input.write("one\ntwo")
  await new Promise(resolve => setImmediate(resolve))
  lines.close()
  expect(await read).toEqual(["one"])
  expect(input.isPaused()).toBe(true)
  expect(input.destroyed).toBe(false)
  expect(listeners(input)).toEqual(before)
})

test("leaving the loop early removes the listeners, and an input error reaches the loop", async () => {
  const input = new PassThrough()
  const before = listeners(input)
  input.write("one\ntwo\n")
  for await (const line of jsonLines(input)) {
    expect(line).toBe("one")
    break
  }
  expect(listeners(input)).toEqual(before)
  const broken = new PassThrough()
  const read = collect(jsonLines(broken))
  broken.destroy(new Error("lost"))
  await expect(read).rejects.toThrow("lost")
  expect(listeners(broken)).toEqual(before)
})

test("a slow loop holds the input back", async () => {
  const input = new PassThrough()
  const lines = jsonLines(input)
  const loop = lines[Symbol.asyncIterator]()
  input.write("{}\n".repeat(3000))
  await new Promise(resolve => setImmediate(resolve))
  expect(input.isPaused()).toBe(true)
  input.end()
  let count = 0
  for await (const _ of loop) count++
  expect(count).toBe(3000)
})
