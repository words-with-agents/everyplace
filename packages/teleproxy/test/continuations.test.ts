import assert from "node:assert/strict"
import test from "node:test"
import { Readable } from "node:stream"
import { claimNodeStream, createNodeStreamResponse, discardLimitResponse, observeWebSocketTurnState, trackResponseIds } from "../src/continuations.ts"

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

function wsTextFrame(payload: Buffer, fin = true, opcode = 1) {
  const first = (fin ? 0x80 : 0) | opcode
  if (payload.length < 126) return Buffer.concat([Buffer.from([first, payload.length]), payload])
  if (payload.length <= 0xffff) {
    const header = Buffer.from([first, 126, 0, 0])
    header.writeUInt16BE(payload.length, 2)
    return Buffer.concat([header, payload])
  }
  const header = Buffer.from([first, 127, 0, 0, 0, 0, 0, 0, 0, 0])
  header.writeBigUInt64BE(BigInt(payload.length), 2)
  return Buffer.concat([header, payload])
}

async function readTracked(chunks: Uint8Array[], status: number, contentType: string) {
  const ids: string[] = []
  const resets: Array<number | undefined> = []
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  const tracked = trackResponseIds(
    new Response(stream, { status, headers: { "content-type": contentType } }),
    id => ids.push(id),
    reset => resets.push(reset),
  )
  const out = Buffer.from(await tracked.arrayBuffer())
  return { ids, resets, out }
}

test("tracks chunked large SSE events, recovers after >1 MiB events, and preserves CRLF and multi-line data", async () => {
  const largeDelta = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "x".repeat(900 * 1024) })}\n\n`
  const oversized = `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_too_big" }, pad: "y".repeat(1024 * 1024) })}\r\n\r\n`
  const created = 'event: response.created\r\ndata: {"type":"response.created",\r\ndata: "response":{"id":"resp_after_oversized"}}\r\n\r\n'
  const completed = 'data: {"type":"response.completed","response":{"id":"resp_done"}}\n\n'
  const full = Buffer.from(largeDelta + oversized + created + completed)

  // Split at 4 KiB boundaries and also split right inside the \r\n\r\n after the oversized event.
  const crlfBoundary = Buffer.byteLength(largeDelta + oversized) - 2
  const chunks: Buffer[] = []
  for (let offset = 0; offset < full.length;) {
    const next = offset < crlfBoundary && offset + 4096 > crlfBoundary ? crlfBoundary : Math.min(full.length, offset + 4096)
    chunks.push(full.subarray(offset, next))
    offset = next
  }

  const { ids, resets, out } = await readTracked(chunks, 200, "text/event-stream; charset=utf-8")
  assert.deepEqual(ids, ["resp_after_oversized", "resp_done"])
  assert.deepEqual(resets, [])
  assert.equal(out.equals(full), true)
})

test("SSE boundary scanner matches CRLF/LF splits across small arbitrary chunk sizes and prefilters !ok responses", async () => {
  const sse = [
    'data: {"type":"response.output_text.delta","delta":"ignored"}\n\n',
    'data: {"type":"response.created",\ndata: "response":{"id":"resp_1"}}\r\n\n',
    'data: {"type":"error","status":429,"error":{"type":"usage_limit_reached","resets_at":1893456000}}\n\r\n',
    'data: {"type":"response.completed","response":{"id":"resp_2"}}\r\n\r\n',
  ].join("")
  const raw = Buffer.from(sse)
  for (const step of [1, 2, 3, 5, 7, 13, 64]) {
    const chunks: Buffer[] = []
    for (let i = 0; i < raw.length; i += step) chunks.push(raw.subarray(i, i + step))
    const ok = await readTracked(chunks, 200, "text/event-stream")
    assert.deepEqual(ok.ids, ["resp_1", "resp_2"], `ok ids step=${step}`)
    assert.deepEqual(ok.resets, [1893456000000], `ok resets step=${step}`)

    const err = await readTracked(chunks, 429, "text/event-stream")
    assert.deepEqual(err.ids, [], `429 ids step=${step}`)
    assert.deepEqual(err.resets, [1893456000000], `429 resets step=${step}`)
  }

  // Non-SSE JSON responses still bind id across chunks on flush().
  const json = Buffer.from(JSON.stringify({ id: "resp_json", output: [] }))
  const jsonResult = await readTracked([json.subarray(0, 10), json.subarray(10)], 200, "application/json")
  assert.deepEqual(jsonResult.ids, ["resp_json"])
})

