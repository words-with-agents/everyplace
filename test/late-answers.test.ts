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
