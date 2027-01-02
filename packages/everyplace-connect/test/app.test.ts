import assert from "node:assert/strict"
import { afterEach, beforeEach, mock, test } from "node:test"
import { createConnectApp, memoryStore, type Channel, type ConnectAppOptions, type ConnectStore, type NewNotice } from "../src/app.ts"
import { LISTEN_MS, RESEND_MS, ROOM_HEADER, SENT_MS, TURN_MS, type RoomNotice } from "../src/protocol.ts"

const ORIGIN = "https://app.test"
const START = Date.parse("2026-12-01T10:00:00Z")

const flush = () => new Promise((resolve) => setImmediate(resolve))
async function advance(ms: number, step = 500) {
  for (let passed = 0; passed < ms; passed += step) {
    mock.timers.tick(Math.min(step, ms - passed))
    await flush()
  }
}

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"], now: START }))
afterEach(() => mock.timers.reset())

/** Counts every store call, so a test can say the feed left the store alone. */
function counted(store: ConnectStore) {
  const calls: string[] = []
  const proxy = new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name)
      return typeof value === "function"
        ? (...args: unknown[]) => (calls.push(String(name)), value.apply(target, args))
        : value
    },
  })
  return { store: proxy, calls }
}

function fakeChannel() {
  const open = new Map<string, number>()
  const notices: [string, RoomNotice][] = []
  const closed: string[] = []
  const channel: Channel = {
    notify: (owner, notice) => void notices.push([owner, notice]),
    connections: (owner) => open.get(owner) ?? 0,
    room: (owner) => (owner === "ada" ? `room-${owner}` : null),
    close: (owner) => {
      closed.push(owner)
      open.delete(owner)
    },
  }
  return { channel, open, notices, closed }
}

function setup({ channel, answered }: { channel?: Channel; answered?: ConnectAppOptions["answered"] } = {}) {
  const { store, calls } = counted(memoryStore())
  const contexts: unknown[] = []
  const authenticate = (request: Request, context: { route: string } | void) => {
    contexts.push(context)
    const token = request.headers.get("authorization")?.replace("Bearer ", "")
    return token === "ada" || token === "bob" ? token : new Response(null, { status: 401 })
  }
  const app = createConnectApp({ store, authenticate, channel, answered })
  return { app, store, calls, contexts }
}
type App = ReturnType<typeof setup>["app"]

type Read = { token?: string; after?: number; wait?: number; id?: string; starts?: "1" | "0"; machine?: string; projects?: string[] }
async function answer(pending: Response | Promise<Response>) {
  const response = await pending
  const text = await response.text()
  return { status: response.status, text, body: text ? JSON.parse(text) : null }
}
function read(app: App, { token = "ada", after = 0, wait = 0, projects = [], ...rest }: Read = {}) {
  const query = new URLSearchParams({ after: String(after), wait: String(wait), ...rest })
  for (const project of projects) query.append("project", project)
  return answer(app.feed(new Request(`${ORIGIN}/api/agent/feed?${query}`, { headers: { authorization: `Bearer ${token}` } })))
}
async function post(app: App, path: "ack" | "bye", body: unknown, token = "ada") {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" }
  const request = new Request(`${ORIGIN}/api/agent/feed/${path}`, { method: "POST", headers, body: JSON.stringify(body) })
  return answer(await app[path](request))
}
const ack = (app: App, body: Record<string, string>, token?: string) => post(app, "ack", body, token)

const comment = (messageId: string, extra: Partial<NewNotice> = {}): NewNotice => ({
  owner: "ada",
  kind: "comment",
  dropId: "card",
  version: 3,
  messageId,
  session: "session-1",
  ...extra,
})
const decision = (extra: Partial<NewNotice> = {}): NewNotice => ({
  owner: "ada",
  kind: "decision",
  dropId: "card",
  version: 3,
  questionId: "color",
  session: "session-1",
  ...extra,
})
const start = (extra: Partial<NewNotice> = {}): NewNotice => ({
  owner: "ada",
  kind: "start",
  dropId: "card",
  version: 3,
  session: null,
  project: "x",
  ...extra,
})
const statusOf = async (store: ConnectStore, id: string) => (await store.find(null, { ids: [id] }))[0]?.status

test("the app's sign-in answer goes back as is, and nothing is recorded", async () => {
  const { app } = setup()
  assert.equal((await read(app, { token: "eve" })).status, 401)
  assert.equal((await ack(app, { id: "x", status: "working" }, "eve")).status, 401)
  assert.equal((await post(app, "bye", {}, "eve")).status, 401)
  assert.equal(await app.listening("eve"), false)
})

test("an event holds ids only, and the cursor follows it", async () => {
  const { app } = setup()
  const added = await app.add(comment("m1"))
  const { status, body } = await read(app)
  assert.equal(status, 200)
  assert.deepEqual(body, {
    events: [
      {
        seq: added!.seq,
        id: added!.id,
        kind: "comment",
        dropId: "card",
        version: 3,
        messageId: "m1",
        session: "session-1",
        createdAt: new Date(START).toISOString(),
      },
    ],
    cursor: added!.seq,
  })
})

test("a malformed read or ack is 400, and an older reader's machine name is accepted and ignored", async () => {
  const { app } = setup()
  assert.equal((await read(app, { wait: 51 })).status, 400)
  assert.equal((await read(app, { starts: "yes" as "1" })).status, 400)
  assert.equal((await ack(app, { id: "x", status: "sent" })).status, 400)
  assert.equal((await read(app, { machine: "x".repeat(200) })).status, 204)
  const headers = { authorization: "Bearer ada", "everyplace-listener": "x".repeat(81) }
  assert.equal((await app.feed(new Request(`${ORIGIN}/api/agent/feed`, { headers }))).status, 400)
})

test("a message id gives one event however often it is added", async () => {
  const { app } = setup()
  assert.ok(await app.add(comment("m1")))
  assert.equal(await app.add(comment("m1")), null)
  assert.equal((await read(app)).body.events.length, 1)
})

test("an event nobody acknowledged comes back after 60 s and not before", async () => {
  const { app } = setup()
  await app.add(comment("m1"))
  const first = (await read(app)).body
  assert.equal((await read(app, { after: first.cursor })).status, 204)
  assert.equal((await read(app)).status, 204)
  await advance(RESEND_MS - 1000)
  assert.equal((await read(app, { after: first.cursor })).status, 204)
  await advance(1000)
  assert.deepEqual((await read(app, { after: first.cursor })).body, first)
})

test("an ack takes the event off the feed, can repeat, and never reaches another owner's event", async () => {
  const { app, store } = setup()
  const { id } = (await app.add(comment("m1")))!
  await read(app)
  const body = { id, status: "delivered", via: "cli", session: "session-2" }
  assert.equal((await ack(app, body, "bob")).status, 404)
  assert.deepEqual((await ack(app, body)).body, { recorded: true, status: "delivered" })
  assert.equal((await ack(app, body)).status, 200)
  const [row] = await store.find(null, { ids: [id] })
  assert.deepEqual([row!.status, row!.via, row!.session], ["delivered", "cli", "session-2"])
  await advance(RESEND_MS + 1000)
  assert.equal((await read(app)).status, 204)
})

