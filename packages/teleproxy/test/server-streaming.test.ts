import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { createServer, request as httpRequest, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import test from "node:test"
import { readMessagesStream } from "ai-protocols/messages"
import { createTeleproxy, type RequestMetrics } from "../src/server.ts"
import { parseRequestBody } from "../src/pool.ts"
import type { TeleproxyConfig } from "../src/config.ts"

const clientToken = randomBytes(24).toString("hex")
const upstreamKey = randomBytes(24).toString("hex")

async function listen(t: test.TestContext, server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return (server.address() as AddressInfo).port
}

function buildResponsesSse(deltas: number): string {
  const events: Array<Record<string, unknown>> = []
  let seq = 0
  const add = (event: Record<string, unknown>) => events.push({ ...event, sequence_number: seq++ })
  const base = {
    id: "resp_1", object: "response", created_at: 1, status: "in_progress",
    error: null, incomplete_details: null, model: "mock-model", output: [], usage: null,
  }
  add({ type: "response.created", response: base })
  add({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } })
  add({ type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })
  for (let i = 0; i < deltas; i++) {
    add({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: `w${i} ` })
  }
  const text = Array.from({ length: deltas }, (_, i) => `w${i} `).join("")
  const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }
  add({ type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text })
  add({ type: "response.content_part.done", item_id: "msg_1", output_index: 0, content_index: 0, part: item.content[0] })
  add({ type: "response.output_item.done", output_index: 0, item })
  add({
    type: "response.completed",
    response: { ...base, status: "completed", output: [item], usage: { input_tokens: 11, output_tokens: deltas, total_tokens: 11 + deltas } },
  })
  return events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join("")
}

test("translated SSE preserves batching end-to-end and records stream failures on malformed frames", async t => {
  const sseBody = buildResponsesSse(400)
  const malformedBody = `${sseBody.slice(0, sseBody.indexOf('"delta":"w50 "'))}data: {invalid json\n\n`
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", c => chunks.push(c as Buffer))
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" })
      res.end(body.model === "malformed" ? malformedBody : sseBody)
    })
  })
  const upstreamPort = await listen(t, upstream)
  const metrics: RequestMetrics[] = []
  const config: TeleproxyConfig = {
    host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 10_000,
    route: "messages-via-responses", upstream: new URL(`http://127.0.0.1:${upstreamPort}`),
    upstreamKey, upstreamAuth: "bearer",
  }
  const server = createTeleproxy(config, () => {}, m => metrics.push(m))
  const port = await listen(t, server)

  const sendStream = (model: string) => new Promise<{ status: number, chunks: number, text: string }>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/v1/messages", method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    }, res => {
      let chunks = 0
      const parts: Buffer[] = []
      res.on("data", c => { chunks++; parts.push(c as Buffer) })
      res.on("end", () => resolve({ status: res.statusCode ?? 0, chunks, text: Buffer.concat(parts).toString("utf8") }))
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end(JSON.stringify({ model, max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }))
  })

  const ok = await sendStream("ok")
  assert.equal(ok.status, 200)
  // 400 deltas should arrive in a small number of batched HTTP chunks, never 400 individual chunks.
  assert.ok(ok.chunks < 40, `expected batched output chunks, got ${ok.chunks}`)
  const decoded: Array<{ type: string }> = []
  for await (const ev of readMessagesStream((async function* () { yield ok.text })())) decoded.push(ev)
  assert.equal(decoded.filter(e => e.type === "content_block_delta").length, 400)
  assert.equal(decoded.at(-1)?.type, "message_stop")

  const bad = await sendStream("malformed")
  assert.equal(bad.status, 200)
  const badDecoded: Array<{ type: string }> = []
  for await (const ev of readMessagesStream((async function* () { yield bad.text })())) badDecoded.push(ev)
  assert.equal(badDecoded.at(-1)?.type, "error")

  while (metrics.length < 2) await new Promise(r => setTimeout(r, 10))
  assert.equal(metrics[0].failed, false)
  assert.equal(metrics[1].failed, true)
})

