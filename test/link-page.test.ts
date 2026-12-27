import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import type { Span } from "fleetlink/trace"
import type { StreamMessage } from "fleetlink/stream"
import * as linkStatus from "../app/utils/link-status.ts"
import { describeStatus, failureWords, followsNewest, mixedContentNote, networkAccessNote, routeName, sendRefusal } from "../app/utils/link-status.ts"
import { formatMs, mergeSpans, rootSpan, slowestHop, slowestLine, timeline, traceKind } from "../app/utils/link-trace.ts"
import * as linkTranscript from "../app/utils/link-transcript.ts"
import { applyStream, clip, createTranscriptStream, emptyTranscript, formatRowTime, toolSummary, transcriptRows, unsettled, type LinkMessage } from "../app/utils/link-transcript.ts"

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

test("incremental transcript stream matches full rebuild across snapshots, appends, tool pairing, reset, gap, error and session switch", () => {
  const stream = createTranscriptStream()
  let refState = emptyTranscript()

  const step = (msg: StreamMessage, now = 0) => {
    refState = applyStream(refState, msg, now)
    const update = stream.apply(msg, now)
    assert.deepEqual(stream.state, refState)
    assert.deepEqual(stream.rows, transcriptRows(refState.entries))
    return update
  }

  // Initial snapshot with paired tool, open tool, result-only message, and text message
  const t0 = Date.parse("2026-12-16T10:00:00.000Z")
  assert.deepEqual(step({
    kind: "snapshot",
    topic: "session:x",
    seq: 10,
    data: {
      messages: [
        message("Starting", t0, { tools: [{ id: "t1", name: "Bash", input: JSON.stringify({ command: "echo hi\nmore" }) }, { id: "t2", name: "Read", input: "{\"file_path\":\"/a/b.ts" }] }),
        message("", t0 + 1000, { role: "user", results: [{ id: "t1", text: "hi", error: false }] }),
        message("Checking", t0 + 2000),
      ],
    },
  }), { changed: true, rowsChanged: true })
  assert.equal(stream.rows.length, 2)
  assert.equal(stream.rows[0]!.tools[0]!.summary, "echo hi")
  assert.equal(stream.rows[0]!.tools[1]!.summary, "/a/b.ts")
  assert.equal(stream.rows[0]!.timeText, formatRowTime(t0))
  assert.equal(stream.rows[0]!.timeText, new Date(t0).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }))

  // Incremental append preserves existing row object references
  const snapRow0 = stream.rows[0]!
  const snapRow1 = stream.rows[1]!
  const appendUpdate = step(event(11, { type: "message", message: message("Next step", t0 + 3000, { tools: [{ id: "t3", name: "Bash", input: JSON.stringify({ command: "pnpm test" }) }] }) }, "trace-a"), t0 + 3120)
  assert.deepEqual(appendUpdate, { changed: true, rowsChanged: true, writtenToShownMs: 120 })
  assert.equal(stream.rows[0], snapRow0)
  assert.equal(stream.rows[1], snapRow1)
  assert.equal(stream.rows.length, 3)

  // Duplicate / stale seq is a no-op
  const row2 = stream.rows[2]!
  assert.deepEqual(step(event(11, { type: "message", message: message("dup", t0 + 4000) }), t0 + 4000), { changed: false, rowsChanged: false })
  assert.equal(stream.rows[2], row2)

  // Tool result updates ONLY the matching row, keeping all other rows referentially identical
  assert.equal(step(event(12, { type: "message", message: message("", t0 + 5000, { role: "user", results: [{ id: "t2", text: "1\n2\n3\n4\n5", error: false }] }) }), t0 + 5010).rowsChanged, true)
  assert.notEqual(stream.rows[0], snapRow0)
  assert.equal(stream.rows[1], snapRow1)
  assert.equal(stream.rows[2], row2)
  assert.deepEqual(stream.rows[0]!.tools[1]!.resultClip, { short: "1\n2\n3\n4", cut: true })

  // Multiple results in one message across two rows + an orphan result for an unknown tool
  const updatedRow0 = stream.rows[0]!
  assert.equal(step(event(13, { type: "message", message: message("", t0 + 6000, { role: "user", results: [{ id: "t3", text: "passed", error: false }, { id: "t_future", text: "arrived early", error: true }] }) }), t0 + 6010).rowsChanged, true)
  assert.equal(stream.rows[0], updatedRow0)
  assert.equal(stream.rows[1], snapRow1)
  assert.notEqual(stream.rows[2], row2)

  // Out-of-order result that arrived earlier pairs when its tool call arrives
  const updatedRow2 = stream.rows[2]!
  step(event(14, { type: "message", message: message("", t0 + 7000, { tools: [{ id: "t_future", name: "Bash", input: "{}" }] }) }), t0 + 7010)
  assert.equal(stream.rows[2], updatedRow2)
  assert.deepEqual(stream.rows[3]!.tools[0]!.result, { id: "t_future", text: "arrived early", error: true })

  // Pure orphan result does not mark rows as changed
  assert.equal(step(event(15, { type: "message", message: message("", t0 + 8000, { role: "user", results: [{ id: "t_orphan", text: "ignored", error: false }] }) }), t0 + 8010).rowsChanged, false)

  // Error leaves rows intact
  assert.deepEqual(step({ kind: "error", topic: "session:x", error: Object.assign(new Error("gone"), { code: "not_found", traceId: "err-1" }) as never }), { changed: true, rowsChanged: false })

  // Gap + snapshot clears prior tool indices and results cleanly
  assert.deepEqual(step({ kind: "gap", topic: "session:x", from: 15, oldest: 0, head: 2 }), { changed: true, rowsChanged: false })
  assert.deepEqual(step({ kind: "snapshot", topic: "session:x", seq: 2, data: { messages: [message("After gap", t0 + 9000, { tools: [{ id: "t1", name: "Bash", input: "{}" }] })] } }), { changed: true, rowsChanged: true })
  assert.equal(stream.rows.length, 1)
  assert.equal(stream.rows[0]!.tools[0]!.result, undefined, "stale pre-gap result must not attach to post-gap tool with same id")
  assert.match(stream.state.notice ?? "", /Reloaded the latest messages/)

  // Reset event clears prior tool indices and results cleanly
  step(event(3, { type: "message", message: message("", t0 + 9500, { role: "user", results: [{ id: "t1", text: "from-before-reset", error: false }] }) }), t0 + 9500)
  assert.deepEqual(step(event(4, { type: "reset", messages: [message("Rewritten", t0 + 10000, { tools: [{ id: "t1", name: "Bash", input: "{}" }] })] }), t0 + 10000), { changed: true, rowsChanged: true })
  assert.equal(stream.rows.length, 1)
  assert.equal(stream.rows[0]!.tools[0]!.result, undefined, "stale pre-reset result must not attach after reset")
  assert.match(stream.state.notice ?? "", /rewritten/)

  // Session switch reset clears state and indices
  stream.reset()
  refState = emptyTranscript()
  assert.deepEqual(stream.state, refState)
  assert.equal(stream.rows.length, 0)
  step(event(1, { type: "message", message: message("New session", t0 + 11000, { tools: [{ id: "t1", name: "Bash", input: "{}" }] }) }), t0 + 11000)
  assert.equal(stream.rows.length, 1)
  assert.equal(stream.rows[0]!.tools[0]!.result, undefined)
})

