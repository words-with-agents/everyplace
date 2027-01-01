import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import type { useConnectedApps } from "../app/composables/useConnectedApps.ts"
import type { useLinkSessionList } from "../app/composables/useLinkMachines.ts"
import type { useLinkTraces } from "../app/composables/useLinkTraces.ts"
import * as linkStatus from "../app/utils/link-status.ts"

// The web reads computers over a link, where a slow answer can land after a newer one. Each case holds the answers and
// releases them in the order named, so what is shown must come from the newest question, not from the last answer.

interface Ask { args: unknown[], answer(value: unknown): Promise<void>, refuse(error: unknown): Promise<void> }

/** A request function whose answers wait until the test gives them. */
function held() {
  const asks: Ask[] = []
  const settled = () => new Promise<void>(resolve => setImmediate(resolve))
  const request = (...args: unknown[]) => new Promise((resolve, reject) => {
    asks.push({ args, answer: (value) => { resolve(value); return settled() }, refuse: (error) => { reject(error); return settled() } })
  })
  return { asks, request }
}

type LinkMachines = () => Record<string, unknown>

/** The composable called `name`, from `file`, with Vue's functions in scope, `link` as `useLinkMachines` and `modules` behind its imports. */
function composable<T>(file: string, name: string, link: LinkMachines | undefined, modules: Record<string, unknown> = {}): T {
  const { code } = transformSync(readFileSync(new URL(`../app/composables/${file}.ts`, import.meta.url), "utf8"), { loader: "ts", format: "cjs" })
  const module = { exports: {} as Record<string, T> }
  // The assignment also replaces `useLinkMachines` in the file that declares it.
  new Function("require", "module", "ref", "shallowRef", "computed", "watch", "reactive", "shallowReactive", "link", "useLinkMachines", `${code};useLinkMachines = link`)(
    (id: string) => modules[id] ?? {}, module, vue.ref, vue.shallowRef, vue.computed, vue.watch, vue.reactive, vue.shallowReactive, link)
  return module.exports[name]!
}

function sessionList(t: { after(fn: () => void): void }) {
  const { asks, request } = held()
  const selectedId = vue.ref<string | null>("studio")
  const notify = new Map<string, (message: { kind: string }) => void>()
  const connections: Record<string, unknown> = Object.fromEntries(["studio", "laptop"].map(id => [id, {
    subscribe(_: string, listener: (message: { kind: string }) => void) { notify.set(id, listener); return () => {} },
  }]))
  const useLinkMachines = () => ({
    selectedId, selected: vue.ref({ status: { state: "open" } }), request, answered() {},
    connection: (id: string | null) => id ? connections[id] : undefined,
  })
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const list = scope.run(() => composable<typeof useLinkSessionList>("useLinkMachines", "useLinkSessionList", useLinkMachines)())!
  const answer = (index: number, ...ids: string[]) => asks[index]!.answer({ result: { sessions: ids.map(id => ({ id })), cachedAt: 1 } })
  return { list, asks, answer, selectedId, changed: () => notify.get(selectedId.value!)!({ kind: "event" }), shown: () => list.sessions.value.map(item => item.id) }
}

test("the session list keeps the newer answer when an older one lands last", async (t) => {
  const { asks, answer, changed, shown } = sessionList(t)
  changed()
  assert.equal(asks.length, 2)
  await answer(1, "new", "old")
  await answer(0, "old")
  assert.deepEqual(shown(), ["new", "old"])
})

test("the session list shows an answer that lands while a newer question waits", async (t) => {
  const { list, answer, changed, shown } = sessionList(t)
  changed()
  await answer(0, "old")
  assert.deepEqual(shown(), ["old"])
  assert.equal(list.loading.value, true)
  await answer(1, "new", "old")
  assert.deepEqual(shown(), ["new", "old"])
  assert.equal(list.loading.value, false)
})

test("a computer that fails after another one is selected leaves that one's list alone", async (t) => {
  const { list, asks, answer, selectedId, shown } = sessionList(t)
  selectedId.value = "laptop"
  await vue.nextTick()
  await asks[0]!.refuse({ code: "timeout" })
  assert.equal(list.error.value, null)
  assert.equal(list.loading.value, true)
  await answer(1, "on-laptop")
  assert.deepEqual(shown(), ["on-laptop"])
  assert.equal(list.loading.value, false)
})

function appList(t: { after(fn: () => void): void }) {
  const { asks, request } = held()
  const app = (origin: string, enabled = true) => ({ origin, enabled })
  const before = { result: { apps: [app("https://a.example"), app("https://b.example")] } }
  const machine = { id: "studio", scopes: ["drop"], status: { state: "open" } }
  const connectedApps = composable<(of: () => typeof machine) => ReturnType<typeof useConnectedApps>>("useConnectedApps", "useConnectedApps", () => ({ request }), { "@vueuse/core": { useIntervalFn() {} }, "../utils/link-status": linkStatus })
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const apps = scope.run(() => connectedApps(() => machine))!
  return { apps, asks, before, app }
}

