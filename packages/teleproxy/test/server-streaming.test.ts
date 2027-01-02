import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, request as httpRequest, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import test from "node:test"
import { readMessagesStream } from "ai-protocols/messages"
import { readResponsesStream } from "ai-protocols/responses"
import { chatReply } from "../src/chat.ts"
import { attachCloseHook, createNodeStreamResponse } from "../src/continuations.ts"
import { createTeleproxy, type RequestMetrics } from "../src/server.ts"
import { keepAliveFetch, parseRequestBody, Pool } from "../src/pool.ts"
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

test("Node stream passthrough releases busy slot on premature disconnect/abort and matches Web ReadableStream fallback", async t => {
  const dir = mkdtempSync(join(tmpdir(), "teleproxy-stream-busy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "codex-a.json"), JSON.stringify({
    type: "codex", account_id: "acct-a", access_token: "tok-a", refresh_token: "ref-a",
    expired: new Date(Date.now() + 3600_000).toISOString(),
  }), { mode: 0o600 })

  let upstreamMode: "hang" | "complete-linger" | "abort-upstream" = "hang"
  let openUpstreamRes: import("node:http").ServerResponse | undefined
  const upstream = createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_node_1"}}\n\n')
      if (upstreamMode === "complete-linger") {
        res.write('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_node_2","usage":{"input_tokens":5,"output_tokens":3}}}\n\n')
        openUpstreamRes = res
        return
      }
      if (upstreamMode === "abort-upstream") {
        setTimeout(() => res.destroy(), 20)
        return
      }
      openUpstreamRes = res
    })
  })
  const upstreamPort = await listen(t, upstream)
  t.after(() => { openUpstreamRes?.destroy() })

  const redirectToLocal: typeof fetch = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const parsed = new URL(rawUrl)
    return keepAliveFetch(`http://127.0.0.1:${upstreamPort}${parsed.pathname}${parsed.search}`, init)
  }
  const pool = new Pool(dir, {}, redirectToLocal)
  const metrics: RequestMetrics[] = []
  const config: TeleproxyConfig = {
    host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 10_000,
    route: "native", pool,
  }
  const server = createTeleproxy(config, () => {}, m => metrics.push(m))
  const port = await listen(t, server)

  const sendAndDisconnectOn = (marker: string, payload: Record<string, unknown> = { model: "gpt-5", stream: true, input: "hi" }) => new Promise<void>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/v1/responses", method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    }, res => {
      let seen = ""
      res.on("data", chunk => {
        seen += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)
        if (seen.includes(marker)) req.destroy()
      })
      res.on("error", () => {})
      res.on("close", resolve)
    })
    req.on("error", reject)
    req.end(JSON.stringify(payload))
  })

  // 1. Premature client disconnect mid-stream releases busy slot and marks request failed
  upstreamMode = "hang"
  await sendAndDisconnectOn("resp_node_1")
  while (metrics.length < 1) await new Promise(r => setTimeout(r, 10))
  assert.equal(pool.accounts[0].busy, 0)
  assert.equal(metrics[0].failed, true)

  // Continuation routed by response.created ID bound during Node stream fast path
  upstreamMode = "complete-linger"
  await sendAndDisconnectOn("resp_node_2", { model: "gpt-5", stream: true, previous_response_id: "resp_node_1", input: "next" })
  while (metrics.length < 2) await new Promise(r => setTimeout(r, 10))
  assert.equal(pool.accounts[0].busy, 0)
  assert.equal(metrics[1].failed, false)
  assert.deepEqual(metrics[1].tokens, { input: 5, cached: 0, output: 3, reasoning: 0 })

  // 2. Upstream abrupt socket drop mid-stream releases busy slot
  upstreamMode = "abort-upstream"
  await new Promise<void>(resolve => {
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/v1/responses", method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    }, res => {
      res.resume()
      res.on("error", () => {})
      res.on("close", resolve)
    })
    req.on("error", () => resolve())
    req.end(JSON.stringify({ model: "gpt-5", stream: true, input: "drop" }))
  })
  while (metrics.length < 3) await new Promise(r => setTimeout(r, 10))
  assert.equal(pool.accounts[0].busy, 0)
  assert.equal(metrics[2].failed, true)

  // 3. Custom mock Web ReadableStream fallback binds response ID and releases busy slot
  const mockPool = new Pool(dir, {}, async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_web_1"}}\n\n'))
        controller.enqueue(Buffer.from('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_web_2","usage":{"input_tokens":7,"output_tokens":2}}}\n\n'))
        controller.close()
      },
    })
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  const webMetrics: RequestMetrics[] = []
  const mockServer = createTeleproxy({ host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 10_000, route: "native", pool: mockPool }, () => {}, m => webMetrics.push(m))
  const mockPort = await listen(t, mockServer)
  const webRes = await fetch(`http://127.0.0.1:${mockPort}/v1/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", stream: true, input: "hi" }),
  })
  assert.equal(webRes.status, 200)
  assert.match(await webRes.text(), /resp_web_2/)
  while (webMetrics.length < 1) await new Promise(r => setTimeout(r, 10))
  assert.equal(mockPool.accounts[0].busy, 0)
  assert.equal(webMetrics[0].failed, false)
  assert.deepEqual(webMetrics[0].tokens, { input: 7, cached: 0, output: 2, reasoning: 0 })
  assert.equal((await mockPool.select({ previous_response_id: "resp_web_2" }, new Headers()))?.id, mockPool.accounts[0].id)
})

test("translated() handles early client disconnect, upstream error, split UTF-8/SSE boundaries, and Web ReadableStream fallback", async t => {
  const utf8Sse = [
    'event: response.created\r\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_u1","object":"response","created_at":1,"status":"in_progress","error":null,"incomplete_details":null,"model":"gpt-5","output":[],"usage":null}}\r\n\r\n',
    'event: response.output_item.added\r\ndata: {"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"in_progress","content":[]}}\r\n\r\n',
    'event: response.content_part.added\r\ndata: {"type":"response.content_part.added","sequence_number":2,"item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}\r\n\r\n',
    'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","sequence_number":3,"item_id":"msg_1","output_index":0,"content_index":0,"delta":"héllo 🚀 日本語"}\r\n\r\n',
    'event: response.output_text.done\r\ndata: {"type":"response.output_text.done","sequence_number":4,"item_id":"msg_1","output_index":0,"content_index":0,"text":"héllo 🚀 日本語"}\r\n\r\n',
    'event: response.content_part.done\r\ndata: {"type":"response.content_part.done","sequence_number":5,"item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"héllo 🚀 日本語","annotations":[]}}\r\n\r\n',
    'event: response.output_item.done\r\ndata: {"type":"response.output_item.done","sequence_number":6,"output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"héllo 🚀 日本語","annotations":[]}]}}\r\n\r\n',
    'event: response.completed\r\ndata: {"type":"response.completed","sequence_number":7,"response":{"id":"resp_u1","object":"response","created_at":1,"status":"completed","error":null,"incomplete_details":null,"model":"gpt-5","output":[{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"héllo 🚀 日本語","annotations":[]}]}],"usage":{"input_tokens":5,"output_tokens":4,"total_tokens":9}}}\r\n\r\n',
  ].join("")

  let mode: "hang" | "drop" | "split-utf8" = "split-utf8"
  let openRes: import("node:http").ServerResponse | undefined
  let upstreamClosedOnHang = false
  const upstream = createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      if (mode === "hang") {
        res.on("close", () => { upstreamClosedOnHang = true })
        res.write('event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_hang","object":"response","created_at":1,"status":"in_progress","error":null,"incomplete_details":null,"model":"gpt-5","output":[],"usage":null}}\n\n')
        res.write('event: response.output_item.added\ndata: {"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"type":"message","id":"m1","role":"assistant","status":"in_progress","content":[]}}\n\n')
        res.write('event: response.content_part.added\ndata: {"type":"response.content_part.added","sequence_number":2,"item_id":"m1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}\n\n')
        res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":3,"item_id":"m1","output_index":0,"content_index":0,"delta":"partial"}\n\n')
        openRes = res
        return
      }
      if (mode === "drop") {
        res.write('event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_drop","object":"response","created_at":1,"status":"in_progress","error":null,"incomplete_details":null,"model":"gpt-5","output":[],"usage":null}}\n\n')
        setTimeout(() => res.destroy(), 20)
        return
      }
      const bytes = Buffer.from(utf8Sse, "utf8")
      let offset = 0
      const drip = () => {
        if (offset >= bytes.length) return res.end()
        const end = Math.min(offset + 7, bytes.length)
        res.write(bytes.subarray(offset, end))
        offset = end
        setImmediate(drip)
      }
      drip()
    })
  })
  const upstreamPort = await listen(t, upstream)
  t.after(() => { openRes?.destroy() })

  let busySlots = 0
  const trackedHttp: typeof fetch = async (input, init) => {
    const response = await keepAliveFetch(input, init)
    busySlots++
    let released = false
    const release = () => {
      if (released) return
      released = true
      busySlots--
    }
    if (!attachCloseHook(response, release)) release()
    return response
  }
  const metrics: RequestMetrics[] = []
  const server = createTeleproxy({
    host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 10_000,
    route: "messages-via-responses", upstream: new URL(`http://127.0.0.1:${upstreamPort}`), upstreamKey, upstreamAuth: "bearer",
  }, () => {}, m => metrics.push(m), undefined, trackedHttp)
  const port = await listen(t, server)

  // 1. Split UTF-8 & CRLF SSE boundaries on Node stream fast path
  mode = "split-utf8"
  const splitRes = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(splitRes.status, 200)
  const splitText = await splitRes.text()
  const splitEvents: string[] = []
  let splitLastType = ""
  for await (const ev of readMessagesStream((async function* () { yield splitText })())) {
    splitLastType = ev.type
    if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") splitEvents.push(ev.delta.text)
  }
  assert.equal(splitEvents.join(""), "héllo 🚀 日本語")
  assert.equal(splitLastType, "message_stop")
  while (metrics.length < 1) await new Promise(r => setTimeout(r, 10))
  assert.equal(busySlots, 0)
  assert.equal(metrics[0].failed, false)

  // 2. Early client disconnect releases busy slot to 0 and aborts upstream
  mode = "hang"
  await new Promise<void>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/v1/messages", method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    }, res => {
      let seen = ""
      res.on("data", c => {
        seen += Buffer.isBuffer(c) ? c.toString("utf8") : String(c)
        if (seen.includes("partial")) req.destroy()
      })
      res.on("error", () => {})
      res.on("close", resolve)
    })
    req.on("error", reject)
    req.end(JSON.stringify({ model: "gpt-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }))
  })
  while (metrics.length < 2 || !upstreamClosedOnHang) await new Promise(r => setTimeout(r, 10))
  assert.equal(busySlots, 0)
  assert.equal(upstreamClosedOnHang, true)
  assert.equal(metrics[1].failed, true)

  // 3. Upstream drop mid-stream emits translated error and releases busy slot to 0
  mode = "drop"
  const dropRes = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const dropText = await dropRes.text()
  const dropEvents: Array<{ type: string }> = []
  for await (const ev of readMessagesStream((async function* () { yield dropText })())) dropEvents.push(ev)
  assert.equal(dropEvents.at(-1)?.type, "error")
  while (metrics.length < 3) await new Promise(r => setTimeout(r, 10))
  assert.equal(busySlots, 0)
  assert.equal(metrics[2].failed, true)

  // 4. Web ReadableStream mock fallback (responses-via-messages) works cleanly
  const messagesSse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_w1","type":"message","role":"assistant","model":"claude","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":4,"output_tokens":0}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"fallback 🚀"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("")
  const webHttp: typeof fetch = async () => {
    const bytes = Buffer.from(messagesSse, "utf8")
    let offset = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) return controller.close()
        const end = Math.min(offset + 11, bytes.length)
        controller.enqueue(bytes.subarray(offset, end))
        offset = end
      },
    })
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const webServer = createTeleproxy({
    host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 10_000,
    route: "responses-via-messages", upstream: new URL("http://127.0.0.1:1"), upstreamKey, upstreamAuth: "x-api-key",
  }, () => {}, undefined, undefined, webHttp)
  const webPort = await listen(t, webServer)
  const webReply = await fetch(`http://127.0.0.1:${webPort}/v1/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "claude", stream: true, input: "hi" }),
  })
  assert.equal(webReply.status, 200)
  const webText = await webReply.text()
  const respDeltas: string[] = []
  let respLastType = ""
  for await (const ev of readResponsesStream((async function* () { yield webText })())) {
    respLastType = ev.type
    if (ev.type === "response.output_text.delta") respDeltas.push(ev.delta)
  }
  assert.equal(respDeltas.join(""), "fallback 🚀")
  assert.equal(respLastType, "response.completed")
})

test("translated upstream errors read only the first 65,536 characters", async t => {
  const limit = 65_536
  let pieces: Array<Uint8Array | Error> = []
  let read = 0
  let cancelled = false
  const http: typeof fetch = async () => {
    let next = 0
    read = 0
    cancelled = false
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        const piece = pieces[next++]
        if (!piece) return controller.close()
        if (piece instanceof Error) return controller.error(piece)
        read += piece.byteLength
        controller.enqueue(piece)
      },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 }), { status: 503, headers: { "retry-after": "7" } })
  }
  const port = await listen(t, createTeleproxy({
    host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 10_000,
    route: "messages-via-responses", upstream: new URL("http://127.0.0.1:1"), upstreamKey, upstreamAuth: "bearer",
  }, () => {}, undefined, undefined, http))
  const message = async (body: string | Uint8Array, size = 16_384, failure?: Error) => {
    const bytes = Buffer.from(body as string)
    pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size))
    if (failure) pieces.push(failure)
    const reply = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(reply.status, 503)
    assert.equal(reply.headers.get("retry-after"), "7")
    const { error } = await reply.json() as { error: { type: string, message: string } }
    assert.equal(error.type, "api_error")
    return error.message
  }
  const fallback = "upstream returned HTTP 503"
  const json = (text: string) => JSON.stringify({ error: { message: text } })

  assert.equal(await message(""), fallback)
  assert.equal(await message("not json"), fallback)
  // One byte at a time splits every character, surrogate pair and the byte order mark.
  assert.equal(await message(json("Café 🌸 日本語"), 1), "Café 🌸 日本語")
  assert.equal(await message("\ufeff" + json("marked"), 1), "marked")
  assert.equal(await message(json("💡".repeat(400)), 7), "💡".repeat(250))
  // Malformed bytes become replacement characters, and a character cut off by the end of the body spoils the JSON.
  const malformed = Buffer.concat([Buffer.from('{"error":{"message":"a'), Buffer.from([0xff, 0xe2, 0x82]), Buffer.from('b"}}')])
  assert.equal(await message(malformed, 1), "a\ufffd\ufffdb")
  assert.equal(await message(Buffer.concat([Buffer.from(json("cut")), Buffer.from([0xf0, 0x9f])]), 1), fallback)

  // The limit counts characters, not bytes: JSON ending on it is read whole, and one more character cuts it.
  for (const filler of ["x", "é", "日"]) {
    const exact = json(filler.repeat(limit - json("").length))
    assert.equal(exact.length, limit)
    assert.equal(await message(exact), filler.repeat(500))
    assert.equal(await message(json(filler.repeat(limit - json("").length + 1))), fallback)
  }
  // A surrogate pair across the limit is cut in half, as slicing the whole text does.
  const padded = json("kept").padEnd(limit - 1)
  assert.equal(await message(padded + "🌸"), fallback)
  assert.equal(await message(padded + " 🌸"), "kept")

  const oversized = json("kept").padEnd(8 * 1024 * 1024)
  assert.equal(await message(oversized), "kept")
  assert.equal(read, limit)
  assert.equal(cancelled, true)

  // A connection that drops before the limit loses the message. After it, the rest is never read, so the message stays.
  assert.equal(await message(json("lost"), 16_384, new Error("socket hang up")), fallback)
  assert.equal(await message(json("kept").padEnd(limit - 1), 16_384, new Error("socket hang up")), fallback)
  assert.equal(await message(json("kept").padEnd(limit), 16_384, new Error("socket hang up")), "kept")
})

test("a translated upstream error that never ends closes its socket at the limit", async t => {
  let closed!: () => void
  const closing = new Promise<void>(resolve => { closed = resolve })
  const upstream = createServer((req, res) => {
    req.resume()
    res.on("close", closed)
    res.writeHead(503).write(JSON.stringify({ error: { message: "kept" } }).padEnd(100_000))
  })
  const upstreamPort = await listen(t, upstream)
  const port = await listen(t, createTeleproxy({
    host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 10_000,
    route: "messages-via-responses", upstream: new URL(`http://127.0.0.1:${upstreamPort}`), upstreamKey, upstreamAuth: "bearer",
  }, () => {}))
  const reply = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST", signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal((await reply.json() as { error: { message: string } }).error.message, "kept")
  await closing
})

