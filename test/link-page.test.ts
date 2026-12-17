import assert from "node:assert/strict"
import { test } from "node:test"
import type { Span } from "fleetlink/trace"
import type { StreamMessage } from "fleetlink/stream"
import { describeStatus, failureWords, followsNewest, mixedContentNote, networkAccessNote, routeName, sendRefusal } from "../app/utils/link-status.ts"
import { formatMs, mergeSpans, rootSpan, slowestHop, slowestLine, timeline, traceKind } from "../app/utils/link-trace.ts"
import { applyStream, clip, emptyTranscript, toolSummary, transcriptRows, unsettled, type LinkMessage } from "../app/utils/link-transcript.ts"

const span = (spanId: string, parentId: string | null, name: string, startMs: number, endMs: number, extra: Partial<Span> = {}): Span =>
  ({ traceId: "t".repeat(32), spanId, parentId, hop: "client", name, startMs, endMs, code: "ok", ...extra })

test("device and machine spans merge once each on one axis, with the gaps between hops", () => {
  const device = [span("a", null, "client.request", 0, 100), span("b", "a", "client.wait", 0, 10)]
  const machine = [span("c", "a", "machine.request", 30, 90, { hop: "machine" }), span("d", "c", "handler.sessions.list", 35, 85, { hop: "handler" }), span("b", "a", "client.wait", 0, 10)]
  const merged = mergeSpans(device, machine)
  assert.deepEqual(merged.map(s => `${s.spanId}:${s.side}`), ["a:device", "b:device", "c:machine", "d:machine"])
  const { total, rows } = timeline(merged)
  assert.equal(total, 100)
  assert.deepEqual(rows.map(row => [row.span.spanId, row.depth, row.offset, row.gap]), [["a", 0, 0, 0], ["b", 1, 0, 0], ["c", 1, 30, 0], ["d", 2, 35, 0]])
  const tied = timeline(mergeSpans([span("child", "parent", "client.request", 0, 50), span("parent", null, "page.send", 0, 50)], []))
  assert.deepEqual(tied.rows.map(row => [row.span.spanId, row.depth]), [["parent", 0], ["child", 1]])
  assert.equal(timeline(mergeSpans([span("x", null, "one", 0, 10), span("y", null, "two", 25, 30)], [])).rows[1]!.gap, 15)
})

test("the slowest hop counts a span's own time, not its children's", () => {
  const merged = mergeSpans([span("a", null, "client.request", 0, 100)], [span("c", "a", "machine.request", 10, 90, { hop: "machine" }), span("d", "c", "handler.sessions.list", 15, 85, { hop: "handler" })])
  const slowest = slowestHop(merged)
  assert.equal(slowest?.span.name, "handler.sessions.list")
  assert.equal(slowest?.ms, 70)
  assert.equal(slowestLine(merged), "Most of the 100 ms went to handler.sessions.list on the machine (70 ms).")
  const failed = mergeSpans([span("a", null, "client.request", 0, 40, { code: "timeout" })], [])
  assert.equal(slowestLine(failed), "Most of the 40 ms went to client.request in this browser (40 ms). client.request failed with timeout.")
  const tried = mergeSpans([span("a", null, "client.pair", 0, 40), span("b", "a", "route.probe", 0, 10, { code: "probe_failed" }), span("c", "a", "route.probe", 0, 20)], [])
  assert.equal(slowestLine(tried), "Most of the 40 ms went to client.pair in this browser (20 ms).", "one route that does not answer is not a failed pairing")
})

test("a trace is named by the span that started it", () => {
  assert.equal(traceKind(span("a", null, "client.connect", 0, 1)), "connect")
  assert.equal(traceKind(span("a", null, "client.pair", 0, 1)), "pair")
  assert.equal(traceKind(span("a", null, "page.send", 0, 1)), "send")
  assert.equal(traceKind(span("a", null, "page.request", 0, 1, { attributes: { method: "sessions.list" } })), "request")
  assert.equal(rootSpan([span("b", "a", "child", 1, 2), span("a", "elsewhere", "page.request", 0, 3)])?.spanId, "a")
})

const message = (text: string, at = Date.parse("2026-12-16T10:00:00.000Z"), extra: Partial<LinkMessage> = {}): LinkMessage => ({ role: "assistant", at, text, tools: [], results: [], ...extra })
const event = (seq: number, data: unknown, trace?: string): StreamMessage =>
  ({ kind: "event", topic: "session:x", seq, data, at: 0, ...(trace && { trace: { traceId: trace, spanId: "s".repeat(16), sampled: true } }) })

test("the transcript takes the tail, appends each event once and says when it reloaded after a gap", () => {
  let state = applyStream(emptyTranscript(), { kind: "snapshot", topic: "session:x", seq: 4, data: { messages: [message("one"), message("two")] } }, 0)
  state = applyStream(state, event(5, { type: "message", message: message("three", Date.parse("2026-12-16T10:00:00.000Z")) }), Date.parse("2026-12-16T10:00:00.250Z"))
  state = applyStream(state, event(5, { type: "message", message: message("three") }), 0)
  state = applyStream(state, event(6, { type: "message", message: message("four") }, "trace-1"), 0)
  assert.deepEqual(state.entries.map(entry => entry.message.text), ["one", "two", "three", "four"])
  assert.equal(state.entries[2]!.writtenToShownMs, 250)
  assert.equal(state.entries[3]!.traceId, "trace-1")
  assert.equal(state.notice, null)

  state = applyStream(state, { kind: "gap", topic: "session:x", from: 6, oldest: 0, head: 1 }, 0)
  state = applyStream(state, { kind: "snapshot", topic: "session:x", seq: 1, data: { messages: [message("three"), message("four"), message("five")] } }, 0)
  assert.deepEqual(state.entries.map(entry => entry.message.text), ["three", "four", "five"])
  assert.match(state.notice ?? "", /Reloaded the latest messages/)
  state = applyStream(state, event(2, { type: "message", message: message("six") }), 0)
  assert.equal(state.entries.at(-1)!.message.text, "six")

  const failed = applyStream(state, { kind: "error", topic: "session:x", error: Object.assign(new Error("gone"), { code: "not_found", traceId: "abc" }) as never }, 0)
  assert.deepEqual(failed.error, { code: "not_found", traceId: "abc" })
})

