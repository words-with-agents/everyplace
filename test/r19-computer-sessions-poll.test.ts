import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import * as linkActivity from "../app/utils/link-activity.ts"
import * as linkSessions from "../app/utils/link-sessions.ts"
import type { ActivityList } from "../app/utils/link-sessions.ts"

type Row = ActivityList["sessions"][number]
type LinkReadModule = typeof import("../app/composables/useLinkRead.ts")
type SessionsModule = typeof import("../app/composables/useComputerSessions.ts")

const compile = (name: string) => transformSync(
  readFileSync(new URL(`../app/composables/${name}.ts`, import.meta.url), "utf8"),
  { loader: "ts", format: "cjs" },
).code
const linkReadCode = compile("useLinkRead")
const sessionsCode = compile("useComputerSessions")

const row = (id: string, extra: Partial<Row> = {}): Row => ({
  id, agent: "codex", project: "everyplace", title: "Fix the build", branch: "main", startedAt: 1000, updatedAt: 2000, status: "running", ...extra,
})
const question = (extra: Partial<NonNullable<Row["question"]>> = {}) => ({ text: "Deploy?", choices: ["Yes", "No"], expiresAt: 90_000, ...extra })
const host = (id: string) => ({ id, label: id, scopes: ["read", "send"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0 })

/** The two real composables over a fake link. Each reply is a fresh copy with a newer `checkedAt`, as from the network. */
async function setup(t: TestContext, rows: Record<string, Row[]>, workspace = Object.keys(rows).map(id => `mc_${id}`)) {
  const replies = new Map(Object.entries(rows).map(([id, sessions]) => [id, { computers: [`mc_${id}`], sessions }]))
  const machines = vue.shallowRef(Object.keys(rows).map(host))
  const ids = vue.ref(workspace)
  const offline = new Set<string>()
  const held = new Map<string, Promise<void>>()
  const paired = vue.ref<Record<string, string[]>>({})
  let checkedAt = 0
  let merges = 0

  const link = {
    machines,
    ready: vue.ref(true),
    load: async () => {},
    async request(id: string) {
      await held.get(id)
      if (offline.has(id)) throw Object.assign(new Error(`${id} is offline`), { code: "unreachable" })
      return { result: structuredClone({ ...replies.get(id)!, checkedAt: ++checkedAt }), traceId: "t1" }
    },
  }
  const modules: Record<string, unknown> = {
    "@vueuse/core": {
      useDocumentVisibility: () => vue.ref("visible"),
      useIntervalFn: () => ({ pause() {}, resume() {} }),
      useLocalStorage: () => paired,
    },
    "../utils/link-activity": linkActivity,
    "../utils/link-sessions": {
      ...linkSessions,
      mergeSessions(parts: Parameters<typeof linkSessions.mergeSessions>[0]) {
        merges++
        return linkSessions.mergeSessions(parts)
      },
    },
  }
  const load = (name: string) => modules[name]
  const read = { exports: {} as LinkReadModule }
  new Function("require", "module", "ref", "computed", "watch", "shallowReactive", "onMounted", "useLinkMachines", linkReadCode)(
    load, read, vue.ref, vue.computed, vue.watch, vue.shallowReactive, () => {}, () => link,
  )
  const composable = { exports: {} as SessionsModule }
  new Function("require", "module", "computed", "useLinkRead", sessionsCode)(load, composable, vue.computed, read.exports.useLinkRead)

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  let renders = 0
  const view = scope.run(() => {
    const result = composable.exports.useComputerSessions(() => ids.value)
    vue.watch(result.sessions, () => { renders++ }, { flush: "sync" })
    return result
  })!
  const settle = () => new Promise(resolve => setImmediate(resolve))
  await settle()
  return {
    ...view, replies, machines, ids, offline, held, settle,
    keys: () => view.sessions.value.map(s => `${s.machineId}:${s.id}`),
    counts: () => ({ merges, renders }),
  }
}

test("an unchanged poll merges nothing and keeps the same sessions", async (t) => {
  const view = await setup(t, { a: [row("s1"), row("s2", { status: "waiting", question: question() })], b: [row("s1")] })
  const before = view.sessions.value
  const links = view.links.value
  const counts = view.counts()
  assert.deepEqual(view.keys(), ["mc_a:s1", "mc_a:s2", "mc_b:s1"])

  for (let i = 0; i < 5; i++) {
    await view.refresh()
    assert.equal(view.sessions.value, before)
  }
  assert.equal(view.links.value, links)
  assert.deepEqual(view.counts(), counts)
  assert.equal(view.loaded.value, true)
})

test("a change in any session field shows on the next poll", async (t) => {
  const changes: Record<string, Partial<Row>> = {
    id: { id: "s9" },
    agent: { agent: "claude" },
    project: { project: "drop" },
    "project removed": { project: undefined },
    title: { title: "Ship it" },
    branch: { branch: "fix" },
    startedAt: { startedAt: 1001 },
    updatedAt: { updatedAt: 2001 },
    status: { status: "done" },
    "question text": { question: question({ text: "Merge?" }) },
    "question choice": { question: question({ choices: ["Yes", "Later"] }) },
    "question choice added": { question: question({ choices: ["Yes", "No", "Later"] }) },
    "question expiry": { question: question({ expiresAt: 95_000 }) },
    "question closed": { question: undefined },
  }
  const base = row("s1", { status: "waiting", question: question() })
  const view = await setup(t, { a: [base], b: [row("other")] })
  for (const [name, change] of Object.entries(changes)) {
    view.replies.get("a")!.sessions = [base]
    await view.refresh()
    const before = view.sessions.value
    view.replies.get("a")!.sessions = [{ ...base, ...change }]
    await view.refresh()
    assert.notEqual(view.sessions.value, before, name)
    assert.deepEqual(view.sessions.value[0], { ...base, ...change, machineId: "mc_a" }, name)
  }
})

test("a new question can be answered as soon as it arrives, and not after it closes", async (t) => {
  const view = await setup(t, { a: [row("s1")] })
  assert.equal(view.canSend("mc_a", "s1"), false)
  view.replies.get("a")!.sessions = [row("s1", { status: "waiting", question: question() })]
  await view.refresh()
  assert.equal(view.canSend("mc_a", "s1"), true)
  await view.refresh()
  assert.equal(view.canSend("mc_a", "s1"), true)
  view.replies.get("a")!.sessions = [row("s1")]
  await view.refresh()
  assert.equal(view.canSend("mc_a", "s1"), false)
})

test("new, removed and reordered sessions show on the next poll", async (t) => {
  const view = await setup(t, { a: [row("s1"), row("s2")], b: [row("s1")] })
  const reply = view.replies.get("a")!
  reply.sessions = [row("s3"), row("s1"), row("s2")]
  await view.refresh()
  assert.deepEqual(view.keys(), ["mc_a:s3", "mc_a:s1", "mc_a:s2", "mc_b:s1"])
  reply.sessions = [row("s3"), row("s2"), row("s1")]
  await view.refresh()
  assert.deepEqual(view.keys(), ["mc_a:s3", "mc_a:s2", "mc_a:s1", "mc_b:s1"])
  reply.sessions = []
  await view.refresh()
  assert.deepEqual(view.keys(), ["mc_b:s1"])
})

test("a pairing that answers for other computers updates even when its sessions repeat", async (t) => {
  const view = await setup(t, { a: [row("s1")] }, ["mc_a", "mc_c"])
  const reply = view.replies.get("a")!
  reply.computers = ["mc_a", "mc_c"]
  await view.refresh()
  assert.deepEqual(view.keys(), ["mc_a:s1", "mc_c:s1"])
  assert.equal(view.links.value.get("mc_c"), "live")
  reply.computers = ["mc_c", "mc_a"]
  await view.refresh()
  assert.deepEqual(view.keys(), ["mc_c:s1", "mc_a:s1"])
  reply.computers = ["mc_c"]
  await view.refresh()
  assert.deepEqual(view.keys(), ["mc_c:s1"])
  assert.equal(view.links.value.get("mc_a"), "unpaired")
})

test("a failed read drops its computer at once, and the same sessions come back in place", async (t) => {
  const view = await setup(t, { a: [row("s1")], b: [row("s1")], c: [row("s1")] })
  view.offline.add("b")
  await view.refresh()
  assert.deepEqual(view.keys(), ["mc_a:s1", "mc_c:s1"])
  assert.equal(view.links.value.get("mc_b"), "offline")
  assert.deepEqual(view.failures.value.map(f => f.code), ["unreachable"])

  const { merges } = view.counts()
  await view.refresh()
  assert.equal(view.counts().merges, merges, "a computer that stays offline merges nothing")
  assert.equal(view.failures.value.length, 1)

  view.offline.delete("b")
  await view.refresh()
  assert.deepEqual(view.keys(), ["mc_a:s1", "mc_b:s1", "mc_c:s1"])
  assert.equal(view.links.value.get("mc_b"), "live")
  assert.deepEqual(view.failures.value, [])
})

test("a closed connection drops its computer before the next poll, and reopening brings it back in order", async (t) => {
  const view = await setup(t, { a: [row("s1")], b: [row("s1")] })
  const [a, b] = view.machines.value
  view.machines.value = [{ ...a!, status: { state: "backoff" } }, b!]
  assert.deepEqual(view.keys(), ["mc_b:s1"])
  assert.equal(view.links.value.get("mc_a"), "offline")
  await view.settle()

  view.replies.get("a")!.sessions = [row("s1", { status: "done" })]
  view.machines.value = [a!, b!]
  await view.settle()
  assert.deepEqual(view.sessions.value.map(s => [s.machineId, s.status]), [["mc_a", "done"], ["mc_b", "running"]])
  assert.equal(view.links.value.get("mc_a"), "live")

  view.machines.value = [b!, a!]
  await view.settle()
  assert.deepEqual(view.keys(), ["mc_b:s1", "mc_a:s1"])
})

test("a computer removed from the workspace leaves without a poll", async (t) => {
  const view = await setup(t, { a: [row("s1")], b: [row("s1")] })
  view.ids.value = ["mc_b"]
  assert.deepEqual(view.keys(), ["mc_b:s1"])
  assert.equal(view.links.value.has("mc_a"), false)
})

test("each first result shows while slower computers are still answering", async (t) => {
  const view = await setup(t, { a: [row("s1")], b: [row("s1")] })
  let release!: () => void
  view.held.set("c", new Promise((resolve) => { release = resolve }))
  view.replies.set("c", { computers: ["mc_c"], sessions: [row("s1")] })
  view.replies.get("b")!.sessions = [row("s1", { status: "done" })]
  view.ids.value = ["mc_a", "mc_b", "mc_c"]
  view.machines.value = [host("c"), ...view.machines.value]
  await view.settle()
  assert.deepEqual(view.sessions.value.map(s => [s.machineId, s.status]), [["mc_a", "running"], ["mc_b", "running"]], "a computer that opens does not read the others again")
  const refreshed = view.refresh()
  await view.settle()
  assert.deepEqual(view.sessions.value.map(s => [s.machineId, s.status]), [["mc_a", "running"], ["mc_b", "done"]])
  release()
  await refreshed
  await view.settle()
  assert.deepEqual(view.keys(), ["mc_c:s1", "mc_a:s1", "mc_b:s1"])
})

test("the newest copy wins when two connections report one session, whichever changes", async (t) => {
  const view = await setup(t, { a: [row("s1")], b: [row("s1", { title: "Copy" })] }, ["mc_a"])
  view.replies.get("b")!.computers = ["mc_a"]
  await view.refresh()
  assert.equal(view.sessions.value[0]!.title, "Fix the build")
  view.replies.get("b")!.sessions = [row("s1", { title: "Copy", updatedAt: 3000 })]
  await view.refresh()
  assert.deepEqual(view.sessions.value.map(s => s.title), ["Copy"])
  view.replies.get("a")!.sessions = [row("s1", { updatedAt: 4000 })]
  await view.refresh()
  assert.deepEqual(view.sessions.value.map(s => s.title), ["Fix the build"])
})