test("unfragmented WS fast path prefilters deltas, observes metadata/limits, and skips single-chunk oversized frames", () => {
  const states: string[] = []
  const resets: Array<number | undefined> = []
  const observe = observeWebSocketTurnState(state => states.push(state), reset => resets.push(reset))
  const delta = wsTextFrame(Buffer.from(JSON.stringify({ type: "response.output_text.delta", delta: "hi" })))
  const empty = wsTextFrame(Buffer.alloc(0))
  const meta = wsTextFrame(metadata("fast_path_state"))
  const limit = wsTextFrame(Buffer.from(JSON.stringify({ type: "error", status: 429, error: { code: "usage_limit_reached", resets_at: 1893456100 } })))
  const oversized = wsTextFrame(Buffer.alloc(1024 * 1024 + 1, "a"))
  const afterOversized = wsTextFrame(metadata("after_oversized"))

  observe(Buffer.concat([delta, empty, meta, limit, oversized, afterOversized]))
  assert.deepEqual(states, ["fast_path_state", "after_oversized"])
  assert.deepEqual(resets, [1893456100000])
})

test("JSON 429 responses report Unicode-escaped limit codes", async () => {
  const body = Buffer.from('{"error":{"code":"usage\\u005flimit_reached","resets_at":42}}')
  const { resets, out } = await readTracked([body], 429, "application/json")
  assert.deepEqual(resets, [42000])
  assert.deepEqual(out, body)
})

test("SSE tracks Unicode-escaped event names and limits across chunks", async () => {
  const body = Buffer.from(
    'data: {"type":"response\\u002ecreated","response":{"id":"resp_1"}}\n\n'
    + 'data: {"type":"error","error":{"type":"usage\\u005flimit_reached","resets_at":42}}\n\n',
  )
  const split = body.indexOf("\\u") + 1
  const { ids, resets, out } = await readTracked([body.subarray(0, split), body.subarray(split)], 200, "text/event-stream")
  assert.deepEqual(ids, ["resp_1"])
  assert.deepEqual(resets, [42000])
  assert.deepEqual(out, body)
})

test("WebSocket tracks Unicode-escaped metadata and limit codes", () => {
  const states: string[] = []
  const resets: Array<number | undefined> = []
  const observe = observeWebSocketTurnState(state => states.push(state), reset => resets.push(reset))
  observe(wsTextFrame(Buffer.from('{"type":"response\\u002emetadata","headers":{"x-codex-turn-state":"turn"}}')))
  observe(wsTextFrame(Buffer.from('{"type":"error","error":{"code":"usage\\u005flimit_reached","resets_at":42}}')))
  assert.deepEqual(states, ["turn"])
  assert.deepEqual(resets, [42000])
})