test("tool calls read as one line and join their results; result-only messages fold away", () => {
  assert.equal(toolSummary(JSON.stringify({ command: "ls -la\npwd", timeout: 5 })), "ls -la")
  assert.equal(toolSummary(JSON.stringify({ file_path: "/work/demo/a.ts" })), "/work/demo/a.ts")
  assert.equal(toolSummary("{\"pattern\":\"TODO\",\"path\":\"/work/demo/very/long…"), "TODO")
  assert.equal(toolSummary("plain input\nsecond line"), "plain input")
  const rows = transcriptRows([
    { key: "a", message: message("", undefined, { tools: [{ id: "t1", name: "Bash", input: "{}" }] }) },
    { key: "b", message: message("", undefined, { role: "user", results: [{ id: "t1", text: "ok", error: false }] }) },
    { key: "c", message: message("done") },
  ])
  assert.deepEqual(rows.map(row => row.key), ["a", "c"])
  assert.deepEqual(rows[0]!.tools[0]!.result, { id: "t1", text: "ok", error: false })
  assert.deepEqual(clip("short"), { short: "short", cut: false })
  assert.deepEqual(clip("1\n2\n3\n4\n5"), { short: "1\n2\n3\n4", cut: true })
  assert.equal(clip("x".repeat(500)).short.length, 280)
})

test("a pending send settles when an entry carries its trace id", () => {
  const pending = [{ id: "1", text: "hi", traceId: "t1", state: "pending" as const }, { id: "2", text: "again", traceId: "t2", state: "pending" as const }]
  assert.deepEqual(unsettled(pending, [{ key: "e1", message: message("hi"), traceId: "t1" }]).map(send => send.id), ["2"])
})

test("connection states read in plain words", () => {
  const base = { route: null, attempt: 0, retryAt: null, error: null }
  assert.equal(describeStatus({ ...base, state: "open" }, 0), "Connected")
  assert.equal(describeStatus({ ...base, state: "connecting" }, 0), "Connecting")
  assert.equal(describeStatus({ ...base, state: "backoff", attempt: 2, retryAt: 3200 }, 0), "Reconnecting, attempt 3, in 4 s")
  assert.equal(describeStatus({ ...base, state: "blocked", error: { code: "session_revoked" } as never }, 0), "Blocked: the machine revoked this device")
  assert.equal(routeName("quick-tunnel"), "Cloudflare quick tunnel")
  const loopback = { route: "loopback", httpUrl: "http://127.0.0.1:18477", wsUrl: "ws://127.0.0.1:18477/fleetlink/ws", needsEnvelope: false }
  assert.equal(mixedContentNote("http:", loopback, null), null)
  assert.match(mixedContentNote("https:", loopback, null) ?? "", /Safari blocks it/)
  assert.match(mixedContentNote("https:", loopback, "no_route") ?? "", /blocked/)
  assert.equal(mixedContentNote("https:", { ...loopback, route: "tailscale", httpUrl: "https://box.example.ts.net" }, null), null)
})

test("the page says what to do about the browser's local network permission", () => {
  assert.match(networkAccessNote("prompt") ?? "", /Choose Allow/)
  assert.match(networkAccessNote("denied") ?? "", /site's settings/)
  assert.equal(networkAccessNote("granted"), null)
  assert.equal(networkAccessNote(null), null)
})

test("span times keep a decimal under ten milliseconds", () => {
  assert.deepEqual([0.04, 0.3, 4.25, 84.4, 1234].map(formatMs), ["<0.1 ms", "0.3 ms", "4.3 ms", "84 ms", "1.2 s"])
})

test("each refusal from the machine reads as a sentence, other codes do not", () => {
  assert.equal(sendRefusal("host:session_busy"), "This session is still working on the last message. Send again when it finishes.")
  for (const code of ["host:text_empty", "host:text_nul", "host:text_too_long", "host:send_unsupported", "host:session_unknown", "host:adapter_failed"])
    assert.match(sendRefusal(code) ?? "", /\.$/)
  assert.equal(sendRefusal("insufficient_scope"), null)
})

test("a live view keeps following unless the reader moved up", () => {
  const at = { following: true, top: 100, lastTop: 100 }
  assert.equal(followsNewest({ ...at, atBottom: false }), true, "the page grew under a reader who did not move")
  assert.equal(followsNewest({ ...at, top: 90, atBottom: false }), false, "the reader scrolled up")
  assert.equal(followsNewest({ following: false, top: 200, lastTop: 100, atBottom: false }), false, "still reading above")
  assert.equal(followsNewest({ following: false, top: 200, lastTop: 100, atBottom: true }), true, "back at the bottom")
})

test("a failure with a known code reads as plain words, any other keeps its message", () => {
  assert.match(failureWords("no_route", "no route reached the machine (loopback: probe_failed)"), /^Couldn’t reach your computer\./)
  assert.equal(failureWords("redeem_failed", "This pairing grant is not valid."), "This pairing grant is not valid.")
  assert.equal(failureWords("internal_error"), "Failed")
})
