import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, request as httpRequest } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { extractPromptTurns, promptPlugins, type PromptInput } from "../src/prompts.ts"
import { createTeleproxy, loadConfig } from "../src/server.ts"

test("extractPromptTurns drops non-user payload and promptPlugins accepts both turns and raw Buffers", async t => {
  const dir = mkdtempSync(join(tmpdir(), "teleproxy-prompts-unit-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const plugin = join(dir, "analyzer.mjs")
  writeFileSync(plugin, `export function analyzeTurns(turns) {
    return { signals: [{ turn: turns.length, kind: "request" }], diagnostics: [] }
  }`)
  const seen: string[][] = []
  const run = await promptPlugins(plugin, hits => seen.push([...hits]))

  const raw = Buffer.from(JSON.stringify({
    model: "mock",
    system: "x".repeat(128 * 1024),
    messages: [
      { role: "user", content: "first turn" },
      { role: "assistant", content: "y".repeat(128 * 1024) },
      { role: "user", content: [{ type: "tool_result", content: "z".repeat(128 * 1024) }, { type: "text", text: "second turn" }] },
    ],
  }))
  const turns = extractPromptTurns(raw)
  assert.deepEqual(turns, [
    { thread: "request", role: "user", text: "first turn" },
    { thread: "request", role: "user", text: "second turn" },
  ])
  assert.deepEqual(extractPromptTurns(Buffer.from("{invalid json")), [])

  await run(turns)
  await run(raw)
  assert.deepEqual(seen, [["request"], ["request"]])
})

test("createTeleproxy passes extracted turns on response finish and forwards multi-chunk bodies intact", async t => {
  const clientToken = randomBytes(32).toString("hex")
  const upstreamKey = randomBytes(32).toString("hex")
  let receivedBody = ""
  let finishStream: (() => void) | undefined
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk)
    receivedBody = Buffer.concat(chunks).toString("utf8")
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write('data: {"type":"response.created","response":{"id":"resp_1"}}\n\n')
    await new Promise<void>(resolve => { finishStream = resolve })
    res.end('data: {"type":"response.completed","response":{"id":"resp_1"}}\n\n')
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const upstreamPort = (upstream.address() as AddressInfo).port

  const analyzed: PromptInput[] = []
  let sawAnalysis!: () => void
  const analysis = new Promise<void>(resolve => { sawAnalysis = resolve })
  const config = loadConfig({
    TELEPROXY_PORT: "0",
    TELEPROXY_CLIENT_TOKEN: clientToken,
    TELEPROXY_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}`,
    TELEPROXY_UPSTREAM_KEY: upstreamKey,
  })
  const server = createTeleproxy(config, () => {}, undefined, async input => { analyzed.push(input); sawAnalysis() })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const port = (server.address() as AddressInfo).port

  const payload = JSON.stringify({
    model: "mock",
    stream: true,
    messages: [
      { role: "assistant", content: "b".repeat(64 * 1024) },
      { role: "user", content: "hello stream" },
    ],
  })

  // Send request body across multiple chunks and hold the SSE stream open to verify finish timing.
  const firstChunk = new Promise<void>(resolve => {
    const req = httpRequest(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    }, res => {
      res.once("data", () => resolve())
      res.resume()
    })
    for (let i = 0; i < payload.length; i += 8192) req.write(payload.slice(i, i + 8192))
    req.end()
  })

  await firstChunk
  assert.equal(receivedBody, payload)
  assert.equal(analyzed.length, 0, "prompt analyzer runs only after the response finishes")

  finishStream?.()
  await analysis
  assert.equal(analyzed.length, 1)
  assert.ok(Array.isArray(analyzed[0]), "analyzer receives extracted turns instead of raw request Buffer")
  assert.deepEqual(analyzed[0], [{ thread: "request", role: "user", text: "hello stream" }])
})
