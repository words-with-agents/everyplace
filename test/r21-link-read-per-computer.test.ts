import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as linkActivity from "../app/utils/link-activity.ts"
import * as linkSessions from "../app/utils/link-sessions.ts"
import type { ActionsAnswer } from "../app/utils/link-sessions.ts"

type UseLinkRead = typeof import("../app/composables/useLinkRead.ts").useLinkRead
type Action = ActionsAnswer["actions"][number]

const readApp = (path: string) => readFileSync(new URL(`../app/${path}`, import.meta.url), "utf8")
const linkReadCode = transformSync(readApp("composables/useLinkRead.ts"), { loader: "ts", format: "cjs" }).code
const settle = () => new Promise(resolve => setImmediate(resolve))
const host = (id: string) => ({ id, label: id, scopes: ["read"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0 })

/** The real composable over a fake link whose clock, polls and answers the test controls. */
function setup(t: TestContext, open: string[]) {
  let now = 1_000_000
  t.mock.method(Date, "now", () => now)
  const machines = vue.shallowRef(open.map(host))
  const visibility = vue.ref("visible")
  const paired = vue.ref<Record<string, string[]>>({})
  const polls: (() => void)[] = []
  const requests: string[] = []
  const held = new Map<string, { answer: (result: unknown) => void, fail: (error: unknown) => void }[]>()
  const holding = new Set<string>()
  const answers = new Map<string, object>()
  const answerOf = (id: string) => structuredClone({ computers: [`mc_${id}`], checkedAt: ++now, ...answers.get(id) })
  const link = {
    machines,
    ready: vue.ref(true),
    load: async () => {},
    async request(id: string, method: string) {
      requests.push(`${method} ${id}`)
      const result = holding.has(id)
        ? await new Promise((answer, fail) => { held.set(id, [...held.get(id) ?? [], { answer, fail }]) })
        : answerOf(id)
      return { result, traceId: "t1" }
    },
  }
  const modules: Record<string, unknown> = {
    "@vueuse/core": {
      useDocumentVisibility: () => visibility,
      useIntervalFn: (poll: () => void) => { polls.push(poll); return { pause() {}, resume() {} } },
      useLocalStorage: () => paired,
    },
    "../utils/link-activity": linkActivity,
    "../utils/link-sessions": linkSessions,
  }
  const mod = { exports: {} as { useLinkRead: UseLinkRead } }
  new Function("require", "module", "ref", "computed", "watch", "shallowReactive", "onMounted", "useLinkMachines", linkReadCode)(
    (name: string) => modules[name], mod, vue.ref, vue.computed, vue.watch, vue.shallowReactive, () => {}, () => link,
  )
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const read = (method: string, every: number) => scope.run(() => mod.exports.useLinkRead(method, () => [...answers.keys()], { every }))!
  return {
    useLinkRead: mod.exports.useLinkRead, scope, read, machines, visibility, holding, held, answers,
    /** The requests since the last call. */
    take: () => requests.splice(0).sort(),
    tick: (ms: number) => { now += ms },
    poll: async () => { for (const poll of polls) poll(); await settle() },
    open: async (...ids: string[]) => { machines.value = ids.map(host); await settle() },
  }
}

test("computers that come online one by one are each read once", async (t) => {
  const view = setup(t, [])
  const sessions = view.read("activity.list", 5000)
  view.read("actions.list", 30_000)
  const ids = Array.from({ length: 50 }, (_, i) => `c${i}`)
  for (let i = 1; i <= ids.length; i++) {
    // Slower than any freshness window, so age alone would read the earlier ones again.
    view.tick(60_000)
    await view.open(...ids.slice(0, i))
    assert.deepEqual(view.take(), [`actions.list ${ids[i - 1]}`, `activity.list ${ids[i - 1]}`])
  }
  assert.equal(sessions.live.value.length, 50)
  assert.equal(sessions.status.value, "success")
})

test("a computer that drops and returns is read at once, and the others keep their answers", async (t) => {
  const view = setup(t, ["a", "b", "c"])
  const { live, status } = view.read("activity.list", 5000)
  await settle()
  view.take()
  const answer = (id: string) => live.value.find(row => row.id === id)?.answer
  const [a, b, c] = ["a", "b", "c"].map(answer)

  view.tick(10_000)
  await view.open("a", "c")
  assert.deepEqual(view.take(), [], "a computer that closes reads nothing")
  assert.deepEqual(live.value.map(row => row.id), ["a", "c"])

  // Back within the freshness window of a reading taken before it closed.
  await view.open("a", "b", "c")
  assert.deepEqual(view.take(), ["activity.list b"])
  assert.equal(answer("a"), a)
  assert.equal(answer("c"), c)
  assert.notEqual(answer("b"), b)
  assert.equal(status.value, "success")
})

test("an answer or an error from before a computer closed is ignored after it opens again", async (t) => {
  const view = setup(t, ["a", "b"])
  view.holding.add("b")
  const { live, failures, status, loaded } = view.read("activity.list", 5000)
  await settle()
  assert.equal(status.value, "pending")
  assert.equal(loaded.value, true, "the answer of a shows while b is slow")

  await view.open("a")
  assert.equal(status.value, "success", "a closed computer holds nothing back")
  await view.open("a", "b")
  await view.open("a")
  await view.open("a", "b")
  const [first, second, third] = view.held.get("b")!
  assert.equal(view.held.get("b")!.length, 3)

  first!.answer({ computers: ["mc_b"], from: "first" })
  second!.fail(Object.assign(new Error("closed"), { code: "connection_closed" }))
  await settle()
  assert.deepEqual(live.value.map(row => row.id), ["a"])
  assert.deepEqual(failures.value, [])
  assert.equal(status.value, "pending", "the read of the new connection is still under way")

  third!.answer({ computers: ["mc_b"], from: "third" })
  await settle()
  assert.deepEqual(live.value[1], { id: "b", answer: { computers: ["mc_b"], from: "third" } })
  assert.equal(status.value, "success")
})

test("a late answer cannot replace the one read after the computer returned", async (t) => {
  const view = setup(t, ["a"])
  view.holding.add("a")
  const { live, refresh } = view.read("activity.list", 5000)
  const queued = refresh()
  await view.open()
  view.holding.delete("a")
  await view.open("a")
  view.take()
  const { answer } = live.value[0]!
  view.held.get("a")![0]!.answer({ computers: ["mc_a"], from: "late" })
  await settle()
  await queued
  assert.deepEqual(view.take(), [], "the replacement read satisfied the queued refresh")
  assert.equal(live.value[0]!.answer, answer)
  await view.poll()
  assert.deepEqual(view.take(), [], "nor does it change how fresh the new answer is")
})

test("polls, visible returns and manual refreshes read every open computer", async (t) => {
  const view = setup(t, ["a", "b"])
  const { refresh } = view.read("activity.list", 5000)
  await settle()
  const all = ["activity.list a", "activity.list b"]
  assert.deepEqual(view.take(), all)

  await view.poll()
  assert.deepEqual(view.take(), [], "a poll leaves fresh answers alone")
  await refresh()
  assert.deepEqual(view.take(), all, "a manual refresh reads fresh ones too")

  view.tick(5000)
  await view.poll()
  assert.deepEqual(view.take(), all)

  view.visibility.value = "hidden"
  await vue.nextTick()
  view.tick(5000)
  view.visibility.value = "visible"
  await settle()
  assert.deepEqual(view.take(), all)
})

test("a slow computer does not stop the polls of the others", async (t) => {
  const view = setup(t, ["a", "slow"])
  view.holding.add("slow")
  view.read("activity.list", 5000)
  await settle()
  view.take()
  view.tick(5000)
  await view.poll()
  assert.deepEqual(view.take(), ["activity.list a"])
})

test("status stays pending through a trailing manual read", async (t) => {
  const view = setup(t, ["a"])
  view.holding.add("a")
  const { refresh, status } = view.read("activity.list", 5000)
  const queued = refresh()
  view.held.get("a")![0]!.answer({ computers: ["mc_a"] })
  await settle()
  assert.equal(status.value, "pending")
  view.held.get("a")![1]!.answer({ computers: ["mc_a"] })
  await queued
  assert.equal(status.value, "success")
})

test("manual refreshes during a read share one newer read of each computer", async (t) => {
  const view = setup(t, ["a", "b"])
  view.holding.add("a")
  const { refresh, live } = view.read("activity.list", 5000)
  await settle()
  view.take()
  view.holding.delete("a")
  const refreshes = [refresh(), refresh()]
  view.held.get("a")![0]!.answer({ computers: ["mc_a"], from: "before" })
  await Promise.all(refreshes)
  const taken = view.take()
  assert.equal(taken.filter(request => request === "activity.list a").length, 1)
  assert.equal("from" in live.value[0]!.answer, false, "the answer is newer than the request")
})

test("a failure belongs to its computer until it answers or closes", async (t) => {
  const view = setup(t, ["a", "b"])
  view.holding.add("b")
  const { failures, status, refresh } = view.read("activity.list", 5000)
  await settle()
  view.held.get("b")![0]!.fail(Object.assign(new Error("b is offline"), { code: "unreachable" }))
  await settle()
  assert.deepEqual(failures.value.map(f => f.code), ["unreachable"])

  view.holding.clear()
  await view.open("a", "b", "c")
  assert.deepEqual(failures.value.map(f => f.code), ["unreachable"], "a new computer does not hide it")
  assert.equal(status.value, "error")
  view.holding.add("d")
  await view.open("a", "c", "d")
  assert.deepEqual(failures.value, [], "closing clears the error while another computer is still reading")
  view.held.get("d")![0]!.answer({ computers: ["mc_d"] })
  await settle()

  await view.open("a", "c")
  assert.deepEqual(failures.value, [])
  assert.equal(status.value, "success")
  await view.open("a", "b", "c")
  await refresh()
  assert.deepEqual(failures.value, [])
})

const action = (id: string, extra: Partial<Action> = {}): Action => ({
  id, at: 1000, kind: "revive", actor: "recovery", subjectKind: "session", subject: "abc", outcome: "ok", cause: "quota", parentId: "p1", project: "everyplace", ...extra,
})

/** Home's cards over the real composable; `rows` and `partial` are what the chart gets. */
async function home(t: TestContext) {
  const view = setup(t, ["a", "b"])
  view.answers.set("a", { actions: [action("1"), action("2")], more: false })
  view.answers.set("b", { actions: [action("1")], more: false })
  let merges = 0
  const { content } = compileScript(parse(readApp("components/everyplace/HomeCards.vue"), { filename: "HomeCards.vue" }).descriptor, { id: "HomeCards.vue", inlineTemplate: false })
  const { code } = transformSync(`import { computed } from "vue";\n${content}`, { loader: "ts", format: "cjs" })
  const mod = { exports: {} as { default: { setup: (props: object, context: object) => { actions: vue.ComputedRef<linkSessions.ComputerAction[]>, partial: vue.ComputedRef<boolean> } } } }
  const counted = { ...linkSessions, mergeActions: (parts: linkSessions.ComputerAction[][]) => { merges++; return linkSessions.mergeActions(parts) } }
  new Function("require", "module", "useLinkRead", "useComputerColor", code)(
    (name: string) => name === "vue" ? vue : name === "../../utils/link-sessions" ? counted : {}, mod, view.useLinkRead, () => () => "red",
  )
  const computers = ["mc_a", "mc_b"].map(id => ({ machine: { id, name: id }, live: true, running: 0 }))
  const cards = view.scope.run(() => mod.exports.default.setup({ computers, accounts: [], teleproxy: false, now: 2000 }, { expose() {} }))!
  await settle()
  const poll = async () => { view.tick(30_000); await view.poll(); return cards.actions.value }
  return { ...view, cards, poll, merges: () => merges }
}

test("Home keeps its activity when a poll brings no change", async (t) => {
  const view = await home(t)
  const before = view.cards.actions.value
  assert.equal(before.length, 3)
  const merges = view.merges()
  view.take()
  for (let i = 0; i < 5; i++) assert.equal(await view.poll(), before)
  assert.equal(view.take().length, 10, "every poll read both computers")
  assert.equal(view.merges(), merges)
})

test("any change in an action, their number, their order or `more` reaches Home on the next poll", async (t) => {
  const view = await home(t)
  const base = [action("1"), action("2")]
  const changes: Record<string, Action[]> = {
    id: [action("9"), base[1]!],
    at: [action("1", { at: 1001 }), base[1]!],
    kind: [action("1", { kind: "park" }), base[1]!],
    actor: [action("1", { actor: "person" }), base[1]!],
    subjectKind: [action("1", { subjectKind: "thread" }), base[1]!],
    subject: [action("1", { subject: "def" }), base[1]!],
    outcome: [action("1", { outcome: "failed" }), base[1]!],
    cause: [action("1", { cause: undefined }), base[1]!],
    parentId: [action("1", { parentId: "p2" }), base[1]!],
    project: [action("1", { project: "drop" }), base[1]!],
    added: [action("3"), ...base],
    removed: [base[1]!],
    none: [],
  }
  for (const [name, actions] of Object.entries(changes)) {
    view.answers.set("a", { actions: base, more: false })
    const before = await view.poll()
    view.answers.set("a", { actions, more: false })
    const after = await view.poll()
    assert.notEqual(after, before, name)
    assert.deepEqual(
      after.filter(row => row.machineId === "mc_a").sort((a, b) => a.id.localeCompare(b.id)),
      actions.map(row => ({ ...row, machineId: "mc_a" })).sort((a, b) => a.id.localeCompare(b.id)),
      name,
    )
  }

  view.answers.set("a", { actions: base, more: false })
  await view.poll()
  assert.equal(view.cards.partial.value, false)
  view.answers.set("a", { actions: base, more: true })
  await view.poll()
  assert.equal(view.cards.partial.value, true)

  const answer = (actions: Action[]): ActionsAnswer => ({ computers: [], actions, more: false, checkedAt: 0 })
  assert.equal(linkSessions.sameActions(answer(base), answer([...base].reverse())), false)
})
