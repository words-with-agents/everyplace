import assert from "node:assert/strict"
import { test } from "node:test"
import { openService } from "../server/utils/service-mcp.ts"

/** What a tool answers when its service sends `stream` in chunks of `size` bytes. The call has id 2. */
async function run(stream: string, size: number) {
  const session = await openService(async body => {
    const { id, method } = JSON.parse(body)
    if (method !== "tools/call") return id ? Response.json({ id, result: { protocolVersion: "2025-06-18" } }) : new Response(null, { status: 202 })
    const bytes = new TextEncoder().encode(stream)
    let at = 0
    return new Response(new ReadableStream({
      pull(controller) {
        if (at >= bytes.length) return controller.close()
        controller.enqueue(bytes.subarray(at, at += size))
      },
    }), { headers: { "content-type": "text/event-stream" } })
  })
  return session.run("read", {})
}

const text = "línea 😀 \r\n\r\n 日本語"
const message = (id: number, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result }, null, 1)

for (const [name, line] of [["LF", "\n"], ["CRLF", "\r\n"]] as const) {
  test(`a reply is read wherever its ${name} stream is cut`, async () => {
    const data = (json: string) => json.split("\n").map(part => `data: ${part}`).join(line)
    const stream = [": ping", `event: message${line}${data(message(99, "another"))}`, `event: message${line}${data(message(2, { text }))}`, ""].join(line + line)
    const length = new TextEncoder().encode(stream).length
    for (let size = 1; size <= length; size++) assert.deepEqual(await run(stream, size), { text }, `chunks of ${size}`)
  })
}

test("blank lines may mix line endings, and an event without one is not a reply", async () => {
  const reply = `data: ${message(2, "done").replaceAll("\n", "")}`
  for (const size of [1, 2, 3, 4, 5, 1000]) {
    for (const end of ["\n\n", "\r\n\r\n", "\r\n\n", "\n\r\n"]) {
      assert.equal(await run(`: ping${end}${reply}${end}`, size), "done")
      await assert.rejects(run(`: ping${end}${reply}${end.slice(0, -1)}`, size), /without an answer/)
    }
    await assert.rejects(run(`data: {\n\n${reply}\n\n`, size), SyntaxError)
  }
})

test("a large reply in small chunks is scanned once", async t => {
  const long = "é".repeat(500_000)
  const stream = `data: ${JSON.stringify({ id: 2, result: long })}\n\n`
  const { split } = String.prototype
  let scanned = 0
  t.mock.method(String.prototype, "split", function (this: string, ...input: Parameters<typeof split>) {
    scanned += this.length
    return split.apply(this, input)
  })
  assert.equal(await run(stream, 1000), long)
  assert.ok(scanned < stream.length * 3, `scanned ${scanned} characters of ${stream.length}`)
})