test("at most 20 events come at once, oldest first", async () => {
  const { app } = setup()
  for (let version = 1; version <= 21; version++) await app.add(decision({ version }))
  const first = (await read(app)).body
  assert.deepEqual(
    first.events.map((event: { version: number }) => event.version),
    Array.from({ length: 20 }, (_, index) => index + 1),
  )
  const rest = (await read(app, { after: first.cursor })).body
  assert.deepEqual(rest.events.map((event: { version: number }) => event.version), [21])
})

test("a waiting read answers with an event that arrives meanwhile", async () => {
  const { app } = setup()
  const waiting = read(app, { wait: 10 })
  await advance(3000)
  await app.add(comment("m1"))
  await flush()
  assert.equal((await waiting).body.events.length, 1)
})

test("a waiting read without a channel checks the store again, for an event another worker added", async () => {
  const { app, store } = setup()
  const waiting = read(app, { wait: 10 })
  await flush()
  await store.insert({ ...comment("m1"), id: "other-worker", status: "sent", createdAt: Date.now(), declined: [] })
  await advance(2500)
  assert.equal((await waiting).body.events.length, 1)
})

test("wait=0 answers at once", async () => {
  const { app } = setup()
  assert.equal((await read(app, { wait: 0 })).status, 204)
})

test("a waiting read with nothing to say answers 204 after the wait", async () => {
  const { app } = setup()
  let done = false
  const waiting = read(app, { wait: 5 }).then((result) => ((done = true), result))
  await advance(4500)
  assert.equal(done, false)
  await advance(1000)
  assert.equal((await waiting).status, 204)
})

test("add makes an id when the app gives none, keeps the one it gives, and adds an id once", async () => {
  const { app, store } = setup()
  const made = await app.add(comment("m1"))
  assert.match(made!.id, /^[0-9a-f]{24}$/)
  const given = await app.add(start({ id: "card:request-1" }))
  assert.equal(given!.id, "card:request-1")
  assert.equal(await app.add(start({ id: "card:request-1", dropId: "other" })), null)
  assert.deepEqual((await store.find("ada", {})).map((notice) => notice.id), [made!.id, "card:request-1"])
})

test("authenticate gets the context each handler was given", async () => {
  const { app, contexts } = setup()
  const headers = { authorization: "Bearer ada", "content-type": "application/json" }
  await app.feed(new Request(`${ORIGIN}/api/agent/feed`, { headers }), { route: "feed" })
  await app.ack(new Request(`${ORIGIN}/api/agent/feed/ack`, { method: "POST", headers, body: "{}" }), { route: "ack" })
  await app.bye(new Request(`${ORIGIN}/api/agent/feed/bye`, { method: "POST", headers, body: "{}" }), { route: "bye" })
  await read(app)
  assert.deepEqual(contexts, [{ route: "feed" }, { route: "ack" }, { route: "bye" }, undefined])
})

test("a feed answer names the owner's room when the channel has one, and no room without a channel", async () => {
  const { channel } = fakeChannel()
  const withRoom = setup({ channel }).app
  const feed = (app: App, token: string) => app.feed(new Request(`${ORIGIN}/api/agent/feed`, { headers: { authorization: `Bearer ${token}` } }))
  assert.equal((await feed(withRoom, "ada")).headers.get(ROOM_HEADER), "room-ada")
  await withRoom.add(comment("m1"))
  const page = await feed(withRoom, "ada")
  assert.equal(page.status, 200)
  assert.equal(page.headers.get(ROOM_HEADER), "room-ada")
  assert.equal((await feed(withRoom, "bob")).headers.get(ROOM_HEADER), null)
  assert.equal((await feed(withRoom, "eve")).headers.get(ROOM_HEADER), null)
  assert.equal((await feed(setup().app, "ada")).headers.get(ROOM_HEADER), null)
})

test("with a channel, an added event tells the owner's room its id and nothing else", async () => {
  const { channel, notices } = fakeChannel()
  const { app } = setup({ channel })
  const added = await app.add(comment("m1"))
  assert.equal(await app.add(comment("m1")), null)
  assert.deepEqual(notices, [["ada", { type: "feed", id: added!.id }]])
})

test("an idle owner with an open socket leaves the store alone while a read waits", async () => {
  const { channel, open } = fakeChannel()
  const { app, calls } = setup({ channel })
  open.set("ada", 1)
  const waiting = read(app, { wait: 50, id: "one" })
  await flush()
  const before = calls.length
  await advance(60_000)
  assert.equal((await waiting).status, 204)
  assert.deepEqual(calls.slice(before), [])
  assert.equal(await app.listening("ada"), true)
  assert.deepEqual(calls.slice(before), [])
})

test("an ended turn sticks after delivered, queued or working, and on a sent event changes nothing", async () => {
  const { app, store } = setup()
  const { id } = (await app.add(comment("m1")))!
  await read(app)
  assert.deepEqual((await ack(app, { id, status: "ended" })).body, { recorded: true, status: "sent" })
  for (const from of ["delivered", "queued", "working"] as const) {
    await store.update(null, { ids: [id] }, { status: from })
    assert.deepEqual((await ack(app, { id, status: "ended" })).body, { recorded: true, status: "ended" })
  }
})

test("a reply or a cancel wins over a later ack", async () => {
  const { app, store } = setup()
  const { id } = (await app.add(comment("m1")))!
  await read(app)
  await ack(app, { id, status: "working" })
  assert.equal(await app.replied("m1"), true)
  for (const status of ["ended", "delivered", "failed"])
    assert.deepEqual((await ack(app, { id, status, session: "s" })).body, { recorded: true, status: "replied" })
  await store.update(null, { ids: [id] }, { status: "cancelled" })
  assert.deepEqual((await ack(app, { id, status: "ended" })).body, { recorded: true, status: "cancelled" })
})

test("a queued message can be cancelled, and a later delivery doesn't bring it back", async () => {
  const { app } = setup()
  const { id } = (await app.add(comment("m1")))!
  await read(app)
  await ack(app, { id, status: "queued", via: "claude", session: "claude:abc" })
  assert.equal(await app.cancel("m1"), true)
  const claim = await ack(app, { id, status: "delivered", via: "claude", session: "claude:abc" })
  assert.deepEqual(claim.body, { recorded: true, status: "cancelled" })
})

test("a message queued via T3, or queued without a runner, can't be cancelled", async () => {
  const { app } = setup()
  for (const [messageId, via] of [["m1", "t3"], ["m2", undefined]] as const) {
    const { id } = (await app.add(comment(messageId)))!
    await read(app)
    await ack(app, { id, status: "queued", session: "s", ...(via ? { via } : {}) })
    assert.equal(await app.cancel(messageId), false)
    assert.deepEqual((await ack(app, { id, status: "delivered", session: "s" })).body, { recorded: true, status: "delivered" })
  }
})

