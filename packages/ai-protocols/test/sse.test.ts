import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import {
  EventStreamParser,
  TruncatedStreamError,
  decodeEvents,
  encodeComment,
  encodeEvent,
  encodeEvents,
  readEventStream,
  toEventStream,
} from "../src/sse.ts"

const encoder = new TextEncoder()

async function* fromChunks(chunks: Array<Uint8Array | string>) {
  yield* chunks
}

async function* fromEvents(events: readonly Record<string, unknown>[]) {
  yield* events
}

function splitBytes(bytes: Uint8Array, sizes: number[]): Uint8Array[] {
  const chunks: Uint8Array[] = []
  let offset = 0
  let index = 0
  while (offset < bytes.length) {
    const size = sizes[index++ % sizes.length]
    chunks.push(bytes.subarray(offset, offset + size))
    offset += size
  }
  return chunks
}

function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
}

describe("EventStreamParser", () => {
  it("handles LF, CRLF and CR line endings, comments, ids and retry", () => {
    const parser = new EventStreamParser()
    const text = "﻿: hello\r\nevent: a\r\ndata: one\r\n\r\nid: 7\rretry: 250\rdata:two\r\rdata\n\n"
    assert.deepEqual(parser.feed(text), [
      { event: "a", data: "one" },
      { data: "two", id: "7", retry: 250 },
      { data: "", id: "7", retry: 250 },
    ])
    parser.finish()
  })

  it("joins multiline data and strips one leading space only", () => {
    const parser = new EventStreamParser()
    assert.deepEqual(parser.feed("data:  first\ndata: second\nevent: x\nunknown: y\n\n"), [
      { event: "x", data: " first\nsecond" },
    ])
  })

  it("does not dispatch events without data", () => {
    const parser = new EventStreamParser()
    assert.deepEqual(parser.feed("event: ping\n\n: keep-alive\n\n"), [])
    parser.finish()
  })

  it("keeps a CR at a chunk edge from doubling the line break", () => {
    const parser = new EventStreamParser()
    assert.deepEqual(parser.feed("data: a\r"), [])
    assert.deepEqual(parser.feed(""), [])
    assert.deepEqual(parser.feed("\n\r"), [{ data: "a" }])
    assert.deepEqual(parser.feed("\ndata: b\r\n\r\n"), [{ data: "b" }])
  })

  it("throws when the body stops inside an event", () => {
    const partialData = new EventStreamParser()
    partialData.feed("event: message_delta\ndata: {}\n")
    assert.throws(() => partialData.finish(), TruncatedStreamError)
    const partialLine = new EventStreamParser()
    partialLine.feed("data: {\"type\":")
    assert.throws(() => partialLine.finish(), TruncatedStreamError)
    const trailingComment = new EventStreamParser()
    trailingComment.feed("data: x\n\n: ping")
    trailingComment.finish()
  })

  it("does not keep a large chunk alive through the short strings it remembers", () => {
    setFlagsFromString("--expose-gc")
    const gc: () => void = runInNewContext("gc")
    const size = 1024 * 1024
    const large = `data: ${"x".repeat(size)}\n\n`
    const cases: Array<[name: string, tail: string, rest: string, expected: ReturnType<EventStreamParser["feed"]>]> = [
      ["id", "id: 0123456789abcdef\n", "data: y\n\n", [{ data: "y", id: "0123456789abcdef" }]],
      ["event", "event: content_block_delta\n", "data: y\n\n", [{ data: "y", event: "content_block_delta" }]],
      ["data", "data: 0123456789abcdef\n", "\n", [{ data: "0123456789abcdef" }]],
      ["partial line", "id: 0123456789abcdef", "\ndata: y\n\n", [{ data: "y", id: "0123456789abcdef" }]],
    ]
    for (const [name, tail, rest, expected] of cases) {
      gc()
      const before = process.memoryUsage().heapUsed
      const parsers = Array.from({ length: 8 }, () => {
        const parser = new EventStreamParser()
        // Joining makes one flat string per parser, as a text decoder does.
        assert.equal(parser.feed([large, tail].join("")).length, 1)
        return parser
      })
      gc()
      const retained = process.memoryUsage().heapUsed - before
      assert.ok(retained < size, `${name}: 8 parsers retain ${retained} bytes`)
      for (const parser of parsers) assert.deepEqual(parser.feed(rest), expected)
    }
  })

  it("keeps id and event semantics in large chunks, however they are split", () => {
    const filler = "x".repeat(20_000)
    const ids = ["0123456789abcdef", "é🔔".repeat(10), "\ud800".repeat(20), "\udc00\ud800", "i".repeat(1023), "i".repeat(1024)]
    for (const eol of ["\n", "\r\n", "\r"]) {
      for (const id of ids) {
        const text = [
          `\uFEFFid: ${id}`, `event: ${id}`, `data: ${filler}`, "",
          "id: bad\0id", "data: kept", "",
          "id", "data: reset", "", "",
        ].join(eol)
        const expected = [
          { data: filler, event: id, id },
          { data: "kept", id },
          { data: "reset", id: "" },
        ]
        const cuts = [0, 1, 5, 12, 5 + id.length, 5 + id.length + eol.length, 20 + id.length * 2, text.length - 12, text.length - 1]
        for (const cut of cuts) {
          const parser = new EventStreamParser()
          assert.deepEqual([...parser.feed(text.slice(0, cut)), ...parser.feed(text.slice(cut))], expected)
          parser.finish()
        }
      }
    }
  })
})