test("a late app list or timeout cannot replace a newer answer", async (t) => {
  const { apps, asks, before } = appList(t)
  const older = apps.refresh()
  const newer = apps.refresh()
  await asks[2]!.answer(before)
  await asks[1]!.answer({ result: { apps: [] } })
  await asks[0]!.refuse({ code: "timeout" })
  await Promise.all([older, newer])
  assert.deepEqual(apps.apps.value, before.result.apps)
  assert.equal(apps.failure.value, null)
})

test("a poll cannot move a switch back while its change is pending", async (t) => {
  const { apps, asks, before, app } = appList(t)
  await asks[0]!.answer(before)
  const changing = apps.set("https://a.example", "enabled", false)
  const reading = apps.refresh()
  await asks[2]!.answer(before)
  await reading
  assert.equal(apps.apps.value![0]!.enabled, false)
  await asks[1]!.answer({ result: app("https://a.example", false) })
  await changing
})

for (const [change, run, expected] of [
  ["a setting", (apps: ReturnType<typeof useConnectedApps>) => apps.set("https://a.example", "enabled", false), [["https://a.example", false], ["https://b.example", true]]],
  ["a disconnect", (apps: ReturnType<typeof useConnectedApps>) => apps.disconnect("https://a.example"), [["https://b.example", true]]],
] as const) {
  test(`a list asked for during ${change} and answered after it does not undo it`, async (t) => {
    const { apps, asks, before, app } = appList(t)
    await asks[0]!.answer(before)
    const changing = run(apps)
    const reading = apps.refresh()
    await asks[1]!.answer({ result: app("https://a.example", false) })
    await changing
    await asks[2]!.answer(before)
    await reading
    assert.deepEqual(apps.apps.value!.map(item => [item.origin, item.enabled]), expected)
  })
}

test("two traces read at once both keep what the computer answered", async () => {
  const { asks, request } = held()
  let record!: (span: { traceId: string, spanId: string }) => void
  const traces = composable<typeof useLinkTraces>("useLinkTraces", "useLinkTraces", undefined, {
    "fleetlink/trace": { TRACE_GET_METHOD: "trace.get", createSpanRecorder: ({ sink }: { sink: typeof record }) => { record = sink } },
    "../utils/link-trace": { mergeSpans: (_: unknown, spans: unknown) => spans, traceKind: () => null },
  })()
  traces.recorder("studio")
  for (const traceId of ["first", "second"]) record({ traceId, spanId: traceId })
  const reads = ["first", "second"].map(id => traces.load(id, { request } as never))
  await asks[1]!.answer({ spans: ["on the computer"] })
  await asks[0]!.refuse({ code: "timeout" })
  await Promise.all(reads)
  traces.selectedId.value = "first"
  assert.equal(traces.machineError.value?.code, "timeout")
  traces.selectedId.value = "second"
  assert.deepEqual(traces.merged.value, ["on the computer"])

  const slow = traces.load("second", { request } as never)
  const retry = traces.load("second", { request } as never)
  await asks[3]!.answer({ spans: ["updated"] })
  await asks[2]!.refuse({ code: "timeout" })
  await Promise.all([slow, retry])
  assert.equal(traces.machineError.value, null)
  assert.deepEqual(traces.merged.value, ["updated"])
})

/** Traces on their own copy of the composable's state. `machine` reads how many traces hold an answer from the computer. */
function linkTraces() {
  const { asks, request } = held()
  const maps: { value: unknown }[] = []
  const shallowRef = (value: unknown) => { const made = vue.shallowRef(value); maps.push(made); return made }
  let record!: (span: object) => void
  const { code } = transformSync(readFileSync(new URL("../app/composables/useLinkTraces.ts", import.meta.url), "utf8"), { loader: "ts", format: "cjs" })
  const module = { exports: {} as { useLinkTraces: typeof useLinkTraces } }
  const modules: Record<string, unknown> = {
    "fleetlink/trace": { TRACE_GET_METHOD: "trace.get", createSpanRecorder: ({ sink }: { sink: typeof record }) => { record = sink } },
    "../utils/link-trace": { mergeSpans: (_: unknown, spans: unknown) => spans, traceKind: () => null },
  }
  new Function("require", "module", "ref", "shallowRef", "computed", code)((id: string) => modules[id], module, vue.ref, shallowRef, vue.computed)
  const traces = module.exports.useLinkTraces()
  traces.recorder("studio")
  let at = 0
  return {
    traces, asks,
    record: (traceId: string, spanId = traceId) => record({ traceId, spanId, name: spanId, code: "ok", startMs: ++at }),
    load: (traceId: string) => traces.load(traceId, { request } as never),
    show(traceId: string) { traces.selectedId.value = traceId; return { spans: traces.merged.value, error: traces.machineError.value?.code } },
    machine: () => maps.map(item => item.value).find(value => value instanceof Map)!,
  }
}