test("a sent message can be cancelled and never reaches a machine; a delivered one can't", async () => {
  const { app } = setup()
  await app.add(comment("m1"))
  assert.equal(await app.cancel("m1"), true)
  assert.equal((await read(app)).status, 204)
  const { id } = (await app.add(comment("m2")))!
  await read(app)
  await ack(app, { id, status: "delivered", session: "s" })
  assert.equal(await app.cancel("m2"), false)
})

test("a start waits for its session, and only one start per drop is pending", async () => {
  const { app } = setup()
  const { id } = (await app.add(start()))!
  assert.equal(await app.add(start()), null)
  await read(app)
  assert.equal((await ack(app, { id, status: "delivered" })).status, 400)
  assert.deepEqual((await ack(app, { id, status: "queued" })).body, { recorded: true, status: "queued" })
  assert.equal(await app.add(start()), null)
  assert.deepEqual((await ack(app, { id, status: "delivered", session: "A" })).body, { recorded: true, status: "delivered" })
  assert.deepEqual((await ack(app, { id, status: "failed" })).body, { recorded: true, status: "delivered" })
  assert.ok(await app.add(start()))
})

test("a start whose session answered before it ended reads as replied", async () => {
  let answered = false
  const { app } = setup({ answered: () => answered })
  const first = (await app.add(start()))!
  await read(app)
  await ack(app, { id: first.id, status: "delivered", session: "A" })
  assert.deepEqual((await ack(app, { id: first.id, status: "ended" })).body, { recorded: true, status: "ended" })
  answered = true
  const second = (await app.add(start()))!
  await read(app, { after: first.seq })
  await ack(app, { id: second.id, status: "delivered", session: "B" })
  assert.deepEqual((await ack(app, { id: second.id, status: "ended" })).body, { recorded: true, status: "replied" })
})

test("changes to one answer before a machine takes it wake the session once", async () => {
  const { app } = setup()
  assert.ok(await app.add(decision()))
  await advance(60_000)
  assert.equal(await app.add(decision()), null)
  assert.ok(await app.add(decision({ session: "session-2" })))
  assert.equal((await read(app)).body.events.length, 2)
})

test("a different answer after a machine took the first wakes the session again", async () => {
  const { app } = setup()
  await app.add(decision())
  const first = (await read(app)).body
  await advance(1000)
  assert.ok(await app.add(decision()))
  assert.equal((await read(app, { after: first.cursor })).body.events.length, 1)
})

test("the same answer sent again after it woke the session wakes nobody", async () => {
  const { app } = setup()
  const saved = Date.now()
  await app.add(decision())
  const first = (await read(app)).body
  await ack(app, { id: first.events[0].id, status: "delivered", session: "session-1" })
  await advance(5000)
  assert.equal(await app.add(decision(), { unchangedSince: saved }), null)
  assert.equal((await read(app, { after: first.cursor })).status, 204)
})

test("a retry of an answer whose wake was never recorded wakes the session", async () => {
  const { app } = setup()
  assert.ok(await app.add(decision(), { unchangedSince: Date.now() - 1000 }))
})

test("a machine without the session says elsewhere, another takes the event, and the last one makes it gone", async () => {
  const { app, store } = setup()
  await read(app, { id: "one" })
  await read(app, { id: "two" })
  const { id } = (await app.add(comment("m1")))!
  const taken = await read(app, { id: "one" })
  assert.equal(taken.body.events[0].id, id)
  assert.equal((await read(app, { id: "two" })).status, 204)
  const waiting = read(app, { id: "two", wait: 10 })
  await flush()
  assert.deepEqual((await ack(app, { id, status: "elsewhere", listener: "one" })).body, { recorded: true, status: "sent" })
  assert.equal((await waiting).body.events[0].id, id)
  assert.equal((await read(app, { id: "one" })).status, 204)
  assert.deepEqual((await ack(app, { id, status: "elsewhere", listener: "two" })).body, { recorded: true, status: "gone" })
  assert.equal(await statusOf(store, id), "gone")
})

test("an event given back skips the machine that gave it, and reaches another past its cursor", async () => {
  const { app } = setup()
  await read(app, { id: "two" })
  const { id } = (await app.add(comment("m1")))!
  await read(app, { id: "one" })
  await app.add(comment("m2"))
  const { cursor } = (await read(app, { id: "two" })).body
  await ack(app, { id, status: "elsewhere", listener: "one" })
  assert.equal((await read(app, { id: "one", after: cursor })).status, 204)
  assert.equal((await read(app, { id: "two", after: cursor })).body.events[0].id, id)
})

test("the only machine saying elsewhere makes the event gone at once", async () => {
  const { app } = setup()
  const { id } = (await app.add(comment("m1")))!
  await read(app, { id: "one" })
  assert.deepEqual((await ack(app, { id, status: "elsewhere", listener: "one" })).body, { recorded: true, status: "gone" })
})

test("an event given back tells the owner's room, and a start no open socket may take is gone at once", async () => {
  const { channel, open, notices } = fakeChannel()
  const { app } = setup({ channel })
  open.set("ada", 3)
  const { id } = (await app.add(comment("m1")))!
  await read(app, { id: "one" })
  assert.deepEqual((await ack(app, { id, status: "elsewhere", listener: "one" })).body, { recorded: true, status: "sent" })
  assert.deepEqual(notices, [["ada", { type: "feed", id }], ["ada", { type: "feed", id }]])
  await read(app, { id: "laptop", starts: "0" })
  const begun = (await app.add(start()))!
  await read(app, { id: "one" })
  await ack(app, { id: begun.id, status: "elsewhere", listener: "one" })
  assert.equal((await read(app, { id: "two" })).body.events[0].id, begun.id)
  assert.deepEqual((await ack(app, { id: begun.id, status: "elsewhere", listener: "two" })).body, { recorded: true, status: "gone" })
})

test("elsewhere from a machine that doesn't hold the event changes nothing", async () => {
  const { app } = setup()
  await read(app, { id: "two" })
  const { id } = (await app.add(comment("m1")))!
  await read(app, { id: "one" })
  assert.deepEqual((await ack(app, { id, status: "elsewhere", listener: "two" })).body, { recorded: true, status: "sent" })
})

test("a start goes only to a machine that may start sessions, and an older reader may", async () => {
  const { app } = setup()
  await read(app, { id: "laptop", starts: "0" })
  await app.add(start())
  await app.add(comment("m1"))
  const first = await read(app, { id: "laptop", starts: "0" })
  assert.deepEqual(first.body.events.map((event: { kind: string }) => event.kind), ["comment"])
  assert.equal((await read(app, { id: "laptop", starts: "0" })).status, 204)
  assert.equal((await read(app, { id: "desktop", starts: "1" })).body.events[0].kind, "start")
  await app.add(start({ dropId: "other" }))
  assert.equal((await read(app, { machine: "old" })).body.events[0].kind, "start")
})