describe("readEventStream", () => {
  const events = [
    { event: "message_start", data: JSON.stringify({ type: "message_start", text: "héllo 👋 世界" }) },
    { event: "multi", data: "line one\nline two\n\nline four" },
    { data: "plain", id: "42" },
  ]
  const wire = `${encodeComment("ping")}${events.map(encodeEvent).join("").replaceAll("\n", "\r\n")}`
  const bytes = encoder.encode(wire)

  it("reads the same events however the bytes are split, including inside UTF-8 sequences", async () => {
    const expected = [events[0], events[1], { data: "plain", id: "42" }]
    for (let size = 1; size <= 9; size++) {
      assert.deepEqual(await Array.fromAsync(readEventStream(fromChunks(splitBytes(bytes, [size])))), expected, `chunk size ${size}`)
    }
    const next = random(17)
    for (let round = 0; round < 50; round++) {
      const sizes = Array.from({ length: 8 }, () => 1 + Math.floor(next() * 12))
      assert.deepEqual(await Array.fromAsync(readEventStream(fromChunks(splitBytes(bytes, sizes)))), expected, `sizes ${sizes}`)
    }
  })

  it("reads a web ReadableStream body", async () => {
    const body = new Response(bytes).body
    assert.ok(body)
    assert.equal((await Array.fromAsync(readEventStream(body))).length, 3)
    assert.equal(body.locked, false)
  })

  it("rejects invalid UTF-8 and a body cut inside a character", async () => {
    await assert.rejects(Array.fromAsync(readEventStream(fromChunks([new Uint8Array([0x64, 0x61, 0x74, 0x61, 0x3a, 0xff, 0x0a, 0x0a])]))), TypeError)
    const cut = encoder.encode("data: 👋\n\n").subarray(0, 8)
    await assert.rejects(Array.fromAsync(readEventStream(fromChunks([cut]))), TypeError)
  })

  it("stops waiting and cancels the body when the signal aborts", async () => {
    let cancelled: unknown
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: first\n\n"))
      },
      cancel(reason) {
        cancelled = reason
      },
    })
    const controller = new AbortController()
    const received: string[] = []
    const reading = (async () => {
      for await (const event of readEventStream(body, { signal: controller.signal })) {
        received.push(event.data)
        controller.abort(new Error("client went away"))
      }
    })()
    await assert.rejects(reading, { message: "client went away" })
    assert.deepEqual(received, ["first"])
    assert.equal((cancelled as Error).message, "client went away")
    assert.equal(body.locked, false)
  })

  it("aborts while an async iterable source is still pending", async () => {
    const controller = new AbortController()
    async function* hanging() {
      yield "data: first\n\n"
      await new Promise(() => {})
    }
    const reading = Array.fromAsync(readEventStream(hanging(), { signal: controller.signal }))
    setTimeout(() => controller.abort(new Error("timeout")), 5)
    await assert.rejects(reading, { message: "timeout" })
  })

  it("closes the source when the consumer stops early", async () => {
    let closed = false
    async function* source() {
      try {
        yield "data: 1\n\ndata: 2\n\n"
        yield "data: 3\n\n"
      }
      finally {
        closed = true
      }
    }
    for await (const event of readEventStream(source())) {
      assert.equal(event.data, "1")
      break
    }
    assert.equal(closed, true)
  })

  it("rejects an already aborted signal before reading", async () => {
    const controller = new AbortController()
    controller.abort(new Error("stop"))
    let reads = 0
    async function* source() {
      reads++
      yield "data: x\n\n"
    }
    await assert.rejects(Array.fromAsync(readEventStream(source(), { signal: controller.signal })), { message: "stop" })
    assert.equal(reads, 0)
  })
})