test("unsettled short-circuits without scanning entries when waiting is empty, and stream.unsettled settles by trace id", () => {
  let reads = 0
  const entries = new Proxy([{ key: "e1", message: message("hi"), traceId: "t1" }], {
    get(target, prop, receiver) {
      reads++
      return Reflect.get(target, prop, receiver)
    },
  })
  assert.deepEqual(unsettled([], entries), [])
  assert.equal(reads, 0, "empty pending sends must not scan entries")

  const stream = createTranscriptStream()
  const pending = [{ id: "1", text: "hi", traceId: "t1", state: "pending" as const }, { id: "2", text: "again", traceId: "t2", state: "pending" as const }]
  assert.deepEqual(stream.unsettled([]), [])
  assert.deepEqual(stream.unsettled(pending).map(s => s.id), ["1", "2"])
  stream.apply(event(1, { type: "message", message: message("hi") }, "t1"), 0)
  assert.deepEqual(stream.unsettled(pending).map(s => s.id), ["2"])
  stream.reset()
  assert.deepEqual(stream.unsettled(pending).map(s => s.id), ["1", "2"])
})

test("clip and toolSummary match edge cases without regex or split regressions", () => {
  assert.deepEqual(clip("", 10, 2), { short: "", cut: false })
  assert.deepEqual(clip("abc", 0, 2), { short: "", cut: true })
  assert.deepEqual(clip("abc", 10, 0), { short: "", cut: true })
  assert.deepEqual(clip("1\n2\n3\n4", 280, 4), { short: "1\n2\n3\n4", cut: false })
  assert.deepEqual(clip("1\n2\n3\n4\n", 280, 4), { short: "1\n2\n3\n4", cut: true })
  assert.deepEqual(clip("a\nbc", 2, 1), { short: "a", cut: true })
  assert.deepEqual(clip("ab\nc", 2, 1), { short: "ab", cut: true })
  assert.equal(toolSummary(JSON.stringify({ prompt: "x".repeat(90) })), `${"x".repeat(79)}…`)
  assert.equal(toolSummary("{\"command\":\"echo \\\"ok\\\"\\nnext"), "echo \\\"ok\\\"")
  assert.equal(toolSummary("{}"), "{}")
})