test("the projects of the owner's machines that may start sessions come back as one list without duplicates, until they stop listening", async () => {
  const { app } = setup()
  assert.deepEqual(await app.projects("ada"), [])
  await read(app, { id: "laptop", starts: "1", projects: ["site", "docs"] })
  await read(app, { id: "desktop", starts: "1", projects: ["docs", "api"] })
  await read(app, { id: "tablet", starts: "0", projects: ["secret"] })
  await read(app, { id: "old", machine: "old" })
  assert.deepEqual(await app.projects("ada"), ["site", "docs", "api"])
  assert.deepEqual(await app.projects("bob"), [])
  await read(app, { id: "laptop", starts: "1", projects: ["site"] })
  assert.deepEqual(await app.projects("ada"), ["site", "docs", "api"])
  await post(app, "bye", { id: "desktop" })
  assert.deepEqual(await app.projects("ada"), ["site"])
  await advance(LISTEN_MS + 1000, 10_000)
  assert.deepEqual(await app.projects("ada"), [])
})

test("a read naming more than 30 projects, or an empty one, is refused", async () => {
  const { app } = setup()
  const many = Array.from({ length: 31 }, (_, index) => `p${index}`)
  assert.equal((await read(app, { starts: "1", projects: many })).status, 400)
  assert.equal((await read(app, { starts: "1", projects: ["site", " "] })).status, 400)
  assert.equal((await read(app, { starts: "1", projects: many.slice(0, 30) })).status, 204)
})

test("a project name that holds a path, a control character or more than 100 characters is refused", async () => {
  const { app } = setup()
  for (const name of ["/site", "code\\site", "si\nte", "si\u0000te", "si\u007fte", "x".repeat(101)])
    assert.equal((await read(app, { starts: "1", projects: [name] })).status, 400, JSON.stringify(name))
  assert.equal((await read(app, { starts: "1", projects: ["my site", "café.v2", "x".repeat(100)] })).status, 204)
  assert.deepEqual(await app.projects("ada"), ["my site", "café.v2", "x".repeat(100)])
})

test("legacy machines still receive events when some project names are no longer offered", async () => {
  const { app } = setup()
  await app.add(comment("m1"))
  const result = await read(app, { starts: "1", projects: ["site", "site:dev", "~", ".", "..", "docs"] })
  assert.equal(result.status, 200)
  assert.deepEqual(await app.projects("ada"), ["site", "docs"])
})

test("a project may be named owner/repo, but not with a path's absolute, home, relative, parent, drive or nested form", async () => {
  const { app } = setup()
  const paths = ["/abs/path", "~/proj", "./proj", "../proj", "a/../b", "a/b/c", "C:\\proj", "a\\b", "a//b", "a/", "/a", "a/.", "a/ ", "a/b\u0000"]
  for (const name of paths) assert.equal((await read(app, { starts: "1", projects: [name] })).status, 400, JSON.stringify(name))
  assert.equal((await read(app, { starts: "1", projects: ["acme/app", "team/site.v2", "a/b"] })).status, 204)
  assert.deepEqual(await app.projects("ada"), ["acme/app", "team/site.v2", "a/b"])
})

test("an owner listens while a socket is open, or for 90 s after a read, and not after a goodbye", async () => {
  const { channel, open } = fakeChannel()
  const { app } = setup({ channel })
  assert.equal(await app.listening("ada"), false)
  open.set("ada", 1)
  assert.equal(await app.listening("ada"), true)
  open.delete("ada")
  await read(app, { id: "one" })
  assert.equal(await app.listening("ada"), true)
  assert.equal(await app.listening("bob"), false)
  await advance(LISTEN_MS + 1000, 10_000)
  assert.equal(await app.listening("ada"), false)
  await read(app, { id: "one", machine: "laptop" })
  assert.equal((await post(app, "bye", { id: "one", machine: "laptop" })).status, 204)
  assert.equal(await app.listening("ada"), false)
})

test("a goodbye from one machine leaves the other listening", async () => {
  const { app } = setup()
  await read(app, { id: "one" })
  await read(app, { id: "two" })
  await post(app, "bye", { id: "one" })
  assert.equal(await app.listening("ada"), true)
})

test("close shuts the owner's socket at once and the owner stops listening", async () => {
  const { channel, open, closed } = fakeChannel()
  const { app } = setup({ channel })
  open.set("ada", 1)
  await read(app, { id: "one" })
  await app.close("ada")
  assert.deepEqual(closed, ["ada"])
  assert.equal(await app.listening("ada"), false)
})

test("a machine that reads again while close shuts its socket keeps its new listener", async () => {
  const { channel, closed } = fakeChannel()
  const { app } = setup({
    channel: {
      ...channel,
      async close(owner) {
        await channel.close(owner)
        await read(app, { id: "one", starts: "1", projects: ["site"] })
      },
    },
  })
  await read(app, { id: "one", starts: "1", projects: ["old"] })
  await app.close("ada")
  assert.deepEqual(closed, ["ada"])
  assert.deepEqual(await app.projects("ada"), ["site"])
})

test("sweep fails an event nobody took in time", async () => {
  const { app, store } = setup()
  const { id } = (await app.add(comment("m1")))!
  await advance(SENT_MS - 1000, 60_000)
  await app.sweep(Date.now())
  assert.equal(await statusOf(store, id), "sent")
  await advance(1000)
  await app.sweep(Date.now())
  assert.equal(await statusOf(store, id), "failed")
})

test("sweep fails an event a machine took and never acknowledged, so it stops coming back", async () => {
  const { app, store } = setup()
  const { id } = (await app.add(comment("m1")))!
  for (let minute = 0; minute < 10; minute++) {
    await read(app, { id: "one" })
    await advance(RESEND_MS, 10_000)
  }
  await app.sweep(Date.now())
  assert.equal(await statusOf(store, id), "failed")
  assert.equal((await read(app, { id: "one" })).status, 204)
})

test("sweep ends a woken turn that never reported its end, and leaves replies alone", async () => {
  const { app, store } = setup()
  const ids: string[] = []
  for (const [index, status] of (["delivered", "queued", "working"] as const).entries()) {
    const { id } = (await app.add(comment(`m${index}`)))!
    ids.push(id)
    await read(app, { after: index })
    await ack(app, { id, status, session: "s" })
  }
  const { id: done } = (await app.add(comment("done")))!
  await read(app)
  await ack(app, { id: done, status: "working" })
  await app.replied("done")
  await advance(TURN_MS - 60_000, 600_000)
  await app.sweep(Date.now())
  assert.deepEqual(await Promise.all(ids.map((id) => statusOf(store, id))), ["delivered", "queued", "working"])
  await advance(60_000)
  await app.sweep(Date.now())
  assert.deepEqual(await Promise.all([...ids, done].map((id) => statusOf(store, id))), ["ended", "ended", "ended", "replied"])
})

test("sweep ends a start whose session answered as replied", async () => {
  const { app, store } = setup({ answered: () => true })
  const { id } = (await app.add(start()))!
  await read(app)
  await ack(app, { id, status: "delivered", session: "A" })
  await advance(TURN_MS, 600_000)
  await app.sweep(Date.now())
  assert.equal(await statusOf(store, id), "replied")
})