test("chatReply() Node stream fast path releases busy slot on early disconnect/upstream error, handles split UTF-8, and preserves Web ReadableStream fallback", async t => {
  const dir = mkdtempSync(join(tmpdir(), "teleproxy-chat-node-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "codex-a.json"), JSON.stringify({
    type: "codex", account_id: "acct-a", access_token: "tok-a", refresh_token: "ref-a",
    expired: new Date(Date.now() + 3600_000).toISOString(),
  }), { mode: 0o600 })

  const utf8Events = [
    'event: response.created\r\ndata: {"type":"response.created","response":{"id":"resp_c1","created_at":7,"model":"gpt-5"}}\r\n\r\n',
    'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"café 🚀 "}\r\n\r\n',
    'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"日本語"}\r\n\r\n',
    'event: response.completed\r\ndata: {"type":"response.completed","response":{"id":"resp_c1","created_at":7,"model":"gpt-5","output":[{"type":"message","content":[{"type":"output_text","text":"café 🚀 日本語"}]}],"usage":{"input_tokens":6,"output_tokens":3,"total_tokens":9}}}\r\n\r\n',
  ].join("")

  let mode: "split-utf8" | "hang" | "drop" = "split-utf8"
  let openRes: import("node:http").ServerResponse | undefined
  const upstream = createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      if (mode === "hang") {
        res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_ch","created_at":7,"model":"gpt-5"}}\n\n')
        res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"first-chunk"}\n\n')
        openRes = res
        return
      }
      if (mode === "drop") {
        res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_cd","created_at":7,"model":"gpt-5"}}\n\n')
        setTimeout(() => res.destroy(), 20)
        return
      }
      const bytes = Buffer.from(utf8Events, "utf8")
      let offset = 0
      const drip = () => {
        if (offset >= bytes.length) return res.end()
        const end = Math.min(offset + 5, bytes.length)
        res.write(bytes.subarray(offset, end))
        offset = end
        setImmediate(drip)
      }
      drip()
    })
  })
  const upstreamPort = await listen(t, upstream)
  t.after(() => { openRes?.destroy() })

  const redirectToLocal: typeof fetch = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const parsed = new URL(rawUrl)
    return keepAliveFetch(`http://127.0.0.1:${upstreamPort}${parsed.pathname}${parsed.search}`, init)
  }
  const pool = new Pool(dir, {}, redirectToLocal)
  const metrics: RequestMetrics[] = []
  const server = createTeleproxy({
    host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 10_000,
    route: "native", pool,
  }, () => {}, m => metrics.push(m))
  const port = await listen(t, server)

  // 1. Streaming split UTF-8 & SSE boundaries via Node stream fast path (keepAliveFetch -> chatReply -> holdBusy -> pipeNodeStream)
  mode = "split-utf8"
  const streamRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(streamRes.status, 200)
  const streamText = await streamRes.text()
  assert.ok(streamText.endsWith("data: [DONE]\n\n"))
  const chatFrames = streamText.trim().split("\n\n").slice(0, -1).map(b => JSON.parse(b.slice(6)))
  assert.equal(chatFrames.map(f => f.choices?.[0]?.delta?.content ?? "").join(""), "café 🚀 日本語")
  assert.equal(chatFrames.at(-1).usage.total_tokens, 9)
  while (metrics.length < 1) await new Promise(r => setTimeout(r, 10))
  assert.equal(pool.accounts[0].busy, 0)
  assert.equal(metrics[0].failed, false)
  assert.deepEqual(metrics[0].tokens, { input: 6, cached: 0, output: 3, reasoning: 0 })

  // 2. Non-streaming via Node stream fast path
  const bufferedRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", stream: false, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(bufferedRes.status, 200)
  const bufferedJson = await bufferedRes.json()
  assert.equal(bufferedJson.choices[0].message.content, "café 🚀 日本語")
  while (metrics.length < 2) await new Promise(r => setTimeout(r, 10))
  assert.equal(pool.accounts[0].busy, 0)

  // 3. Early client disconnect releases busy slot to 0
  mode = "hang"
  await new Promise<void>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    }, res => {
      let seen = ""
      res.on("data", c => {
        seen += Buffer.isBuffer(c) ? c.toString("utf8") : String(c)
        if (seen.includes("first-chunk")) req.destroy()
      })
      res.on("error", () => {})
      res.on("close", resolve)
    })
    req.on("error", reject)
    req.end(JSON.stringify({ model: "gpt-5", stream: true, messages: [{ role: "user", content: "hi" }] }))
  })
  while (metrics.length < 3) await new Promise(r => setTimeout(r, 10))
  assert.equal(pool.accounts[0].busy, 0)
  assert.equal(metrics[2].failed, true)

  // 4. Upstream drop mid-stream releases busy slot to 0
  mode = "drop"
  await new Promise<void>(resolve => {
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    }, res => {
      res.resume()
      res.on("error", () => {})
      res.on("close", resolve)
    })
    req.on("error", () => resolve())
    req.end(JSON.stringify({ model: "gpt-5", stream: true, messages: [{ role: "user", content: "hi" }] }))
  })
  while (metrics.length < 4) await new Promise(r => setTimeout(r, 10))
  assert.equal(pool.accounts[0].busy, 0)
  assert.equal(metrics[3].failed, true)

  // 5. Direct chatReply on createNodeStreamResponse closes upstream after final event & propagates upstream errors
  let destroyed = false
  const lingerSrc = new Readable({
    read() {
      this.push(Buffer.from(utf8Events, "utf8"))
    },
    destroy(err, cb) {
      destroyed = true
      cb(err)
    },
  })
  const nodeReply = await chatReply(createNodeStreamResponse(lingerSrc, { status: 200, headers: { "content-type": "text/event-stream" } }), true, false)
  const nodeReplyText = await nodeReply.text()
  assert.ok(nodeReplyText.endsWith("data: [DONE]\n\n"))
  assert.equal(destroyed, true)

  const errSrc = new Readable({
    read() {
      this.destroy(new Error("upstream boom"))
    },
  })
  const errReply = await chatReply(createNodeStreamResponse(errSrc, { status: 200, headers: { "content-type": "text/event-stream" } }), true, false)
  await assert.rejects(errReply.text(), /upstream boom/)

  // 6. Web ReadableStream mock fallback through Pool releases busy slot to 0
  const webPool = new Pool(dir, {}, async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(utf8Events, "utf8"))
      controller.close()
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } }))
  const webServer = createTeleproxy({ host: "127.0.0.1", port: 0, clientToken, maxTokens: 4096, timeoutMs: 10_000, route: "native", pool: webPool }, () => {})
  const webPort = await listen(t, webServer)
  const webChatRes = await fetch(`http://127.0.0.1:${webPort}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(webChatRes.status, 200)
  assert.match(await webChatRes.text(), /data: \[DONE\]\n\n$/)
  assert.equal(webPool.accounts[0].busy, 0)
})

function chatSource(chunks: Buffer[], end: "eof" | "hang" = "eof") {
  let i = 0
  return new Readable({
    read() {
      if (i < chunks.length) this.push(chunks[i++])
      else if (end === "eof") this.push(null)
    },
  })
}

const bufferedChat = (src: Readable) =>
  chatReply(createNodeStreamResponse(src, { status: 200, headers: { "content-type": "text/event-stream" } }), false, false)

function splitEvery(bytes: Buffer, size: number): Buffer[] {
  const chunks: Buffer[] = []
  for (let i = 0; i < bytes.length; i += size) chunks.push(Buffer.from(bytes.subarray(i, i + size)))
  return chunks
}

const chatCompleted = (text: string) => `data: ${JSON.stringify({
  type: "response.completed",
  response: {
    id: "resp_1", created_at: 1, model: "gpt-5", status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  },
})}`

test("buffered chatReply keeps every byte of an unfinished event at any split", async () => {
  const text = "café 🚀 日本語"
  for (const eol of ["\n", "\r\n", "\r"]) {
    const gap = eol + eol
    const sse = Buffer.from([
      `data: {"type":"response.output_text.delta","delta":"${text}"}`,
      ": ping",
      `data: {"type":"response.output_text.delta","delta":"${text.repeat(20)}"}`,
      chatCompleted(text),
    ].join(gap) + gap)
    for (const size of [1, 2, 3, 5, 7, 64, 1000, sse.length]) {
      const chunks = splitEvery(sse, size)
      const originals = chunks.map(chunk => Buffer.from(chunk))
      const reply = await (await bufferedChat(chatSource(chunks))).json()
      assert.equal(reply.choices[0].message.content, text, `${JSON.stringify(eol)} in ${size}-byte chunks`)
      assert.deepEqual(chunks, originals, "source chunks are never written to")
    }
  }
})

test("buffered chatReply decodes what it kept, so damage to an unfinished event is still reported", async () => {
  const filler = Buffer.from(`data: {"type":"response.output_text.delta","delta":"${"é".repeat(500)}`)
  const chunks = splitEvery(filler, 7)
  // The end marker arrives while the event is open, so the kept bytes go through the decoder.
  const joined = Buffer.concat([filler, Buffer.from(`"}\n\n${chatCompleted("ok")}\n\n`)])
  assert.equal((await (await bufferedChat(chatSource(splitEvery(joined, 7)))).json()).choices[0].message.content, "ok")

  await assert.rejects(bufferedChat(chatSource(chunks)), /ended in the middle of an event/)
  await assert.rejects(bufferedChat(chatSource([...chunks, Buffer.from([0xff]), Buffer.from("x")])), /not valid/)

  const complete = splitEvery(Buffer.concat([filler, Buffer.from('"}\n\n')]), 7)
  await assert.rejects(bufferedChat(chatSource(complete)), /before its final event/)

  const dropped = chatSource(chunks, "hang")
  const pending = bufferedChat(dropped)
  setImmediate(() => dropped.destroy())
  await assert.rejects(pending, /Premature close/)

  const failed = chatSource(chunks, "hang")
  const failing = bufferedChat(failed)
  setImmediate(() => failed.destroy(new Error("upstream boom")))
  await assert.rejects(failing, /upstream boom/)
})

test("buffered chatReply copies a large fragmented event a bounded number of times", async t => {
  let copied = 0
  const concat = Buffer.concat
  const copy = Buffer.prototype.copy
  t.mock.method(Buffer, "concat", (...args: Parameters<typeof concat>) => {
    const joined = concat(...args)
    copied += joined.length
    return joined
  })
  t.mock.method(Buffer.prototype, "copy", function (this: Buffer, ...args: Parameters<typeof copy>) {
    const bytes = copy.apply(this, args)
    copied += bytes
    return bytes
  })
  for (const [bytes, size] of [[1024 * 1024, 1024], [4 * 1024 * 1024, 4096]]) {
    const large = `data: {"type":"response.output_text.delta","delta":"${"x".repeat(bytes)}"}\n\n`
    // The second event starts from nothing: storage from the first one is gone.
    const chunks = [...splitEvery(Buffer.from(large), size), ...splitEvery(Buffer.from(large + chatCompleted("done") + "\n\n"), size)]
    copied = 0
    const reply = await (await bufferedChat(chatSource(chunks))).json()
    assert.equal(reply.choices[0].message.content, "done")
    assert.ok(copied < 2 * 4 * bytes, `copied ${copied} bytes for two events of ${bytes}`)
  }
})
