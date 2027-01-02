import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { expect, test } from "vitest"
import type { HarnessEvent } from "../src/index.js"
import { museTurn } from "../src/muse-turn.js"
import type { Server } from "../src/opencode-server.js"
import { openCodeTurn } from "../src/opencode-turn.js"
import { piTurn } from "../src/pi-turn.js"
import type { Frame, StdioRpc } from "../src/stdio-rpc.js"
import { collect } from "./fixtures/events.js"

setFlagsFromString("--expose-gc")
const gc: () => void = runInNewContext("gc")

const MIB = 1024 * 1024
const COUNT = 1000
const step = (i: number) => `step ${i} `.padEnd(200, "abcdefg")
const steps = Array.from({ length: COUNT }, (_, i) => step(i))

/** Parses each frame from its own JSON, as the drivers do, so no two snapshots share memory. */
const parsed = (frame: object): Frame => JSON.parse(JSON.stringify(frame))

/** Runs a turn and returns its events with the heap they keep alive. */
async function retained(run: () => Promise<HarnessEvent[]>) {
  gc()
  const before = process.memoryUsage().heapUsed
  const events = await run()
  gc()
  return { events, bytes: process.memoryUsage().heapUsed - before }
}

const texts = (events: HarnessEvent[]) => events.flatMap(event => event.type === "text" || event.type === "reasoning" ? [event.text] : [])

/** Streams a reasoning part that grows by each delta, as OpenCode does: every update repeats the text so far. */
function openCodeReasoning(deltas: readonly string[]) {
  async function* stream() {
    const encoder = new TextEncoder()
    let text = ""
    for (const delta of deltas) {
      text += delta
      yield encoder.encode(`data: ${JSON.stringify({ type: "message.part.updated", properties: { part: { sessionID: "s1", messageID: "m1", id: "r1", type: "reasoning", text } } })}\n\n`)
    }
    yield encoder.encode(`data: ${JSON.stringify({ type: "session.idle", properties: { sessionID: "s1" } })}\n\n`)
  }
  const api = {
    close: async () => {}, v2: false, external: undefined, prefix: "",
    async json() { return {} },
    async subscribe() { return stream() },
  } as unknown as Server
  return collect(openCodeTurn(api, "s1", undefined, "hi", [], true).events)
}

test("OpenCode reasoning events do not keep their snapshots alive", async () => {
  const { events, bytes } = await retained(() => openCodeReasoning(steps))
  expect(texts(events)).toEqual(steps)
  expect(events.at(-1)).toMatchObject({ type: "terminal", outcome: "completed" })
  expect(bytes).toBeLessThan(5 * MIB)
})

// Each delta starts with the second half of an emoji and ends with the first half of the next one.
const split = (width: number) => `\udd14é\ud800 `.padEnd(width - 1, "abcdefg") + "\ud83d"

test.each([
  ["512 short deltas below 16 KiB", 512, "x".repeat(32), 1],
  ["512 short deltas that split emoji", 512, split(32), 1],
  ["160 deltas of 1,024 characters", 160, "x".repeat(1024), 2],
  ["160 deltas of 1,024 characters that split emoji", 160, split(1024), 2],
])("OpenCode reasoning events do not keep their snapshots alive with %s", async (_, count, delta, mib) => {
  const deltas = Array.from({ length: count }, () => delta)
  await openCodeReasoning(deltas.slice(0, 20))
  const { events, bytes } = await retained(() => openCodeReasoning(deltas))
  expect(texts(events).every((text, i) => text === deltas[i])).toBe(true)
  expect(texts(events)).toHaveLength(count)
  expect(bytes).toBeLessThan(mib * MIB)
})

test.each(["agentMessage", "reasoning"])("Muse %s events do not keep their snapshots alive", async kind => {
  const { events, bytes } = await retained(() => {
    const turn = museTurn("s1", "t1", async () => ({}), { settings: {}, environment: {} } as Parameters<typeof museTurn>[3])
    const received = collect(turn.handle.events)
    const send = (method: string, params: object) => turn.receive(parsed({ method, params: { sessionId: "s1", turnId: "t1", ...params } }))
    let text = ""
    steps.forEach((delta, i) => {
      text += delta
      send(i ? "item/updated" : "item/started", { item: { itemId: "m1", kind, status: "inProgress", revision: i + 1, text } })
    })
    send("turn/completed", { terminal: "completed" })
    return received
  })
  expect(texts(events)).toEqual(steps)
  expect(events.at(-1)).toMatchObject({ type: "terminal", outcome: "completed" })
  expect(bytes).toBeLessThan(5 * MIB)
})

test("Pi events do not keep the closing snapshot of each message alive", async () => {
  const messages = 100
  const body = "x".repeat(100_000)
  const { events, bytes } = await retained(() => {
    let receive!: (frame: Frame) => void
    const rpc: StdioRpc = {
      send() {},
      begin(turn) { receive = turn.receive },
      async request() { return { disposition: "started" } },
      async close() {},
    }
    const received = collect(piTurn(rpc, "hello", [], true).events)
    for (const delta of steps.slice(0, messages)) {
      // Every delta event shares `body`, so only the snapshots can add up.
      receive({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: body } })
      receive(parsed({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: body + delta } }))
      receive(parsed({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: body + delta }] } }))
    }
    receive({ type: "agent_settled" })
    return received
  })
  expect(texts(events)).toEqual(steps.slice(0, messages).flatMap(delta => [body, delta]))
  expect(bytes).toBeLessThan(5 * MIB)
})