interface TestNode {
  type: string
  text: string
  props: Record<string, unknown>
  children: TestNode[]
  parent: TestNode | null
  scrollHeight: number
  scrollTop: number
  clientHeight: number
  scrollTo: (opts?: unknown) => void
}

function makeClientRenderer() {
  const makeNode = (type: string, text = ""): TestNode => ({
    type, text, props: {}, children: [], parent: null, scrollHeight: 0, scrollTop: 0, clientHeight: 0, scrollTo() {},
  })
  const renderer = vue.createRenderer<TestNode, TestNode>({
    createElement: tag => makeNode(tag),
    createText: text => makeNode("#text", text),
    createComment: text => makeNode("#comment", text),
    setText: (node, text) => { node.text = text },
    setElementText: (el, text) => { el.text = text; el.children.length = 0 },
    patchProp: (el, key, _prev, next) => { el.props[key] = next },
    insert: (child, parent, anchor) => {
      child.parent = parent
      if (!anchor) parent.children.push(child)
      else {
        const idx = parent.children.indexOf(anchor)
        if (idx >= 0) parent.children.splice(idx, 0, child)
        else parent.children.push(child)
      }
    },
    remove: (child) => {
      const parent = child.parent
      if (!parent) return
      const idx = parent.children.indexOf(child)
      if (idx >= 0) parent.children.splice(idx, 1)
      child.parent = null
    },
    parentNode: node => node.parent,
    nextSibling: (node) => {
      const parent = node.parent
      if (!parent) return null
      const idx = parent.children.indexOf(node)
      return idx >= 0 && idx + 1 < parent.children.length ? parent.children[idx + 1]! : null
    },
  })
  return { renderer, root: makeNode("root") }
}

function compileClientSfc(relPath: string, globals: Record<string, unknown>, modules: Record<string, unknown>) {
  const source = readFileSync(new URL(`../app/components/everyplace/${relPath}`, import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename: relPath }).descriptor, { id: relPath, inlineTemplate: true, templateOptions: { ssr: false } })
  const { code } = transformSync(`import { computed, ref, shallowRef, toRef, watch, nextTick, onMounted, useTemplateRef, useId } from "vue";\n${script.content}`, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } })
  const module = { exports: {} as { default?: vue.Component } }
  const load = (name: string) => name === "vue" ? vue : modules[name] ?? {}
  new Function("require", "module", ...Object.keys(globals), code)(load, module, ...Object.values(globals))
  return module.exports.default!
}

function findNodes(root: TestNode, predicate: (node: TestNode) => boolean, out: TestNode[] = []): TestNode[] {
  if (predicate(root)) out.push(root)
  for (const child of root.children) findNodes(child, predicate, out)
  return out
}

function textContent(node: TestNode): string {
  return node.type === "#text" ? node.text : node.text + node.children.map(textContent).join("")
}