test("sweep closes a pending start that blocks new ones", async () => {
  const { app } = setup()
  const { id } = (await app.add(start()))!
  await read(app)
  await ack(app, { id, status: "working" })
  assert.equal(await app.add(start()), null)
  await advance(TURN_MS, 600_000)
  await app.sweep(Date.now())
  assert.ok(await app.add(start()))
})

test("elsewhere does not mark an event gone after another machine already took it", async () => {
  const { channel } = fakeChannel()
  let takenByTwo: Awaited<ReturnType<typeof read>> | undefined
  let raced = false
  const { app, store } = setup({
    channel: {
      ...channel,
      async connections(owner) {
        if (!raced) {
          raced = true
          takenByTwo = await read(app, { id: "two" })
        }
        return channel.connections(owner)
      },
    },
  })
  const { id } = (await app.add(comment("m1")))!
  await read(app, { id: "one" })
  const declined = await ack(app, { id, status: "elsewhere", listener: "one" })
  assert.equal(takenByTwo?.body.events[0].id, id)
  assert.deepEqual(declined.body, { recorded: true, status: "sent" })
  assert.equal(await statusOf(store, id), "sent")
  assert.deepEqual((await ack(app, { id, status: "delivered", session: "s1" })).body, { recorded: true, status: "delivered" })
  assert.equal(await statusOf(store, id), "delivered")
})

test("a feed request aborted while checking room connections ends at once without waiting", async () => {
  const { channel } = fakeChannel()
  const controller = new AbortController()
  const { app } = setup({
    channel: {
      ...channel,
      connections() {
        controller.abort()
        return new Promise<number>(() => {})
      },
    },
  })
  let settled = false
  const pending = answer(
    app.feed(new Request(`${ORIGIN}/api/agent/feed?after=0&wait=10`, {
      headers: { authorization: "Bearer ada" },
      signal: controller.signal,
    })),
  ).then((res) => {
    settled = true
    return res
  })
  await flush()
  assert.equal(settled, true)
  assert.equal((await pending).status, 204)
})

/** How many of ada's reads the app would wake during `run`. They are private, so this watches the lookup. */
async function readersWoken(run: () => Promise<unknown>) {
  const { get } = Map.prototype
  let woken = 0
  const spy = mock.method(Map.prototype, "get", function (this: Map<unknown, unknown>, key: unknown) {
    const value: unknown = get.call(this, key)
    if (key === "ada" && value instanceof Set) for (const one of value) if (typeof one === "function") woken++
    return value
  })
  try {
    await run()
  } finally {
    spy.mock.restore()
  }
  return woken
}

test("a stalled socket count cannot delay a wake or the feed deadline", async () => {
  const { channel } = fakeChannel()
  const { app } = setup({
    channel: { ...channel, connections: () => new Promise<number>(() => {}) },
  })
  const waiting = read(app, { wait: 5 })
  await flush()
  await app.add(comment("m1"))
  assert.equal((await waiting).status, 200)

  const silent = read(app, { wait: 1, after: 1 })
  await flush()
  await advance(1000)
  assert.equal((await silent).status, 204)
  assert.equal(await readersWoken(() => app.add(comment("m2"))), 0)
})

for (const sockets of [0, 1]) {
  test(`an event added while a read counts ${sockets} open sockets wakes it at once and leaves no listener`, async () => {
    const { channel } = fakeChannel()
    let checks = 0
    const { app } = setup({
      channel: {
        ...channel,
        async connections() {
          if (++checks === 1) await app.add(comment("m1"))
          return sockets
        },
      },
    })
    let settled: Awaited<ReturnType<typeof read>> | undefined
    const pending = read(app, { wait: 1 }).then((result) => (settled = result))
    // The clock never moves here, so only the event itself can end the read.
    await flush()
    const early = settled
    await advance(1000)
    await pending
    assert.equal(early?.status, 200)
    assert.deepEqual(early.body.events.map((event: { messageId: string }) => event.messageId), ["m1"])
    assert.equal(checks, 1)
    assert.equal(await readersWoken(() => app.add(comment("m2"))), 0)
  })
}

test("an event added while a read claims from the store wakes it at once", async () => {
  const store = memoryStore()
  let finds = 0
  const late: ConnectStore = {
    ...store,
    async find(...args) {
      const found = await store.find(...args)
      if (++finds === 1) await app.add(comment("m1"))
      return found
    },
  }
  const { channel } = fakeChannel()
  const app = createConnectApp({
    store: late,
    authenticate: () => "ada",
    channel: { ...channel, connections() { throw new Error("unexpected connection check") } },
  })
  let status = 0
  const pending = read(app, { wait: 1 }).then((result) => (status = result.status))
  await flush()
  const early = status
  await advance(1000)
  await pending
  assert.equal(early, 200)
})

test("aborting while a claim is pending makes the notice immediately available again", async () => {
  const controller = new AbortController()
  const store = memoryStore()
  const late: ConnectStore = {
    ...store,
    async update(owner, match, patch) {
      const updated = await store.update(owner, match, patch)
      if (patch.takenBy) controller.abort()
      return updated
    },
  }
  const app = createConnectApp({ store: late, authenticate: () => "ada" })
  await app.add(comment("m1"))
  const request = new Request(`${ORIGIN}/api/agent/feed?after=0&wait=10`, { signal: controller.signal })
  assert.equal((await app.feed(request)).status, 204)
  assert.equal((await read(app, { after: 1 })).body.events.length, 1)
})

test("aborted claims notify the room and only undelivered decisions suppress a changed answer", async () => {
  const { channel, notices } = fakeChannel()
  const controller = new AbortController()
  const store = memoryStore()
  const app = createConnectApp({
    authenticate: () => "ada",
    channel,
    store: {
      ...store,
      async update(owner, match, patch) {
        const updated = await store.update(owner, match, patch)
        if (patch.takenBy === "replacement") controller.abort()
        return updated
      },
    },
  })
  await app.add(decision())
  assert.equal((await read(app)).status, 200)
  await advance(RESEND_MS, 10_000)
  const fresh = decision({ version: 4 })
  const added = await app.add(fresh)
  assert.ok(added)
  notices.length = 0
  const request = new Request(`${ORIGIN}/api/agent/feed?id=replacement&after=0`, { signal: controller.signal })
  assert.equal((await app.feed(request)).status, 204)
  assert.ok(notices.some(([owner, notice]) => owner === "ada" && notice.type === "feed" && notice.id === added.id))
  assert.equal(await app.add(fresh), null)
  assert.ok(await app.add(decision()))
  assert.equal((await read(app, { after: 3 })).body.events.length, 2)
})