test("passthrough ReplyTail wraps cleanly past 8 KB and watchFinal detects markers split across 1-byte chunks", async t => {
  const padding = "x".repeat(12_000)
  const finalEvent = 'event: response.incomplete\r\ndata: {"type": "response.incomplete","response":{"usage":{"input_tokens":42,"input_tokens_details":{"cached_tokens":7},"output_tokens":19,"output_tokens_details":{"reasoning_tokens":5}}}}\r\n\r\n'
  const decoy = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"response.completed"}\n\n'
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", c => chunks.push(c as Buffer))
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      if (body.model === "decoy") {
        // Only send a decoy delta and keep the stream open so client close counts as incomplete.
        res.write(decoy)
        return
      }
      // Write > 8 KB padding in chunks, then drip the final event 1 byte at a time and linger.
      res.write(`event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"${padding}"}\n\n`)
      const buf = Buffer.from(finalEvent)
      let i = 0
      const drip = () => {
        if (i >= buf.length) return
        res.write(buf.subarray(i, i + 1))
        i++
        setImmediate(drip)
      }
      drip()
    })
  })
  const upstreamPort = await listen(t, upstream)
  const metrics: RequestMetrics[] = []
  const config: TeleproxyConfig = {
    host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 10_000,
    route: "native", upstream: new URL(`http://127.0.0.1:${upstreamPort}`),
    upstreamKey, upstreamAuth: "bearer",
  }
  const server = createTeleproxy(config, () => {}, m => metrics.push(m))
  const port = await listen(t, server)

  const runUntil = (model: string, marker: string) => new Promise<void>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/v1/responses", method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    }, res => {
      let seen = ""
      res.on("data", c => {
        seen += (c as Buffer).toString("utf8")
        if (seen.includes(marker)) req.destroy()
      })
      res.on("error", () => {})
      res.on("close", resolve)
    })
    req.on("error", reject)
    req.end(JSON.stringify({ model, stream: true, input: "hi" }))
  })

  await runUntil("byte-by-byte", "\r\n\r\n")
  while (metrics.length < 1) await new Promise(r => setTimeout(r, 10))
  assert.equal(metrics[0].failed, false)
  assert.deepEqual(metrics[0].tokens, { input: 42, cached: 7, output: 19, reasoning: 5 })

  await runUntil("decoy", "response.completed")
  while (metrics.length < 2) await new Promise(r => setTimeout(r, 10))
  assert.equal(metrics[1].failed, true)
})

test("parseRequestBody reuses preParsed payload and validateOrigin accepts loopback host variants", async t => {
  const raw = Buffer.from('{"model":"gpt-5","prompt_cache_key":"k1","previous_response_id":"resp_1"}')
  const reused = parseRequestBody(raw, false, undefined, { value: JSON.parse(raw.toString("utf8")), valid: true })
  assert.ok(!(reused instanceof Response))
  assert.deepEqual(reused.payload, { model: "gpt-5", prompt_cache_key: "k1", previous_response_id: "resp_1" })

  const invalid = parseRequestBody(Buffer.from("{"), false, undefined, { value: undefined, valid: false })
  assert.ok(invalid instanceof Response)
  assert.equal(invalid.status, 400)

  const upstream = createServer((_, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}'))
  const upstreamPort = await listen(t, upstream)
  const config: TeleproxyConfig = {
    host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 5_000,
    route: "native", upstream: new URL(`http://127.0.0.1:${upstreamPort}`),
    upstreamKey, upstreamAuth: "bearer",
  }
  const server = createTeleproxy(config, () => {})
  const port = await listen(t, server)

  const checkHost = (host: string) => new Promise<number>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/v1/models", method: "GET",
      headers: { host, authorization: `Bearer ${clientToken}` },
    }, res => {
      res.resume()
      res.on("end", () => resolve(res.statusCode ?? 0))
    })
    req.on("error", reject)
    req.end()
  })

  assert.equal(await checkHost(`127.0.0.1:${port}`), 200)
  assert.equal(await checkHost(`localhost:${port}`), 200)
  assert.equal(await checkHost(`[::1]:${port}`), 200)
  assert.equal(await checkHost(`example.com:${port}`), 421)
})