test("LinkLive isolates composer keystrokes, streams incrementally, and recovers across reconnect, gap, reset and session switch", async (t) => {
  const machine = { id: "m1", label: "Studio", scopes: ["read", "send"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0 }
  const session = { id: "s1", tool: "claude", title: "Demo", folder: "/work", lastActivity: 0, send: { via: "claude" as const } }
  const checks = { writtenToShownMs: [] as number[] }
  const traceItems = vue.shallowRef<{ id: string }[]>([])

  type Handler = (msg: StreamMessage) => void
  interface FakeConnection {
    subscribe: (topic: string, cb: Handler, opts?: { cursor?: unknown }) => () => void
    cursor: (topic: string) => unknown
  }
  const subscriptions: { topic: string, cursor: unknown }[] = []
  let activeHandler: Handler | null = null
  const makeConnection = (savedCursor: unknown): FakeConnection => ({
    subscribe(topic, cb, opts) {
      subscriptions.push({ topic, cursor: opts?.cursor ?? null })
      activeHandler = cb
      return () => { if (activeHandler === cb) activeHandler = null }
    },
    cursor: () => savedCursor,
  })
  const currentConnection = vue.shallowRef<FakeConnection | undefined>(makeConnection("cur-1"))
  const linkMock = {
    machines: vue.ref([machine]),
    connection: (id?: string | null) => id === "m1" ? currentConnection.value : undefined,
    answered: () => {},
    checks,
    request: async () => ({ result: { accepted: true, via: "claude" }, traceId: "trace-send" }),
  }

  const sessionSource = readFileSync(new URL("../app/composables/useLinkSession.ts", import.meta.url), "utf8")
  const { code: sessionCode } = transformSync(sessionSource, { loader: "ts", format: "cjs" })
  const sessionMod = { exports: {} as typeof import("../app/composables/useLinkSession.ts") }
  new Function("require", "module", "ref", "shallowRef", "watch", sessionCode)(
    (name: string) => name === "../utils/link-transcript" ? linkTranscript : name === "../utils/link-status" ? linkStatus : { useLinkMachines: () => linkMock },
    sessionMod,
    vue.ref,
    vue.shallowRef,
    vue.watch,
  )

  let rowRenders = 0
  let liveRenders = 0
  const wrapRenderCounter = (comp: vue.Component, onRender: () => void): vue.Component => {
    const raw = comp as vue.ComponentOptions & { setup?: (props: Record<string, unknown>, ctx: vue.SetupContext) => unknown }
    return {
      ...raw,
      setup(props: Record<string, unknown>, ctx: vue.SetupContext) {
        const res = raw.setup?.(props, ctx)
        if (typeof res === "function") {
          return function (this: unknown, ...args: unknown[]) {
            onRender()
            return (res as (...a: unknown[]) => unknown).apply(this, args)
          }
        }
        return res
      },
    }
  }

  const failureNote = compileClientSfc("link/LinkFailureNote.vue", {}, { "../../../utils/link-status": linkStatus })
  const liveRowRaw = compileClientSfc("link/LinkLiveRow.vue", {}, {})
  const liveRow = wrapRenderCounter(liveRowRaw, () => { rowRenders++ })
  const liveComposer = compileClientSfc("link/LinkLiveComposer.vue", {}, {})
  const liveRaw = compileClientSfc(
    "link/LinkLive.vue",
    {
      useLinkMachines: () => linkMock,
      useLinkTraces: () => ({ items: traceItems }),
      useLinkSession: sessionMod.exports.useLinkSession,
    },
    {
      "../../../utils/link-status": linkStatus,
      "./LinkFailureNote.vue": failureNote,
      "./LinkLiveRow.vue": liveRow,
      "./LinkLiveComposer.vue": liveComposer,
    },
  )
  const LinkLive = wrapRenderCounter(liveRaw, () => { liveRenders++ })

  const target = vue.ref<{ machineId: string, sessionId: string } | null>({ machineId: "m1", sessionId: "s1" })
  const { renderer, root } = makeClientRenderer()
  const app = renderer.createApp({
    setup: () => () => vue.h(LinkLive, { target: target.value, session: target.value?.sessionId === "readonly" ? null : session }),
  })
  app.config.warnHandler = () => {}
  app.component("UiTextarea", vue.defineComponent({
    props: { modelValue: { type: String, default: "" } },
    emits: ["update:modelValue"],
    setup(props, { emit }) {
      return () => vue.h("textarea", {
        value: props.modelValue,
        onInput: (value: string) => emit("update:modelValue", value),
      })
    },
  }))
  app.component("UiButton", vue.defineComponent({
    props: { label: String, disabled: Boolean, loading: Boolean },
    setup: props => () => vue.h("button", { disabled: props.disabled }, props.label),
  }))
  app.component("UiIcon", vue.defineComponent({
    props: { name: String },
    setup: props => () => vue.h("i", { name: props.name }),
  }))
  app.component("UiSkeleton", vue.defineComponent({ setup: () => () => vue.h("span") }))
  app.mount(root)
  t.after(() => app.unmount())

  // Load 120-message snapshot (80 visible rows: 40 tool_use + 40 assistant text; 40 tool_result folded)
  const baseAt = Date.parse("2026-12-16T10:00:00.000Z")
  const snapMessages: LinkMessage[] = []
  for (let i = 1; i <= 120; i++) {
    const toolId = `t_${Math.floor((i - 1) / 3)}`
    if (i % 3 === 1) {
      snapMessages.push(message(`Step ${i}`, baseAt + i * 1000, { tools: [{ id: toolId, name: "Bash", input: JSON.stringify({ command: `cmd ${i}` }) }] }))
    } else if (i % 3 === 2) {
      snapMessages.push(message("", baseAt + i * 1000, { role: "user", results: [{ id: toolId, text: "ok", error: false }] }))
    } else {
      snapMessages.push(message(Array.from({ length: 20 }, (_, k) => `line ${k}`).join("\n"), baseAt + i * 1000))
    }
  }
  activeHandler!({ kind: "snapshot", topic: "session:s1", seq: 120, data: { messages: snapMessages } })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.type === "article").length, 80)

  // 20 keystrokes in composer must trigger ZERO LinkLive and ZERO LinkLiveRow renders
  rowRenders = 0
  liveRenders = 0
  const textarea = findNodes(root, n => n.type === "textarea")[0]!
  const onInput = textarea.props.onInput as (value: string) => void
  let typed = ""
  for (let k = 0; k < 20; k++) {
    typed += "a"
    onInput(typed)
    await vue.nextTick()
  }
  assert.equal(liveRenders, 0, "typing in the composer must not re-render LinkLive")
  assert.equal(rowRenders, 0, "typing in the composer must not re-render any transcript row")

  // 30 live stream events (10 tool calls + 10 tool results + 10 text rows = 30 row updates/mounts total)
  rowRenders = 0
  for (let j = 1; j <= 30; j++) {
    const seq = 120 + j
    const toolId = `live_${Math.floor((j - 1) / 3)}`
    if (j % 3 === 1) {
      activeHandler!(event(seq, { type: "message", message: message(`Live ${j}`, baseAt + seq * 1000, { tools: [{ id: toolId, name: "Bash", input: JSON.stringify({ command: `run ${j}` }) }] }) }))
    } else if (j % 3 === 2) {
      activeHandler!(event(seq, { type: "message", message: message("", baseAt + seq * 1000, { role: "user", results: [{ id: toolId, text: "done", error: false }] }) }))
    } else {
      activeHandler!(event(seq, { type: "message", message: message(`Reply ${j}`, baseAt + seq * 1000) }))
    }
    await vue.nextTick()
  }
  assert.equal(findNodes(root, n => n.type === "article").length, 100)
  assert.equal(rowRenders, 30, "each live event should render only the new or updated row")

  // Expanding one long row only re-renders that single row
  rowRenders = 0
  const showAllBtn = findNodes(root, n => n.type === "button" && textContent(n).includes("Show all"))[0]!
  ;(showAllBtn.props.onClick as () => void)()
  await vue.nextTick()
  assert.equal(rowRenders, 1, "toggling Show all should re-render only that row")

  // Dropped connection -> reconnect resumes with saved cursor without wiping rows, then gap + snapshot reloads cleanly
  currentConnection.value = undefined
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.type === "article").length, 100)
  currentConnection.value = makeConnection("cur-2")
  await vue.nextTick()
  assert.equal(subscriptions.at(-1)!.cursor, "cur-1")
  activeHandler!({ kind: "gap", topic: "session:s1", from: 150, oldest: 0, head: 5 })
  activeHandler!({ kind: "snapshot", topic: "session:s1", seq: 5, data: { messages: [message("After reconnect gap", baseAt + 200_000)] } })
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.type === "article").length, 1)
  assert.match(textContent(root), /Reloaded the latest messages/)

  // Reset event replaces rows cleanly
  activeHandler!(event(6, { type: "reset", messages: [message("After reset", baseAt + 201_000)] }))
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.type === "article").length, 1)
  assert.match(textContent(root), /After reset/)

  // A read-only session unmounts the composer without losing the original draft.
  target.value = { machineId: "m1", sessionId: "readonly" }
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.type === "textarea").length, 0)
  target.value = { machineId: "m1", sessionId: "s1" }
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.type === "textarea")[0]!.props.value, typed)

  // Session switch clears transcript and subscribes with null cursor
  target.value = { machineId: "m1", sessionId: "s2" }
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.type === "textarea")[0]!.props.value, "")
  assert.equal(subscriptions.at(-1)!.topic, "session:s2")
  assert.equal(subscriptions.at(-1)!.cursor, null)
  assert.equal(findNodes(root, n => n.type === "article").length, 0)
  activeHandler!({ kind: "snapshot", topic: "session:s2", seq: 1, data: { messages: [message("Second session", baseAt + 202_000)] } })
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.type === "article").length, 1)
  assert.match(textContent(root), /Second session/)

  // Closing session (target = null) clears resume cursor so reopening starts fresh
  target.value = null
  await vue.nextTick()
  target.value = { machineId: "m1", sessionId: "s2" }
  await vue.nextTick()
  assert.equal(subscriptions.at(-1)!.cursor, null)
})