test("a changed answer during an aborted first claim replaces the original decision", async () => {
  const controller = new AbortController()
  const store = memoryStore()
  const app = createConnectApp({
    authenticate: () => "ada",
    store: {
      ...store,
      async update(owner, match, patch) {
        const updated = await store.update(owner, match, patch)
        if (patch.takenBy === "first") {
          assert.ok(await app.add(decision({ id: "changed" })))
          controller.abort()
        }
        return updated
      },
    },
  })
  await app.add(decision({ id: "original" }))
  const request = new Request(`${ORIGIN}/api/agent/feed?id=first&after=0`, { signal: controller.signal })
  assert.equal((await app.feed(request)).status, 204)
  assert.equal(await app.add(decision()), null)
  const { body } = await read(app)
  assert.deepEqual(body.events.map((event: { id: string }) => event.id), ["changed"])
})

for (const declines of [false, true]) test(declines
  ? "a delayed claim skips a notice the same listener just declined"
  : "an aborted read cannot release a later claim by the same listener in the same millisecond", async () => {
  const controller = new AbortController()
  const store = memoryStore()
  const resume = Promise.withResolvers<void>()
  let claims = 0
  const app = createConnectApp({
    authenticate: () => "ada",
    store: {
      ...store,
      async update(owner, match, patch) {
        if (patch.takenBy !== "one") return store.update(owner, match, patch)
        if (++claims === 1) {
          await resume.promise
          return store.update(owner, match, patch)
        }
        const updated = await store.update(owner, match, patch)
        if (declines) await ack(app, { id: updated[0]!.id, status: "elsewhere", listener: "one" })
        else {
          // Simulate another rollback releasing the claim before the delayed update.
          await store.update(owner, { ids: match.ids! }, { takenAt: null, takenBy: null, claimId: null })
        }
        resume.resolve()
        assert.equal((await delayed).status, declines ? 204 : 200)
        controller.abort()
        return updated
      },
    },
  })
  await read(app, { id: "two" })
  await app.add(decision())
  const delayed = read(app, { id: "one" })
  await flush()
  const request = new Request(`${ORIGIN}/api/agent/feed?id=one&after=0`, { signal: controller.signal })
  assert.equal((await app.feed(request)).status, 204)
  assert.equal((await read(app, { id: "two" })).status, declines ? 200 : 204)
})

for (const changed of [false, true]) test(`the previous holder declines after a retry aborts (changed answer: ${changed})`, async () => {
  const controller = new AbortController()
  const store = memoryStore()
  const app = createConnectApp({
    authenticate: () => "ada",
    store: {
      ...store,
      async update(owner, match, patch) {
        const updated = await store.update(owner, match, patch)
        if (patch.takenBy === "replacement") {
          if (changed) assert.ok(await app.add(decision({ id: "changed" })))
          controller.abort()
        }
        return updated
      },
    },
  })
  const notice = await app.add(decision())
  assert.ok(notice)
  assert.equal((await read(app, { id: "one" })).status, 200)
  await advance(RESEND_MS, 10_000)
  const request = new Request(`${ORIGIN}/api/agent/feed?id=replacement&after=0`, { signal: controller.signal })
  assert.equal((await app.feed(request)).status, 204)
  const result = await ack(app, { id: notice.id, status: "elsewhere", listener: "one" })
  if (!changed) assert.equal((await read(app, { id: "one" })).status, 204)
  const { body } = await read(app, { id: "two" })
  assert.deepEqual(body.events.map((event: { id: string }) => event.id), [changed ? "changed" : notice.id])
  assert.equal(result.body.status, changed ? "cancelled" : "sent")
})

for (const extraRetry of [false, true]) test(`a predecessor's decline survives another decline (extra retry: ${extraRetry})`, async () => {
  const { app, store } = setup()
  const notice = await app.add(decision())
  assert.ok(notice)
  assert.equal((await read(app, { id: "one" })).status, 200)
  await advance(RESEND_MS, 10_000)
  assert.equal((await read(app, { id: "two" })).status, 200)
  const decline = (listener: string) => ack(app, { id: notice.id, status: "elsewhere", listener })
  await decline("one")
  await decline("one")
  if (extraRetry) {
    await advance(RESEND_MS, 10_000)
    assert.equal((await read(app, { id: "one" })).status, 204)
    assert.equal((await read(app, { id: "two" })).status, 200)
  }
  assert.equal((await decline("two")).body.status, "gone")
  assert.deepEqual((await store.find("ada", {}))[0]!.declined, ["one", "two"])
})

for (const timing of ["during", "after"]) test(`a predecessor declines ${timing} rollback of a third claim`, async () => {
  const controller = new AbortController()
  const store = memoryStore()
  const app = createConnectApp({
    authenticate: () => "ada",
    store: {
      ...store,
      async update(owner, match, patch) {
        const result = await store.update(owner, match, patch)
        if (patch.takenBy === "three") {
          if (timing === "during") await ack(app, { id: match.ids![0]!, status: "elsewhere", listener: "one" })
          controller.abort()
        }
        return result
      },
    },
  })
  const notice = await app.add(decision())
  assert.ok(notice)
  for (const id of ["one", "two"]) {
    assert.equal((await read(app, { id })).status, 200)
    await advance(RESEND_MS, 10_000)
  }
  const request = new Request(`${ORIGIN}/api/agent/feed?id=three&after=0`, { signal: controller.signal })
  assert.equal((await app.feed(request)).status, 204)
  await post(app, "bye", { id: "three" })
  const decline = (listener: string) => ack(app, { id: notice.id, status: "elsewhere", listener })
  if (timing === "after") await decline("one")
  assert.equal((await decline("two")).body.status, "gone")
  assert.deepEqual((await store.find("ada", {}))[0]!.declined, ["one", "two"])
})

for (const timing of ["before", "after", "initial lookup"]) test(`an aborted last listener finishes a declined notice (timing: ${timing})`, async () => {
  const controller = new AbortController()
  const store = memoryStore()
  let abortOnFind = false
  const app = createConnectApp({
    authenticate: () => "ada",
    store: {
      ...store,
      async find(...args) {
        const found = await store.find(...args)
        if (abortOnFind) {
          abortOnFind = false
          await post(app, "bye", { id: "two" })
          controller.abort()
        }
        return found
      },
      async update(owner, match, patch) {
        if (timing === "after" && patch.takenBy === "two") await decline(match.ids![0]!)
        const updated = await store.update(owner, match, patch)
        if (patch.takenBy === "two" && updated.length) {
          await post(app, "bye", { id: "two" })
          controller.abort()
        }
        return updated
      },
    },
  })
  async function decline(id: string) {
    assert.equal((await read(app, { id: "one" })).status, 200)
    assert.equal((await ack(app, { id, status: "elsewhere", listener: "one" })).body.status, "sent")
  }
  assert.equal((await read(app, { id: "two" })).status, 204)
  const notice = await app.add(decision())
  assert.ok(notice)
  if (timing !== "after") await decline(notice.id)
  abortOnFind = timing === "initial lookup"
  const request = new Request(`${ORIGIN}/api/agent/feed?id=two&after=0`, { signal: controller.signal })
  assert.equal((await app.feed(request)).status, 204)
  const [released] = await store.find("ada", {})
  assert.equal(released!.status, "gone")
  assert.equal(released!.takenAt, null)
})