describe("decodeEvents", () => {
  it("parses a Messages stream with pings and fills a missing type from the event name", async () => {
    const wire = [
      "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\"}}\n\n",
      "event: ping\ndata: {\"type\": \"ping\"}\n\n",
      ": keep-alive\n\n",
      "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n\n",
      "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    ].join("")
    const types = (await Array.fromAsync(decodeEvents("messages", fromChunks([wire])))).map((event) => event.type)
    assert.deepEqual(types, ["message_start", "ping", "content_block_delta", "message_stop"])
  })

  it("skips a [DONE] sentinel and accepts every Responses terminal event", async () => {
    for (const type of ["response.completed", "response.failed", "response.incomplete", "error"]) {
      const wire = `event: ${type}\ndata: {"type":"${type}"}\n\ndata: [DONE]\n\n`
      assert.deepEqual(await Array.fromAsync(decodeEvents("responses", fromChunks([wire]))), [{ type }])
    }
  })

  it("throws when a stream ends before its final event", async () => {
    const wire = "event: response.created\ndata: {\"type\":\"response.created\"}\n\n"
    await assert.rejects(Array.fromAsync(decodeEvents("responses", fromChunks([wire]))), TruncatedStreamError)
    await assert.rejects(Array.fromAsync(decodeEvents("messages", fromChunks(["event: message_start\ndata: {\"type\":\"message_start\"}\n\n"]))), TruncatedStreamError)
    assert.equal((await Array.fromAsync(decodeEvents("responses", fromChunks([wire]), { requireTerminal: false }))).length, 1)
  })

  it("filters raw data before parsing and checks only accepted terminal events", async () => {
    const delta = "event: response.output_text.delta\ndata: {invalid\n\n"
    const done = 'data: {"type":"response.completed"}\n\ndata: [DONE]\n\n'
    const seen: [string, string | undefined][] = []
    const prefilter = (data: string, event?: string) => {
      seen.push([data, event])
      return event !== "response.output_text.delta"
    }
    const events = decodeEvents("responses", fromChunks([delta + done]), { prefilter })
    assert.deepEqual(await Array.fromAsync(events), [{ type: "response.completed" }])
    assert.deepEqual(seen, [["{invalid", "response.output_text.delta"], ['{"type":"response.completed"}', undefined]])
    await assert.rejects(Array.fromAsync(decodeEvents("responses", fromChunks([delta]), { prefilter })), TruncatedStreamError)
    await assert.rejects(Array.fromAsync(decodeEvents("responses", fromChunks([done]), { prefilter: () => false })), TruncatedStreamError)
  })

  it("aborts between decoded events from one chunk", async () => {
    const controller = new AbortController()
    const events = decodeEvents("messages", fromChunks(["data: {}\n\nevent: message_stop\ndata: {}\n\n"]), { signal: controller.signal })
    assert.deepEqual((await events.next()).value, {})
    controller.abort(new Error("cancelled"))
    await assert.rejects(events.next(), /cancelled/)
  })

  it("reports malformed JSON with the event name", async () => {
    const wire = "event: message_delta\ndata: {nope\n\n"
    await assert.rejects(Array.fromAsync(decodeEvents("messages", fromChunks([wire]))), { name: "SyntaxError", message: /message_delta/ })
    await assert.rejects(Array.fromAsync(decodeEvents("messages", fromChunks(["data: [1]\n\n"]))), TypeError)
  })
})

describe("encoding", () => {
  it("preserves single-line JSON, empty data and trailing empty lines", () => {
    const data = JSON.stringify({ text: "hello\r\n👋" })
    assert.equal(encodeEvent({ data, event: "ping" }), `event: ping\ndata: ${data}\n\n`)
    assert.equal(encodeEvent({ data: "" }), "data: \n\n")
    assert.equal(encodeEvent({ data: "a\rb\nc\r\n" }), "data: a\ndata: b\ndata: c\ndata: \n\n")
  })

  it("writes the complete events in each chunk without reading ahead", async () => {
    const first = 'event: ping\ndata: {"type":"ping"}\n\n'
    const last = 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    let reads = 0
    async function* source() {
      reads++
      yield first + first + last.slice(0, 3)
      reads++
      yield last.slice(3)
    }
    const reader = toEventStream(decodeEvents("messages", source())).getReader()
    assert.deepEqual((await reader.read()).value, encoder.encode(first + first))
    assert.equal(reads, 1)
    assert.deepEqual((await reader.read()).value, encoder.encode(last))
    assert.equal((await reader.read()).done, true)
  })

  it("pauses within large chunks and drops the remaining events on abort", async () => {
    const controller = new AbortController()
    const frame = `data: {"text":"${"x".repeat(1024)}"}\n\n`
    const events = decodeEvents("messages", fromChunks([frame.repeat(128)]), { signal: controller.signal })
    const reader = toEventStream(events).getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    assert.ok(first.length < frame.length * 128)
    assert.ok(first.endsWith("\n\n"))
    controller.abort(new Error("cancelled"))
    await assert.rejects(reader.read(), /cancelled/)
  })

  it("does not reopen a reader closed before its first event", async () => {
    const events = decodeEvents("messages", fromChunks(["data: invalid\n\n"]))
    await events.return(undefined)
    assert.equal(await new Response(toEventStream(events)).text(), "")
  })

  it("continues from a partially consumed reader", async () => {
    const events = decodeEvents("messages", fromChunks(["data: {}\n\nevent: message_stop\ndata: {}\n\n"]))
    await events.next()
    assert.equal(await new Response(toEventStream(events)).text(), 'event: message_stop\ndata: {"type":"message_stop"}\n\n')
  })

  it("delivers complete frames before reporting a malformed or truncated tail", async () => {
    const valid = "data: {}\n\ndata: {}\n\n"
    for (const tail of ["data: {", "data: {\n\n", ""]) {
      const reader = toEventStream(decodeEvents("messages", fromChunks([valid + tail]))).getReader()
      assert.deepEqual((await reader.read()).value, encoder.encode(valid))
      await assert.rejects(reader.read(), tail.endsWith("\n") ? SyntaxError : TruncatedStreamError)
    }
  })

  it("writes multiline data, ids and retry, and refuses line breaks in single-line fields", () => {
    assert.equal(encodeEvent({ event: "x", id: "1", retry: 30, data: "a\r\nb" }), "event: x\nid: 1\nretry: 30\ndata: a\ndata: b\n\n")
    assert.equal(encodeComment(), ":\n\n")
    assert.equal(encodeComment("a\nb"), ": a\n: b\n\n")
    assert.throws(() => encodeEvent({ event: "a\nb", data: "" }), TypeError)
  })

  it("round-trips Messages and Responses events through a byte stream in tiny chunks", async () => {
    const streams = {
      messages: [
        { type: "message_start", message: { id: "msg_1", content: [] } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "line\nbreak   ünïcode 🚀" } },
        { type: "message_stop" },
      ],
      responses: [
        { type: "response.created", sequence_number: 0, response: { id: "resp_1" } },
        { type: "response.output_text.delta", sequence_number: 1, delta: "a\r\nb" },
        { type: "response.completed", sequence_number: 2, response: { id: "resp_1" } },
      ],
    }
    for (const protocol of ["messages", "responses"] as const) {
      const events = streams[protocol]
      const body = toEventStream(fromEvents(events))
      const bytes = new Uint8Array(await new Response(body).arrayBuffer())
      const decoded = await Array.fromAsync(decodeEvents(protocol, fromChunks(splitBytes(bytes, [1, 2, 3]))))
      assert.deepEqual(decoded, events)
    }
  })

  it("names each event after its type", async () => {
    assert.deepEqual(await Array.fromAsync(encodeEvents(fromEvents([{ type: "ping" }, { delta: "x" }]))), [
      "event: ping\ndata: {\"type\":\"ping\"}\n\n",
      "data: {\"delta\":\"x\"}\n\n",
    ])
  })

  it("matches encodeEvent byte-for-byte on edge-case payloads and rejects line breaks in event types", async () => {
    const edgeEvents = [
      { type: "", text: "empty type" },
      { type: "content_block_delta", text: "line1\nline2\r\nline3\u2028\u2029 🚀" },
      { type: 42, text: "non-string type" },
      { text: "missing type" },
    ]
    const encoded = await Array.fromAsync(encodeEvents(fromEvents(edgeEvents)))
    const expected = edgeEvents.map(event => encodeEvent({
      event: typeof event.type === "string" ? event.type : undefined,
      data: JSON.stringify(event),
    }))
    assert.deepEqual(encoded, expected)

    for (const badType of ["a\nb", "a\rb", "a\r\nb"]) {
      await assert.rejects(
        Array.fromAsync(encodeEvents(fromEvents([{ type: badType }]))),
        { name: "TypeError", message: /Event event cannot contain a line break/ },
      )
    }
  })

  it("stops the event source when the response body is cancelled", async () => {
    let closed = false
    async function* events() {
      try {
        yield { type: "message_start" }
        yield { type: "message_stop" }
      }
      finally {
        closed = true
      }
    }
    const reader = toEventStream(events()).getReader()
    await reader.read()
    await reader.cancel()
    assert.equal(closed, true)
  })
})

it("discards buffered events when aborted between reads of one chunk", async () => {
  const controller = new AbortController()
  const events = readEventStream(fromChunks(["data: one\n\ndata: two\n\n"]), { signal: controller.signal })
  assert.equal((await events.next()).value?.data, "one")
  controller.abort(new Error("cancelled"))
  await assert.rejects(events.next(), /cancelled/)
})

it("observes an abort triggered during next()", async () => {
  const controller = new AbortController()
  async function* source() {
    controller.abort(new Error("cancelled"))
    yield "data: late\n\n"
  }
  await assert.rejects(readEventStream(source(), { signal: controller.signal }).next(), /cancelled/)
})

it("does not hang close() when next() aborts synchronously before awaiting a never-settling promise", async () => {
  const controller = new AbortController()
  async function* source() {
    controller.abort(new Error("sync-abort"))
    await new Promise(() => {})
    yield "data: never\n\n"
  }
  await assert.rejects(Array.fromAsync(readEventStream(source(), { signal: controller.signal })), /sync-abort/)
})