test("trackResponseIds handles split UTF-8, split needles, and Node stream fast path", async () => {
  const deltaPrefix = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"héllo中🚀"}\n\n'
  const completed = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_utf8_é中🚀"}}\n\n'
  const limit = 'event: error\ndata: {"type":"error","status":429,"error":{"type":"usage_limit_reached","resets_at":1893456200}}\n\n'
  const escaped = 'data: {"type":"response\\u002ecreated","response":{"id":"resp_esc_\\u0031"}}\n\n'
  const full = Buffer.from(deltaPrefix + completed + limit + escaped)

  // Split inside UTF-8 multibyte bytes, inside "response.completed", inside "usage_limit_reached", and inside "\\u".
  const utf8Split = full.indexOf(0xf0) + 2
  const completedSplit = full.indexOf("response.completed") + 10 // right inside "response.c|ompleted"
  const limitSplit = full.indexOf("usage_limit_reached") + 6
  const escSplit = full.indexOf("\\u002e") + 1
  const splitPoints = [utf8Split, completedSplit, limitSplit, escSplit].sort((a, b) => a - b)
  const chunks: Buffer[] = []
  let prev = 0
  for (const point of splitPoints) {
    chunks.push(full.subarray(prev, point))
    prev = point
  }
  chunks.push(full.subarray(prev))

  // Web ReadableStream fallback path
  const webRes = await readTracked(chunks, 200, "text/event-stream; charset=utf-8")
  assert.deepEqual(webRes.ids, ["resp_utf8_é中🚀", "resp_esc_1"])
  assert.deepEqual(webRes.resets, [1893456200000])
  assert.equal(webRes.out.equals(full), true)

  // Node stream metadata path (consumed via Response.arrayBuffer lazy web wrapper)
  const nodeIds: string[] = []
  const nodeResets: Array<number | undefined> = []
  const nodeReadable = Readable.from(chunks)
  const nodeResponse = createNodeStreamResponse(nodeReadable, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
  // Ensure the lazy Web stream wrapper does not eagerly pull across microtasks/ticks before passthrough claims it.
  await new Promise(resolve => setImmediate(resolve))
  const trackedNode = trackResponseIds(nodeResponse, id => nodeIds.push(id), reset => nodeResets.push(reset))
  assert.equal(trackedNode, nodeResponse)
  const nodeOut = Buffer.from(await trackedNode.arrayBuffer())
  assert.deepEqual(nodeIds, ["resp_utf8_é中🚀", "resp_esc_1"])
  assert.deepEqual(nodeResets, [1893456200000])
  assert.equal(nodeOut.equals(full), true)
  assert.equal(claimNodeStream(nodeResponse), undefined)

  // Unread Node stream response remains claimable across async boundaries
  const claimable = createNodeStreamResponse(Readable.from([Buffer.from("hi")]), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
  await new Promise(resolve => setImmediate(resolve))
  const claimed = claimNodeStream(claimable)
  assert.ok(claimed)
  claimed.stream.resume()
  assert.equal(claimNodeStream(claimable), undefined)

  // discardLimitResponse observes limit on Node stream response and destroys oversized streams
  const discardResets: Array<number | undefined> = []
  const limitNode = createNodeStreamResponse(
    Readable.from([Buffer.from('{"error":{"type":"usage_limit_reached","resets_at":1893456300}}')]),
    { status: 429, headers: { "content-type": "application/json" } },
  )
  await discardLimitResponse(limitNode, reset => discardResets.push(reset))
  assert.deepEqual(discardResets, [1893456300000])

  let destroyed = false
  const bigStream = new Readable({
    read() {
      this.push(Buffer.alloc(1024 * 1024 + 1, 0x20))
      this.push(null)
    },
    destroy(err, cb) {
      destroyed = true
      cb(err)
    },
  })
  const bigNode = createNodeStreamResponse(bigStream, {
    status: 429,
    headers: { "content-type": "application/json" },
  })
  const bigResets: Array<number | undefined> = []
  await discardLimitResponse(bigNode, reset => bigResets.push(reset))
  assert.equal(destroyed, true)
  assert.deepEqual(bigResets, [])
})

test("tracks a split initial SSE BOM without changing forwarded bytes", async () => {
  const body = Buffer.from('\uFEFFdata: {"type":"response.created","response":{"id":"first"}}\n\n')
  const { ids, out } = await readTracked([body.subarray(0, 1), body.subarray(1, 2), body.subarray(2)], 200, "text/event-stream")
  assert.deepEqual(out, body)
  assert.deepEqual(ids, ["first"])
})

function sliceFixed(buf: Buffer, size: number, extraSplits: number[] = []): Buffer[] {
  const points = new Set<number>()
  for (let offset = size; offset < buf.length; offset += size) points.add(offset)
  for (const p of extraSplits) {
    if (p > 0 && p < buf.length) points.add(p)
  }
  const sorted = [...points].sort((a, b) => a - b)
  const chunks: Buffer[] = []
  let prev = 0
  for (const p of sorted) {
    chunks.push(buf.subarray(prev, p))
    prev = p
  }
  if (prev < buf.length) chunks.push(buf.subarray(prev))
  return chunks
}

test("unaligned 16 KiB SSE chunks skip delta bursts and capture start, middle, split, BOM, and CRLF events", async () => {
  const delta = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello world chunk payload 0123456789"}\n\n'
  const crlfDelta = 'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"crlf delta payload 0123456789"}\r\n\r\n'
  const created = '\uFEFFdata: {"type":"response.created","response":{"id":"resp_start"}}\n\n'
  const midCompleted = 'data: {"type":"response.completed","response":{"id":"resp_mid"}}\r\n\r\n'
  const midLimit = 'data: {"type":"error","status":429,"error":{"type":"usage_limit_reached","resets_at":1893457000}}\n\n'
  const endCompleted = 'data: {"type":"response.completed","response":{"id":"resp_end"}}\r\n\r\n'

  const burst = delta.repeat(260) // ~34 KiB (>2 unaligned 16 KiB TCP chunks)
  const crlfBurst = crlfDelta.repeat(180)
  const full = Buffer.from(created + burst + "\n" + midCompleted + crlfBurst + midLimit + burst + endCompleted)

  const bomSplit = 2
  const crlfBreakSplit = full.indexOf(midCompleted) + midCompleted.length - 2 // splits inside \r\n\r\n
  const limitWordSplit = full.indexOf("usage_limit_reached") + 8
  const endWordSplit = full.indexOf("resp_end") - 15 // splits inside "response.completed"
  const chunks = sliceFixed(full, 16 * 1024, [bomSplit, crlfBreakSplit, limitWordSplit, endWordSplit])

  const web = await readTracked(chunks, 200, "text/event-stream; charset=utf-8")
  assert.deepEqual(web.ids, ["resp_start", "resp_mid", "resp_end"])
  assert.deepEqual(web.resets, [1893457000000])
  assert.equal(web.out.equals(full), true)

  const nodeIds: string[] = []
  const nodeResets: Array<number | undefined> = []
  const nodeRes = createNodeStreamResponse(Readable.from(chunks), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
  trackResponseIds(nodeRes, id => nodeIds.push(id), reset => nodeResets.push(reset))
  const nodeOut = Buffer.from(await nodeRes.arrayBuffer())
  assert.deepEqual(nodeIds, ["resp_start", "resp_mid", "resp_end"])
  assert.deepEqual(nodeResets, [1893457000000])
  assert.equal(nodeOut.equals(full), true)
})

test("SSE Unicode escape filter ignores ANSI/non-ASCII/escaped slashes, tracks ASCII escapes across splits, and bails out safely", async () => {
  const ansiDelta = 'data: {"type":"response.output_text.delta","delta":"\\u001b[32mok\\u001b[0m — \\u2014 \\ud83d\\ude80"}\n\n'
  const escapedLiteralDelta = 'data: {"type":"response.output_text.delta","delta":"literal \\\\u002e and \\\\\\\\u005f not real"}\n\n'
  // Odd vs even preceding backslashes: \\\u002e has 2 preceding backslashes (even) -> real \u002e escape inside string.
  const evenSlashCompleted = 'data: {"type":"response\\u002ecompleted","response":{"id":"resp_even_\\u0031","note":"\\\\\\u002e"}}\n\n'
  const escapedLimit = 'data: {"type":"error","status":429,"error":{"code":"usage\\u005flimit_reached","resets_at":1893457100}}\n\n'
  // Pathological >100 \u001b in one event followed by a real \u002e escape must bail out to true and still bind.
  const pathological = `data: {"pad":"${"\\u001b".repeat(120)}","type":"response\\u002ecompleted","response":{"id":"resp_pathological"}}\n\n`

  const prefix = ansiDelta.repeat(180) + escapedLiteralDelta.repeat(180)
  const full = Buffer.from(prefix + evenSlashCompleted + ansiDelta.repeat(160) + escapedLimit + pathological)

  // Test every single split offset inside \u002e (\ | u | 0 | 0 | 2 | e) and \u005f.
  const completedEscPos = full.indexOf("response\\u002ecompleted") + "response".length
  const limitEscPos = full.indexOf("usage\\u005flimit_reached") + "usage".length
  for (const deltaOffset of [1, 2, 3, 4, 5]) {
    const chunks = sliceFixed(full, 16 * 1024, [completedEscPos + deltaOffset, limitEscPos + deltaOffset])
    const res = await readTracked(chunks, 200, "text/event-stream")
    assert.deepEqual(res.ids, ["resp_even_1", "resp_pathological"], `escape split +${deltaOffset}`)
    assert.deepEqual(res.resets, [1893457100000], `limit escape split +${deltaOffset}`)
    assert.equal(res.out.equals(full), true)
  }
})

test("targeted [a-z._] escape pre-scan skips Go HTML and ANSI bursts without JSON.parse and catches target escapes", async t => {
  const parseMock = t.mock.method(JSON, "parse")
  const goEscapes = "\\u003cdiv class=\\\"x\\\"\\u003ea \\u0026 b\\u003c/div\\u003e".repeat(25) // 100 Go escapes per event
  const ansiEscapes = "\\u001b[32mok\\u001b[0m".repeat(35) // 70 ANSI escapes per event
  const boundaryNonTargets = "\\u0020\\u002d\\u002f\\u0030\\u0039\\u005e\\u0060\\u007b\\u007d\\u007f"

  const sseIgnored = Buffer.from(
    `data: {"type":"response.output_text.delta","delta":"${goEscapes}"}\n\n`
    + `data: {"type":"response.output_text.delta","delta":"${ansiEscapes}"}\n\n`
    + `data: {"type":"response.output_text.delta","delta":"${boundaryNonTargets}"}\n\n`,
  )
  const ignoredRes = await readTracked([sseIgnored], 200, "text/event-stream")
  assert.deepEqual(ignoredRes.ids, [])
  assert.deepEqual(ignoredRes.resets, [])
  assert.equal(parseMock.mock.callCount(), 0)

  const wsStates: string[] = []
  const wsResets: Array<number | undefined> = []
  const observeWs = observeWebSocketTurnState(state => wsStates.push(state), reset => wsResets.push(reset))
  observeWs(wsTextFrame(Buffer.from(`{"type":"response.output_text.delta","delta":"${goEscapes}"}`)))
  observeWs(wsTextFrame(Buffer.from(`{"type":"response.output_text.delta","delta":"${ansiEscapes}"}`)))
  observeWs(wsTextFrame(Buffer.from(`{"type":"response.output_text.delta","delta":"${boundaryNonTargets}"}`)))
  assert.deepEqual(wsStates, [])
  assert.deepEqual(wsResets, [])
  assert.equal(parseMock.mock.callCount(), 0)

  const json429Ignored = Buffer.from(`{"error":{"code":"rate_limit","detail":"${goEscapes}${ansiEscapes}"}}`)
  const json429Res = await readTracked([json429Ignored], 429, "application/json")
  assert.deepEqual(json429Res.resets, [])
  assert.equal(parseMock.mock.callCount(), 0)

  // Real target escapes right after 50+ Go/ANSI escapes must still be caught, including uppercase hex.
  const sseTargets = Buffer.from(
    `data: {"pad":"${goEscapes}","type":"\\u0072esponse.created","response":{"id":"resp_r"}}\n\n`
    + `data: {"pad":"${ansiEscapes}","type":"response\\u002ecreated","response":{"id":"resp_dot"}}\n\n`
    + `data: {"pad":"${goEscapes}","type":"response\\u002Ecompleted","response":{"id":"resp_upper_dot"}}\n\n`
    + `data: {"pad":"${ansiEscapes}","type":"error","status":429,"error":{"code":"usage\\u005flimit_reached","resets_at":1893458000}}\n\n`
    + `data: {"pad":"${goEscapes}","type":"error","status":429,"error":{"code":"usage\\u005Flimit_reached","resets_at":1893458100}}\n\n`,
  )
  const targetRes = await readTracked([sseTargets], 200, "text/event-stream")
  assert.deepEqual(targetRes.ids, ["resp_r", "resp_dot", "resp_upper_dot"])
  assert.deepEqual(targetRes.resets, [1893458000000, 1893458100000])

  observeWs(wsTextFrame(Buffer.from(`{"pad":"${goEscapes}","type":"response.metadat\\u0061","headers":{"x-codex-turn-state":"ws_a"}}`)))
  observeWs(wsTextFrame(Buffer.from(`{"pad":"${ansiEscapes}","type":"response\\u002Emetadata","headers":{"x-codex-turn-state":"ws_dot"}}`)))
  observeWs(wsTextFrame(Buffer.from(`{"pad":"${ansiEscapes}","type":"error","status":429,"error":{"code":"usage\\u005Flimit_reached","resets_at":1893458200}}`)))
  assert.deepEqual(wsStates, ["ws_a", "ws_dot"])
  assert.deepEqual(wsResets, [1893458200000])

  // Verify upper-bound target escape \u007A ('z') triggers JSON.parse while \u007B ('{') and \u0060 ('`') do not.
  parseMock.mock.resetCalls()
  observeWs(wsTextFrame(Buffer.from('{"type":"response.output_text.delta","delta":"\\u007A"}')))
  assert.equal(parseMock.mock.callCount(), 1)
  parseMock.mock.resetCalls()
  observeWs(wsTextFrame(Buffer.from('{"type":"response.output_text.delta","delta":"\\u0060\\u007B\\u007b"}')))
  assert.equal(parseMock.mock.callCount(), 0)
})

test("targeted escape pre-scan handles split \\u00/\\u002/\\u002e boundaries and odd vs even preceding backslashes", async t => {
  const parseMock = t.mock.method(JSON, "parse")
  const goPad = "\\u003cspan\\u003e\\u0026\\u003c/span\\u003e".repeat(20)

  // Odd preceding backslashes (\\u0072 and \\\\u0072) are escaped literals and must skip JSON.parse.
  const oddSlashes = Buffer.from(
    `data: {"type":"response.output_text.delta","delta":"${goPad} \\\\u0072 \\\\\\\\u0072"}\n\n`,
  )
  await readTracked([oddSlashes], 200, "text/event-stream")
  assert.equal(parseMock.mock.callCount(), 0)

  // Even preceding backslashes (\\\u0072 = escaped backslash + real \u0072) must trigger JSON.parse.
  const evenSlashes = Buffer.from(
    'data: {"type":"response.output_text.delta","delta":"\\\\\\u0072"}\n\n',
  )
  await readTracked([evenSlashes], 200, "text/event-stream")
  assert.equal(parseMock.mock.callCount(), 1)

  // Split \u00, \u002, and \u002e right at chunk boundaries after 60 Go escapes must still capture the event.
  const splitTarget = Buffer.from(
    `data: {"type":"response.output_text.delta","delta":"${goPad}"}\n\n`
    + `data: {"pad":"${goPad}","type":"response\\u002ecreated","response":{"id":"resp_split"}}\n\n`,
  )
  const escAt = splitTarget.indexOf("\\u002e")
  for (const offset of [4, 5, 6]) {
    const res = await readTracked([splitTarget.subarray(0, escAt + offset), splitTarget.subarray(escAt + offset)], 200, "text/event-stream")
    assert.deepEqual(res.ids, ["resp_split"], `split at \\u002e + ${offset}`)
  }

  // Chunk ending with \\u00 (odd slash) followed by 72 in next chunk skips JSON.parse; \\\u00 (even) triggers it.
  parseMock.mock.resetCalls()
  const splitOdd = Buffer.from('data: {"type":"response.output_text.delta","delta":"\\\\u0072"}\n\n')
  const oddAt = splitOdd.indexOf("\\u00")
  await readTracked([splitOdd.subarray(0, oddAt + 4), splitOdd.subarray(oddAt + 4)], 200, "text/event-stream")
  assert.equal(parseMock.mock.callCount(), 0)

  const splitEven = Buffer.from('data: {"type":"response.output_text.delta","delta":"\\\\\\u0072"}\n\n')
  const evenAt = splitEven.indexOf("\\u00")
  await readTracked([splitEven.subarray(0, evenAt + 4), splitEven.subarray(evenAt + 4)], 200, "text/event-stream")
  assert.equal(parseMock.mock.callCount(), 1)

  // 9+ escaped literal target sequences (\\u002e) still bail out to JSON.parse via maxEscapeChecks.
  parseMock.mock.resetCalls()
  const escapedBurst = Buffer.from(`data: {"type":"response.output_text.delta","delta":"${"\\\\u002e".repeat(12)}"}\n\n`)
  await readTracked([escapedBurst], 200, "text/event-stream")
  assert.equal(parseMock.mock.callCount(), 1)
})