for (const timing of ["before", "before with goodbye", "before retry lookup with goodbye", "after", "after with goodbye", "stalled"]) test(`an aborted retry preserves a decline (timing: ${timing})`, async () => {
  const controller = new AbortController()
  const store = memoryStore()
  const { channel, notices } = fakeChannel()
  let abortOnFind = false
  const app = createConnectApp({
    channel: timing === "stalled" ? { ...channel, connections: () => new Promise<number>(() => {}) } : undefined,
    authenticate: () => "ada",
    store: {
      ...store,
      async find(...args) {
        const found = await store.find(...args)
        if (abortOnFind) {
          abortOnFind = false
          await post(app, "bye", { id: "replacement" })
          controller.abort()
        }
        return found
      },
      async update(owner, match, patch) {
        if (patch.takenBy === "replacement") {
          const claimed = !timing.startsWith("before") ? await store.update(owner, match, patch) : undefined
          const result = await ack(app, { id: match.ids![0]!, status: "elsewhere", listener: "one" })
          assert.deepEqual(result.body, { recorded: true, status: "sent" })
          if (timing === "before retry lookup with goodbye") {
            const missed = await store.update(owner, match, patch)
            assert.equal(missed.length, 0)
            abortOnFind = true
            return missed
          }
          if (timing.endsWith("with goodbye") || timing === "stalled") await post(app, "bye", { id: "replacement" })
          controller.abort()
          if (claimed) return claimed
        }
        return store.update(owner, match, patch)
      },
    },
  })
  await app.add(decision())
  assert.equal((await read(app, { id: "one" })).status, 200)
  await advance(RESEND_MS, 10_000)
  const request = new Request(`${ORIGIN}/api/agent/feed?id=replacement&after=0`, { signal: controller.signal })
  notices.length = 0
  const pending = app.feed(request)
  if (timing === "stalled") {
    await flush()
    await advance(500)
    assert.equal(notices.length, 1)
  }
  assert.equal((await pending).status, 204)
  const [notice] = await store.find("ada", {})
  assert.deepEqual(notice!.declined, ["one"])
  if (timing.endsWith("with goodbye")) {
    assert.equal(notice!.status, "gone")
    return
  }
  assert.equal(await app.add(decision()), null)
  assert.equal((await read(app, { id: "two" })).status, 200)
})

test("aborting during the retry lookup leaves the event for the next read", async () => {
  const controller = new AbortController()
  const store = memoryStore()
  let finds = 0
  const late: ConnectStore = {
    ...store,
    async find(...args) {
      const found = await store.find(...args)
      if (++finds === 1) await app.add(comment("m1"))
      else if (finds === 2) controller.abort()
      return found
    },
  }
  const app = createConnectApp({ store: late, authenticate: () => "ada" })
  const request = new Request(`${ORIGIN}/api/agent/feed?after=0&wait=10`, { signal: controller.signal })
  assert.equal((await app.feed(request)).status, 204)
  assert.equal((await read(app)).body.events.length, 1)
})

test("a read aborted as an event arrives leaves the event for the next read", async () => {
  const { channel } = fakeChannel()
  const controller = new AbortController()
  let checks = 0
  const { app } = setup({
    channel: {
      ...channel,
      async connections() {
        if (++checks === 1) {
          await app.add(comment("m1"))
          controller.abort()
        }
        return 1
      },
    },
  })
  const request = new Request(`${ORIGIN}/api/agent/feed?after=0&wait=10`, { headers: { authorization: "Bearer ada" }, signal: controller.signal })
  assert.equal((await app.feed(request)).status, 204)
  assert.equal((await read(app)).body.events.length, 1)
})

test("a read that is waiting is heard, and none is left once it answers, times out, is aborted or fails", async () => {
  const { channel } = fakeChannel()
  let broken = false
  const { app } = setup({
    channel: {
      ...channel,
      connections() {
        if (broken) throw new Error("room is down")
        return 1
      },
    },
  })
  const waiting = read(app, { wait: 5 })
  await flush()
  assert.equal(await readersWoken(() => app.add(comment("m1"))), 1)
  assert.equal((await waiting).status, 200)

  const silent = read(app, { wait: 1, after: 1 })
  await flush()
  await advance(1000)
  assert.equal((await silent).status, 204)

  const controller = new AbortController()
  const aborted = app.feed(new Request(`${ORIGIN}/api/agent/feed?after=1&wait=5`, { headers: { authorization: "Bearer ada" }, signal: controller.signal }))
  await flush()
  controller.abort()
  assert.equal((await aborted).status, 204)

  broken = true
  await assert.rejects(read(app, { wait: 5, after: 1 }), /room is down/)
  broken = false
  assert.equal(await readersWoken(() => app.add(comment("m2"))), 0)
})

test("normal acks take a single store update with zero find calls", async () => {
  const { app, calls } = setup()
  const { id } = (await app.add(comment("m1")))!
  await read(app)

  const record = async (body: Record<string, string>) => {
    const startIndex = calls.length
    const response = await ack(app, body)
    return { response, ops: calls.slice(startIndex) }
  }

  const commentAcks: Record<string, string>[] = [
    { id, status: "queued", via: "cli" },
    { id, status: "working", via: "cli" },
    { id, status: "delivered", via: "cli", session: "session-1" },
    { id, status: "ended" },
  ]
  for (const body of commentAcks) {
    const { response, ops } = await record(body)
    assert.equal(response.status, 200)
    assert.deepEqual(response.body, { recorded: true, status: body.status })
    assert.deepEqual(ops, ["update"])
  }

  const second = (await app.add(comment("m2")))!
  await read(app)
  const withoutSession = await record({ id: second.id, status: "delivered" })
  assert.equal(withoutSession.response.status, 200)
  assert.deepEqual(withoutSession.ops, ["update"])

  const begun = (await app.add(start()))!
  await read(app)
  const startAcks: Record<string, string>[] = [
    { id: begun.id, status: "queued" },
    { id: begun.id, status: "delivered", session: "start-session" },
    { id: begun.id, status: "ended" },
  ]
  for (const body of startAcks) {
    const { response, ops } = await record(body)
    assert.equal(response.status, 200)
    assert.deepEqual(response.body, { recorded: true, status: body.status })
    assert.deepEqual(ops, ["update"])
  }
})

test("ack with answered callback keeps non-start ended in one store trip and checks answered only for active starts", async () => {
  let answeredCalls = 0
  const { app, calls } = setup({
    answered: () => {
      answeredCalls++
      return true
    },
  })

  const msg = (await app.add(comment("m1")))!
  await read(app)
  await ack(app, { id: msg.id, status: "working" })
  const beforeCommentEnd = calls.length
  const endedComment = await ack(app, { id: msg.id, status: "ended" })
  assert.deepEqual(endedComment.body, { recorded: true, status: "ended" })
  assert.deepEqual(calls.slice(beforeCommentEnd), ["update"])
  assert.equal(answeredCalls, 0)

  const begun = (await app.add(start()))!
  await read(app)
  assert.deepEqual((await ack(app, { id: begun.id, status: "ended" })).body, { recorded: true, status: "sent" })
  assert.equal(answeredCalls, 0)
  assert.equal((await ack(app, { id: begun.id, status: "delivered" })).status, 400)
  await ack(app, { id: begun.id, status: "delivered", session: "s1" })
  assert.deepEqual((await ack(app, { id: begun.id, status: "delivered" })).body, { recorded: true, status: "delivered" })
  assert.deepEqual((await ack(app, { id: begun.id, status: "ended" })).body, { recorded: true, status: "replied" })
  assert.equal(answeredCalls, 1)
})