test("the computer's half of a trace goes when the trace leaves the list", async () => {
  const { traces, asks, record, load, show, machine } = linkTraces()
  for (let i = 0; i < 200; i++) {
    record(`t${i}`)
    const reading = load(`t${i}`)
    await (i % 3 ? asks[i]!.answer({ spans: [`on the computer ${i}`] }) : asks[i]!.refuse({ code: "timeout" }))
    await reading
    assert.ok(machine().size <= 50)
    assert.equal(machine().size, traces.items.value.length)
  }
  assert.deepEqual([...machine().keys()].toSorted(), traces.items.value.map(item => item.id).toSorted())
  assert.deepEqual(show("t199"), { spans: ["on the computer 199"], error: undefined })
  assert.deepEqual(show("t198"), { spans: [], error: "timeout" })
  assert.deepEqual(show("t100"), { spans: [], error: undefined })
})

test("an answer for a trace that left the list is dropped, also when a new span brought the trace back", async () => {
  const { traces, asks, record, load, show, machine } = linkTraces()
  for (const id of ["gone", "failed", "back"]) record(id)
  const reads = ["gone", "failed", "back"].map(load)
  for (let i = 0; i < 50; i++) record(`t${i}`)
  await asks[0]!.answer({ spans: ["late"] })
  await asks[1]!.refuse({ code: "timeout" })
  assert.equal(machine().size, 0)

  record("back", "new span")
  await asks[2]!.answer({ spans: ["late"] })
  await Promise.all(reads)
  assert.equal(machine().size, 0)
  assert.deepEqual(show("back"), { spans: [], error: undefined })
  assert.deepEqual(traces.selected.value!.spans.map(span => span.spanId), ["new span"])

  const again = load("back")
  await asks[3]!.answer({ spans: ["current"] })
  await again
  assert.deepEqual(show("back"), { spans: ["current"], error: undefined })
  const failing = load("back")
  await asks[4]!.refuse({ code: "offline" })
  await failing
  assert.deepEqual(show("back"), { spans: ["current"], error: "offline" })
})

test("a trace opened before its first span arrives keeps the computer's answer, and only the latest such answer stays", async () => {
  const { asks, record, load, show, machine } = linkTraces()
  for (const [i, id] of ["never", "sending"].entries()) {
    const reading = load(id)
    await asks[i]!.answer({ spans: [id] })
    await reading
  }
  assert.deepEqual([...machine().keys()], ["sending"])
  record("sending")
  assert.deepEqual(show("sending"), { spans: ["sending"], error: undefined })
})

test("a recorded trace's answer preserves a pending send's answer", async () => {
  const { asks, record, load, show } = linkTraces()
  record("other")
  const other = load("other")
  const sending = load("sending")
  await asks[1]!.answer({ spans: ["pending"] })
  await sending
  await asks[0]!.answer({ spans: ["other"] })
  await other
  record("sending")
  assert.deepEqual(show("sending").spans, ["pending"])
})

test("eviction invalidates a request made before the first span", async () => {
  const { asks, record, load, show } = linkTraces()
  const sending = load("sending")
  record("sending")
  for (let i = 0; i < 50; i++) record(`t${i}`)
  record("sending", "new span")
  await asks[0]!.refuse({ code: "timeout" })
  await sending
  assert.equal(show("sending").error, undefined)
})

test("pruning a pending retry's answer cannot revive an earlier timeout", async () => {
  const { asks, record, load, show } = linkTraces()
  const slow = load("sending")
  const retry = load("sending")
  await asks[1]!.answer({ spans: ["updated"] })
  await retry
  const other = load("other")
  await asks[2]!.answer({ spans: ["other"] })
  await other
  record("sending")
  await asks[0]!.refuse({ code: "timeout" })
  await slow
  assert.deepEqual(show("sending"), { spans: [], error: undefined })
})

test("a retry discarded behind a newer pending trace still supersedes an earlier timeout", async () => {
  const { asks, record, load, show } = linkTraces()
  const slow = load("sending")
  const retry = load("sending")
  const other = load("other")
  await asks[2]!.answer({ spans: ["other"] })
  await other
  await asks[1]!.answer({ spans: ["updated"] })
  await retry
  record("sending")
  await asks[0]!.refuse({ code: "timeout" })
  await slow
  assert.deepEqual(show("sending"), { spans: [], error: undefined })
})