test("idle long-poll without a room socket backs off 2s -> 4s -> 5s, resets on wake, and stops on abort", async () => {
  const { channel } = fakeChannel()
  const connectionTimes: number[] = []
  const { app, calls, store } = setup({
    channel: {
      ...channel,
      connections(owner) {
        connectionTimes.push(Date.now() - START)
        return channel.connections(owner)
      },
    },
  })

  const waiting = read(app, { wait: 50, id: "one" })
  await flush()
  await advance(50_000, 1000)
  assert.equal((await waiting).status, 204)

  const finds = calls.filter((name) => name === "find").length
  assert.deepEqual(connectionTimes, [0, 2000, 6000, 11_000, 16_000, 21_000, 26_000, 31_000, 36_000, 41_000, 46_000])
  assert.equal(finds, 12)

  // A wake resets the backoff from 5000 ms back to 2000 ms so cross-worker events are picked up promptly.
  const wakeRead = read(app, { wait: 30, id: "two", starts: "0" })
  await flush()
  await advance(7000, 1000)
  // Adding a start wakes the owner, while this starts=0 reader skips it and re-enters nap at 2000 ms.
  await app.add(start())
  await flush()
  await store.insert({ ...comment("m-other-worker"), id: "other-worker-2", status: "sent", createdAt: Date.now(), declined: [] })
  await advance(2500, 500)
  assert.equal((await wakeRead).body.events[0].id, "other-worker-2")

  // Mid-nap abort settles at once without issuing an extra store.find.
  const controller = new AbortController()
  const aborting = answer(
    app.feed(new Request(`${ORIGIN}/api/agent/feed?after=0&wait=50&starts=0`, {
      headers: { authorization: "Bearer ada" },
      signal: controller.signal,
    })),
  )
  await flush()
  const findsBeforeAbort = calls.filter((name) => name === "find").length
  controller.abort()
  await flush()
  assert.equal((await aborting).status, 204)
  assert.equal(calls.filter((name) => name === "find").length, findsBeforeAbort)
})

test("sweep runs answered checks for stale starts with bounded concurrency 6 and stops wave 2 on error", async () => {
  let inFlight = 0
  let maxInFlight = 0
  const pending: { id: string; resolve: (value: boolean) => void }[] = []
  const { app, store } = setup({
    answered: (notice) =>
      new Promise<boolean>((resolve) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        pending.push({
          id: notice.id,
          resolve: (value) => {
            inFlight--
            resolve(value)
          },
        })
      }),
  })

  const ids: string[] = []
  for (let i = 0; i < 12; i++) {
    const owner = i % 2 === 0 ? "ada" : "bob"
    const notice = (await app.add(start({ owner, dropId: `drop-${i}` })))!
    ids.push(notice.id)
    await read(app, { token: owner })
    await ack(app, { id: notice.id, status: "delivered", session: `s-${i}` }, owner)
  }
  await advance(TURN_MS, 600_000)

  const sweeping = app.sweep(Date.now())
  await flush()
  // Exactly 6 answered checks should be in flight for wave 1.
  assert.equal(pending.length, 6)
  assert.equal(maxInFlight, 6)

  // Complete wave 1 (even indices replied, odd indices not replied), unlocking wave 2.
  const wave1 = pending.splice(0, 6)
  for (const item of wave1) item.resolve(ids.indexOf(item.id) % 2 === 0)
  await flush()
  await flush()
  assert.equal(pending.length, 6)
  assert.equal(maxInFlight, 6)

  const wave2 = pending.splice(0, 6)
  for (const item of wave2) item.resolve(ids.indexOf(item.id) % 2 === 0)
  const summary = await sweeping
  assert.deepEqual(summary, { failed: 0, ended: 6 })
  const statuses = await Promise.all(ids.map((id) => statusOf(store, id)))
  assert.deepEqual(
    statuses,
    ids.map((_, i) => (i % 2 === 0 ? "replied" : "ended")),
  )

  // Bad condition: a throwing answered callback rejects sweep without launching wave 2.
  let checked = 0
  const failingApp = createConnectApp({
    store: memoryStore(),
    authenticate: () => "ada",
    answered: async (notice) => {
      checked++
      if (notice.dropId === "fail-1") throw new Error("lookup failed")
      await flush()
      return false
    },
  })
  for (let i = 0; i < 12; i++) {
    const notice = (await failingApp.add(start({ dropId: `fail-${i}` })))!
    await read(failingApp)
    await ack(failingApp, { id: notice.id, status: "delivered", session: `fs-${i}` })
  }
  await advance(TURN_MS, 600_000)
  await assert.rejects(failingApp.sweep(Date.now()), /lookup failed/)
  assert.ok(checked <= 6, `expected failure to stop wave 2, checked ${checked}`)
})

test("the predecessor can finish declining after the replacement releases", async () => {
  const { app, store } = setup()
  const notice = await app.add(decision())
  assert.ok(notice)
  assert.equal((await read(app, { id: "one" })).status, 200)
  await advance(RESEND_MS, 10_000)
  assert.equal((await read(app, { id: "two" })).status, 200)
  const decline = (listener: string) => ack(app, { id: notice.id, status: "elsewhere", listener })
  assert.equal((await decline("two")).body.status, "sent")
  assert.equal((await decline("one")).body.status, "gone")
  assert.deepEqual((await store.find("ada", {}))[0]!.declined, ["two", "one"])
})

test("an aborted retry cannot restore a claim released after selection", async () => {
  const controller = new AbortController()
  const store = memoryStore()
  let released = false
  const app = createConnectApp({
    authenticate: () => "ada",
    store: {
      ...store,
      async update(owner, match, patch) {
        if (patch.takenBy === "two" && !released) {
          released = true
          await store.update(owner, { ids: match.ids! }, { takenAt: null, takenBy: null, claimId: null })
        }
        const updated = await store.update(owner, match, patch)
        if (patch.takenBy === "two" && updated.length) controller.abort()
        return updated
      },
    },
  })
  await app.add(decision())
  assert.equal((await read(app, { id: "one" })).status, 200)
  await advance(RESEND_MS, 10_000)
  const request = new Request(`${ORIGIN}/api/agent/feed?id=two&after=0`, { signal: controller.signal })
  assert.equal((await app.feed(request)).status, 204)
  assert.ok(controller.signal.aborted)
  assert.equal((await store.find("ada", {}))[0]!.takenBy, null)
})
