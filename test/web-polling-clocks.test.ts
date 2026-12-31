import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as computer from "../app/utils/computer.ts"
import * as computerSessions from "../app/utils/computer-sessions.ts"
import * as deliveriesUtil from "../app/utils/deliveries.ts"
import * as diskUtil from "../app/utils/disk.ts"
import * as quotaWindow from "../app/utils/quota-window.ts"
import * as actionPrompt from "../app/utils/action-prompt.ts"
import * as connectedApps from "../app/utils/connected-apps.ts"
import * as linkSessions from "../app/utils/link-sessions.ts"
import * as linkStatus from "../app/utils/link-status.ts"
import * as doctor from "../shared/doctor.ts"
import * as itemRules from "../shared/item-rules.ts"
import * as skillFields from "../shared/skill-fields.ts"
import * as teleproxyShared from "../shared/teleproxy.ts"
import type { Machine, WorkspaceDetail } from "../shared/workspace.ts"
import type { ProxyAccount } from "../shared/teleproxy.ts"
import type { Delivery } from "../app/utils/deliveries.ts"
import type { ComputerSession } from "../app/utils/link-sessions.ts"

const readApp = (rel: string) => readFileSync(new URL(`../app/${rel}`, import.meta.url), "utf8")

interface VNodeStub {
  tag: string
  props: Record<string, unknown>
  children: (VNodeStub | string)[]
  parent: VNodeStub | null
}

function makeRenderer() {
  return vue.createRenderer<VNodeStub, VNodeStub>({
    createElement: (tag) => ({ tag, props: {}, children: [], parent: null }),
    createText: (text) => ({ tag: "#text", props: { text }, children: [], parent: null }),
    createComment: () => ({ tag: "#comment", props: {}, children: [], parent: null }),
    setText(node, text) { node.props.text = text },
    setElementText(el, text) { el.children = text ? [text] : [] },
    patchProp(el, key, _prev, next) { el.props[key] = next },
    insert(child, parent, anchor) {
      if (child.parent) child.parent.children = child.parent.children.filter(c => c !== child)
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, child)
      child.parent = parent
    },
    remove(child) {
      if (child.parent) child.parent.children = child.parent.children.filter(c => c !== child)
      child.parent = null
    },
    parentNode: (node) => node.parent,
    nextSibling: (node) => {
      if (!node.parent) return null
      const i = node.parent.children.indexOf(node)
      const next = i >= 0 ? node.parent.children[i + 1] : null
      return next && typeof next !== "string" ? next : null
    },
  })
}

function collectText(node: VNodeStub | string): string {
  if (typeof node === "string") return node
  if (node.tag === "#text") return typeof node.props.text === "string" ? node.props.text : ""
  return node.children.map(collectText).join("")
}

function makeMachine(id: string, extra: Partial<Machine> = {}): Machine {
  return {
    id,
    name: `Machine ${id}`,
    icon: null,
    lastSeen: 1_000_000,
    revision: 5,
    skillsOnly: false,
    skillFiles: true,
    skillTargets: true,
    connectionTargets: true,
    conflict: false,
    diskFree: 50 * 1024 ** 3,
    memoryFree: 8 * 1024 ** 3,
    sharesJobs: false,
    exclusions: [],
    overrides: [],
    ...extra,
  }
}

function makeWorkspace(extra: Partial<WorkspaceDetail> = {}): WorkspaceDetail {
  return {
    id: "ws-1",
    name: "Personal",
    logo: null,
    personal: true,
    revision: 5,
    primaryMachineId: "m1",
    agentAccess: "off",
    shareSessions: false,
    machines: [makeMachine("m1")],
    items: [],
    modelRules: [],
    ...extra,
  }
}

function compileSfc(rel: string, prelude: string, inlineTemplate = true) {
  const source = readApp(rel)
  const filename = rel.split("/").pop() ?? "Component.vue"
  const descriptor = parse(source, { filename }).descriptor
  const compiled = compileScript(descriptor, { id: filename, inlineTemplate })
  return transformSync(`${prelude}${compiled.content}`, {
    loader: "ts",
    format: "cjs",
    supported: { "dynamic-import": false },
  }).code
}

function mountComponent(
  t: { after: (fn: () => void) => void },
  comp: vue.Component,
  renderFn: () => vue.VNode,
) {
  const root: VNodeStub = { tag: "root", props: {}, children: [], parent: null }
  const renderer = makeRenderer()
  const app = renderer.createApp({ render: renderFn })
  app.config.warnHandler = () => {}
  app.component("UiBadge", { props: ["label"], render() { return vue.h("span", this.label) } })
  app.component("UiButton", { props: ["label"], render() { return vue.h("button", this.label) } })
  app.component("UiIcon", { render() { return vue.h("i") } })
  app.component("UiTooltip", { render() { return this.$slots.default?.({ trigger: {} }) } })
  app.component("UiCopyButton", { props: ["label"], render() { return vue.h("button", this.label) } })
  app.component("UiModal", { props: ["open"], render() { return this.open ? vue.h("div", this.$slots.body?.()) : null } })
  app.component("UiTabs", { render() { return vue.h("div") } })
  app.component("UiCheckbox", { render() { return vue.h("input") } })
  app.component("UiFormField", { render() { return vue.h("div") } })
  app.component("UiInput", { render() { return vue.h("input") } })
  app.component("UiTextarea", { render() { return vue.h("textarea") } })
  app.component("CopyButton", { render() { return vue.h("button") } })
  const vm = app.mount(root)
  t.after(() => app.unmount())
  return { root, vm, app }
}

test("useAgentTargets pauses 2.5s polling while hidden and refreshes once on visible return if pending", async (t) => {
  const source = readApp("composables/useAgentTargets.ts")
  const prelude = `import { computed, reactive, watch, watchEffect } from "vue";\n`
  const { code } = transformSync(`${prelude}${source}`, { loader: "ts", format: "cjs" })

  const visibility = vue.ref<DocumentVisibilityState>("visible")
  let active = false
  let intervalMs = 0
  let intervalCb: (() => void) | null = null
  let refreshes = 0
  const now = vue.ref(new Date(1_000_000))
  const ws = vue.ref(makeWorkspace({
    revision: 6,
    machines: [makeMachine("m1", { revision: 5, lastSeen: 995_000 })],
  }))

  const mod: { exports: { useAgentTargets?: (workspace: () => WorkspaceDetail, refresh: () => void) => unknown } } = { exports: {} }
  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": {
      useDocumentVisibility: () => visibility,
      useIntervalFn(cb: () => void, ms: number) {
        intervalCb = cb
        intervalMs = ms
        return {
          pause() { active = false },
          resume() { active = true },
        }
      },
    },
    "../utils/computer": computer,
  }
  new Function("require", "module", "useToast", "useClock", "$fetch", code)(
    (name: string) => modules[name] ?? {},
    mod,
    () => ({ add() {} }),
    () => now,
    async () => ({ revision: 7 }),
  )

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  scope.run(() => mod.exports.useAgentTargets!(() => ws.value, () => { refreshes++ }))
  await vue.nextTick()

  assert.equal(intervalMs, 2500)
  assert.equal(active, true, "polls while visible and a machine is online + behind")
  assert.equal(refreshes, 0)

  // Hiding the tab pauses polling immediately.
  visibility.value = "hidden"
  await vue.nextTick()
  assert.equal(active, false, "pauses interval when tab is hidden")

  // Even if >2 min pass while hidden (so stale lastSeen would look offline), returning triggers one immediate refresh.
  now.value = new Date(1_300_000)
  await vue.nextTick()
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(refreshes, 1, "triggers one immediate refresh when returning to visible while stale/pending")

  // Once the refresh lands and machines catch up, hiding and returning triggers no extra refresh.
  ws.value = makeWorkspace({
    revision: 6,
    machines: [makeMachine("m1", { revision: 6, lastSeen: 1_300_000 })],
  })
  await vue.nextTick()
  assert.equal(active, false, "stops polling once synced")

  visibility.value = "hidden"
  await vue.nextTick()
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(refreshes, 1, "no redundant refresh on visibility return when already synced")
  assert.ok(intervalCb)
})

test("useConnectedApps pauses 30s polling while hidden and refreshes on visible return only when stale", async (t) => {
  const source = readApp("composables/useConnectedApps.ts")
  const { code } = transformSync(source, { loader: "ts", format: "cjs" })

  const visibility = vue.ref<DocumentVisibilityState>("visible")
  let nowMs = 10_000_000
  const origDateNow = Date.now
  Date.now = () => nowMs
  t.after(() => { Date.now = origDateNow })

  let polling = false
  let intervalMs = 0
  let requestCount = 0
  const machine = vue.ref({ id: "m1", label: "Mac", scopes: ["read", "drop"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0 })

  const mod: { exports: { useConnectedApps?: (m: () => typeof machine.value) => unknown } } = { exports: {} }
  const modules: Record<string, unknown> = {
    "../utils/connected-apps": connectedApps,
    "../utils/link-status": linkStatus,
    "@vueuse/core": {
      useDocumentVisibility: () => visibility,
      useIntervalFn(_cb: () => void, ms: number) {
        intervalMs = ms
        return {
          pause() { polling = false },
          resume() { polling = true },
        }
      },
    },
  }
  new Function("require", "module", "ref", "shallowRef", "computed", "watch", "useLinkMachines", code)(
    (name: string) => modules[name] ?? {},
    mod,
    vue.ref,
    vue.shallowRef,
    vue.computed,
    vue.watch,
    () => ({
      async request() {
        requestCount++
        return { result: { apps: [] }, traceId: "t1" }
      },
    }),
  )

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  scope.run(() => mod.exports.useConnectedApps!(() => machine.value))
  await vue.nextTick()

  assert.equal(intervalMs, 30_000)
  assert.equal(polling, true)
  assert.equal(requestCount, 1)

  // Hiding pauses polling; returning within 30s resumes without an extra RPC.
  visibility.value = "hidden"
  await vue.nextTick()
  assert.equal(polling, false)

  nowMs += 10_000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(polling, true)
  assert.equal(requestCount, 1, "fresh within 30s does not force an extra fetch on visible return")

  // Hiding and returning after >= 30s triggers one immediate refresh.
  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 30_000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(polling, true)
  assert.equal(requestCount, 2, "stale after 30s refreshes immediately on visible return")

  // Reconnecting while hidden defers the fetch until the tab becomes visible.
  visibility.value = "hidden"
  await vue.nextTick()
  machine.value = { ...machine.value, status: { state: "backoff" } }
  await vue.nextTick()
  machine.value = { ...machine.value, status: { state: "open" } }
  await vue.nextTick()
  assert.equal(requestCount, 2, "does not fetch while hidden")
  nowMs += 1_000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(requestCount, 3, "fetches immediately on visible return after reconnect while hidden")
})

test("PairModal pauses its 3s refresh interval when hidden and refreshes once on visible return", async (t) => {
  const code = compileSfc(
    "components/everyplace/PairModal.vue",
    `import { computed, ref, shallowRef, watch } from "vue";\n`,
  )
  const visibility = vue.ref<DocumentVisibilityState>("visible")
  let polling = false
  let intervalMs = 0
  let refreshEmits = 0

  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const stub = { render: () => null }
  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": {
      useDocumentVisibility: () => visibility,
      useIntervalFn(_cb: () => void, ms: number) {
        intervalMs = ms
        return {
          pause() { polling = false },
          resume() { polling = true },
        }
      },
    },
    "../../utils/action-prompt": actionPrompt,
    "./CopyPrompt.vue": stub,
  }
  new Function("require", "module", "useToast", "useRequestURL", "useClock", "useRuntimeConfig", code)(
    (name: string) => modules[name] ?? stub,
    mod,
    () => ({ add() {} }),
    () => ({ origin: "https://everyplace.dev" }),
    () => vue.ref(new Date(1_000_000)),
    () => ({ public: { everyplaceCliArchive: "" } }),
  )

  const open = vue.ref(true)
  const ws = vue.ref(makeWorkspace())
  mountComponent(t, mod.exports.default!, () => vue.h(mod.exports.default!, {
    open: open.value,
    workspace: ws.value,
    onRefresh: () => { refreshEmits++ },
  }))
  await vue.nextTick()

  assert.equal(intervalMs, 3000)
  assert.equal(polling, true)
  assert.equal(refreshEmits, 0)

  visibility.value = "hidden"
  await vue.nextTick()
  assert.equal(polling, false, "pauses 3s interval while hidden")

  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(polling, true, "resumes 3s interval when visible")
  assert.equal(refreshEmits, 1, "emits one immediate refresh when returning to visible")

  open.value = false
  await vue.nextTick()
  assert.equal(polling, false, "pauses when modal closes")

  visibility.value = "hidden"
  await vue.nextTick()
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(polling, false)
  assert.equal(refreshEmits, 1, "no refresh emitted while closed")
})

test("MachineStatus, TailscalePeers, TeleproxySettings, and ItemEditor drop unpaused useTimeAgo timers", async (t) => {
  for (const file of [
    "components/everyplace/MachineStatus.vue",
    "components/everyplace/TailscalePeers.vue",
    "components/everyplace/TeleproxySettings.vue",
    "components/everyplace/ItemEditor.vue",
  ]) {
    const src = readApp(file)
    assert.equal(src.includes("useTimeAgo"), false, `${file} must not use unpaused useTimeAgo`)
    assert.equal(src.includes("formatTimeAgo"), true, `${file} must use formatTimeAgo`)
  }

  // Mounting 50 MachineStatus instances shares one clock bucket and spawns zero useTimeAgo timers.
  const msCode = compileSfc("components/everyplace/MachineStatus.vue", `import { computed } from "vue";\n`)
  let clockCalls = 0
  const sharedNow = vue.ref(new Date(1_000_000))
  const msMod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", "useClock", msCode)(
    (name: string) => name === "vue" ? vue : name === "@vueuse/core" ? { formatTimeAgo: (d: Date, _o: unknown, now: Date) => `${Math.round((now.getTime() - d.getTime()) / 60_000)}m ago` } : name === "../../utils/computer" ? computer : {},
    msMod,
    (ms: number) => {
      assert.equal(ms, 15_000)
      clockCalls++
      return sharedNow
    },
  )
  const machines50 = Array.from({ length: 50 }, (_, i) => makeMachine(`m${i}`, { lastSeen: i % 2 === 0 ? 990_000 : 700_000 }))
  const { root } = mountComponent(t, msMod.exports.default!, () => vue.h("div", machines50.map(m => vue.h(msMod.exports.default!, { machine: m, revision: 5 }))))
  await vue.nextTick()
  assert.equal(clockCalls, 50)
  const text = collectText(root)
  assert.ok(text.includes("Online"))
  assert.ok(text.includes("Seen 5m ago"))

  // ItemEditor subscribes to useClock ONLY while on the Source tab of an existing item.
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: {}, configurable: true })
  t.after(() => {
    if (origWindow) Object.defineProperty(globalThis, "window", origWindow)
    else Reflect.deleteProperty(globalThis, "window")
  })
  const editorCode = compileSfc(
    "components/everyplace/ItemEditor.vue",
    `import { ref, shallowRef, useTemplateRef, computed, watch, onMounted, onBeforeUnmount } from "vue";\n`,
  )
  let editorActiveClocks = 0
  let editorClockSubscriptions = 0
  const editorNow = vue.ref(new Date(2_000_000))
  const editorMod: { exports: { default?: vue.Component } } = { exports: {} }
  const stub = { render: () => null }
  const editorModules: Record<string, unknown> = {
    vue,
    "@vueuse/core": {
      useEventListener() {},
      formatTimeAgo: (d: Date, _o: unknown, now: Date) => `${Math.round((now.getTime() - d.getTime()) / 60_000)}m ago`,
    },
    "../../../shared/item-rules": itemRules,
    "../../../shared/skill-fields": skillFields,
    "../../utils/skill-import": {},
  }
  new Function("require", "module", "useToast", "useRouter", "useClock", "$fetch", editorCode)(
    (name: string) => editorModules[name] ?? (name.endsWith(".vue") ? stub : {}),
    editorMod,
    () => ({ add() {} }),
    () => ({ beforeEach: () => () => {} }),
    (ms: number) => {
      assert.equal(ms, 15_000)
      editorClockSubscriptions++
      editorActiveClocks++
      vue.onScopeDispose(() => { editorActiveClocks-- })
      return editorNow
    },
    async () => ({}),
  )
  const item = { id: "sk_1", kind: "skill" as const, name: "demo", body: "---\nname: demo\ndescription: Demo\n---\n\nHi", source: "local", version: 1, updatedAt: 1_700_000, optIn: false }
  const { root: editorRoot } = mountComponent(t, editorMod.exports.default!, () => vue.h(editorMod.exports.default!, { item, workspace: makeWorkspace() }))
  await vue.nextTick()
  assert.equal(editorClockSubscriptions, 0, "mounting ItemEditor on default computers tab does not subscribe to useClock")
  assert.equal(editorActiveClocks, 0)

  // Find the Source tab button and click it.
  const findButtons = (node: VNodeStub | string): VNodeStub[] => {
    if (typeof node === "string") return []
    const here = node.tag === "button" ? [node] : []
    return [...here, ...node.children.flatMap(findButtons)]
  }
  const sourceBtn = findButtons(editorRoot).find(btn => collectText(btn).trim() === "Source")
  assert.ok(sourceBtn, "Source tab button exists")
  const onClickSource = sourceBtn.props.onClick
  assert.equal(typeof onClickSource, "function")
  if (typeof onClickSource === "function") onClickSource()
  await vue.nextTick()
  assert.equal(editorClockSubscriptions, 1, "switching to Source tab subscribes to useClock(15_000)")
  assert.equal(editorActiveClocks, 1)
  assert.ok(collectText(editorRoot).includes("published 5m ago"))

  // Switching back to Edit releases the clock scope immediately.
  const editBtn = findButtons(editorRoot).find(btn => collectText(btn).trim() === "Edit")
  assert.ok(editBtn)
  const onClickEdit = editBtn.props.onClick
  if (typeof onClickEdit === "function") onClickEdit()
  await vue.nextTick()
  assert.equal(editorActiveClocks, 0, "leaving Source tab disposes the clock subscription")
})

test("HomeView buckets quotaForecast at 5 min, matches runningByMachine parity, and keeps diagnosticAttention stable across 15s ticks", async (t) => {
  const code = compileSfc(
    "components/everyplace/HomeView.vue",
    `import { computed, defineAsyncComponent, ref, watch } from "vue";\n`,
    false,
  )
  let forecastCalls = 0
  const trackedQuotaWindow = {
    ...quotaWindow,
    quotaForecast(limits: readonly quotaWindow.Limit[], at: number) {
      forecastCalls++
      return quotaWindow.quotaForecast(limits, at)
    },
  }
  const baseTime = 1_766_000_100_000 // exact multiple of 300_000
  const clock15 = vue.ref(new Date(baseTime))
  const sessions = vue.ref<ComputerSession[]>([
    { id: "s1", machineId: "m1", agent: "claude", status: "running", title: "Work 1", project: "p1", startedAt: baseTime, updatedAt: baseTime },
    { id: "s2", machineId: "m1", agent: "codex", status: "running", title: "Work 2", project: "p1", startedAt: baseTime, updatedAt: baseTime },
    { id: "s3", machineId: "m2", agent: "claude", status: "waiting", title: "Need input", project: "p2", startedAt: baseTime, updatedAt: baseTime },
  ])
  const links = vue.ref(new Map<string, "live" | "offline" | "unpaired">([["m1", "live"], ["m2", "live"]]))
  const accountsData: ProxyAccount[] = [
    {
      id: "a1", name: "Claude 1", provider: "claude", state: "ready",
      week: { left: 60, renews: baseTime + 315_000 },
      models: [], updatedAt: baseTime,
    },
  ]
  const teleproxyData = vue.ref<{ report?: { machineId: string; accounts: ProxyAccount[] } }>({
    report: { machineId: "m1", accounts: accountsData },
  })

  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const stub = { render: () => null }
  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": { formatTimeAgo: () => "", useIntervalFn() {}, useEventListener() {} },
    "../../../shared/doctor": doctor,
    "../../utils/computer": computer,
    "../../utils/computer-sessions": computerSessions,
    "../../utils/quota-window": trackedQuotaWindow,
    "../../../shared/teleproxy": teleproxyShared,
    "../../../shared/teleproxy-quota": teleproxyShared,
  }
  new Function(
    "require", "module", "useRuntimeConfig", "useClock", "useComputerScope", "useComputerSessions", "useLazyFetch",
    code,
  )(
    (name: string) => modules[name] ?? (name.endsWith(".vue") ? stub : {}),
    mod,
    () => ({ public: { everyplaceBuilt: 0 } }),
    () => clock15,
    () => vue.ref(""),
    () => ({ sessions, links }),
    () => ({ data: teleproxyData, refresh: async () => {} }),
  )

  const ws = vue.ref(makeWorkspace({
    revision: 5,
    primaryMachineId: "m1",
    machines: [
      makeMachine("m1", { name: "Studio", lastSeen: baseTime, revision: 5 }),
      makeMachine("m2", { name: "Laptop", lastSeen: baseTime, revision: 5, diskFree: 5 * 1024 ** 3 }),
    ],
  }))
  const Comp = mod.exports.default!
  // Expose setup bindings via a wrapper that inspects the component instance setupState.
  let setupState: Record<string, unknown> = {}
  const Wrapped: vue.Component = {
    setup() {
      const child = vue.ref<{ $?: { setupState?: Record<string, unknown> } } | null>(null)
      vue.onMounted(() => { setupState = child.value?.$?.setupState ?? {} })
      return () => vue.h(Comp, { ref: child, workspace: ws.value, views: ["home", "teleproxy"] })
    },
  }
  mountComponent(t, Wrapped, () => vue.h(Wrapped))
  await vue.nextTick()

  // Read reactive bindings to evaluate them.
  const readGroups = () => setupState.groups
  const readComputers = () => setupState.computers
  const readDiag = () => setupState.diagnosticAttention
  const readAttention = () => setupState.attention

  assert.ok(Array.isArray(readGroups()))
  assert.equal(forecastCalls, 1)

  const initialComputers = readComputers()
  assert.ok(Array.isArray(initialComputers))
  assert.deepEqual(
    initialComputers.map((c: { machine: Machine; running: number }) => [c.machine.id, c.running]),
    [["m1", 2], ["m2", 0]],
  )
  const initialAttention = readAttention()
  assert.ok(Array.isArray(initialAttention))
  assert.equal(initialAttention[0].detail, "Claude Code needs input · Laptop")

  // Advance 19 ticks of 15s (285s, still inside the same 5-minute forecast bucket).
  // Keep lastSeen within 120s only for first 7 ticks: set lastSeen to baseTime + 285_000? Better: test 7 ticks where online doesn't flip!
  ws.value = makeWorkspace({
    revision: 5,
    primaryMachineId: "m1",
    machines: [
      makeMachine("m1", { name: "Studio", lastSeen: baseTime + 200_000, revision: 5 }),
      makeMachine("m2", { name: "Laptop", lastSeen: baseTime + 200_000, revision: 5, diskFree: 5 * 1024 ** 3 }),
    ],
  })
  await vue.nextTick()
  const stableComputers = readComputers()
  const stableDiag = readDiag()

  for (let i = 1; i <= 19; i++) {
    clock15.value = new Date(baseTime + i * 15_000)
    await vue.nextTick()
    assert.equal(readComputers(), stableComputers, `computers ref stays stable on tick ${i}`)
    assert.equal(readDiag(), stableDiag, `diagnosticAttention ref stays stable on tick ${i}`)
    void readGroups()
  }
  assert.equal(forecastCalls, 1, "19 ticks within one 5-min bucket must not re-run quotaForecast")

  // Crossing the 5-minute boundary recomputes quotaForecast exactly once with bucketed timestamp parity.
  clock15.value = new Date(baseTime + 300_000)
  await vue.nextTick()
  const nextGroups = readGroups()
  assert.equal(forecastCalls, 2, "crossing 5-min boundary recomputes quotaForecast once")
  assert.ok(Array.isArray(nextGroups) && nextGroups.length === 1)
  const expectedRow = quotaWindow.weeklyQuota(accountsData[0]!, baseTime + 300_000)
  assert.equal(nextGroups[0].rows[0].message, expectedRow.message)
  clock15.value = new Date(baseTime + 315_000)
  const expired = readGroups()
  assert.ok(Array.isArray(expired))
  assert.equal(expired[0].rows[0].message, "Updating")
})

test("ComputerStorage cleanup has 0 rebuilds across 20 clock ticks and preserves exact sort order", async (t) => {
  const code = compileSfc(
    "components/everyplace/ComputerStorage.vue",
    `import { computed, ref, watch } from "vue";\n`,
    false,
  )
  const baseTime = 1_766_000_000_000
  const clock15 = vue.ref(new Date(baseTime))
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const stub = { render: () => null }
  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": { formatTimeAgo: () => "1m ago" },
    "../../../shared/doctor": doctor,
    "../../utils/computer": computer,
    "../../utils/disk": diskUtil,
  }
  new Function("require", "module", "useClock", "useComputerColor", code)(
    (name: string) => modules[name] ?? (name.endsWith(".vue") ? stub : {}),
    mod,
    () => clock15,
    () => () => "#888",
  )

  const machines = vue.ref<Machine[]>([
    makeMachine("m1", {
      name: "Studio",
      lastSeen: baseTime,
      diskFree: 20 * 1024 ** 3,
      doctor: {
        id: "d1",
        requestedAt: baseTime,
        result: {
          completedAt: baseTime,
          changed: 0,
          disk: {
            total: 100 * 1024 ** 3,
            atLeast: 5 * 1024 ** 3,
            atMost: 5 * 1024 ** 3,
            complete: true,
            categories: [
              { source: "pnpm", atLeast: 2 * 1024 ** 3, atMost: 2 * 1024 ** 3 },
              { source: "docker", atLeast: 3 * 1024 ** 3, atMost: 3 * 1024 ** 3 },
            ],
          },
        },
      },
    }),
    makeMachine("m2", {
      name: "Laptop",
      lastSeen: baseTime,
      diskFree: 40 * 1024 ** 3,
      doctor: {
        id: "d2",
        requestedAt: baseTime,
        result: {
          completedAt: baseTime,
          changed: 0,
          disk: {
            total: 100 * 1024 ** 3,
            atLeast: 4 * 1024 ** 3,
            atMost: 4 * 1024 ** 3,
            complete: true,
            categories: [
              { source: "cargo", atLeast: 4 * 1024 ** 3, atMost: 4 * 1024 ** 3 },
            ],
          },
        },
      },
    }),
  ])

  const Comp = mod.exports.default!
  let setupState: Record<string, unknown> = {}
  const Wrapped: vue.Component = {
    setup() {
      const child = vue.ref<{ $?: { setupState?: Record<string, unknown> } } | null>(null)
      vue.onMounted(() => { setupState = child.value?.$?.setupState ?? {} })
      return () => vue.h(Comp, { ref: child, machines: machines.value })
    },
  }
  mountComponent(t, Wrapped, () => vue.h(Wrapped))
  await vue.nextTick()

  const initialCleanup = setupState.cleanup
  assert.ok(Array.isArray(initialCleanup))
  assert.deepEqual(
    initialCleanup.map((item: { id: string; size: number }) => [item.id, item.size]),
    [
      ["m2:cargo", 4 * 1024 ** 3],
      ["m1:docker", 3 * 1024 ** 3],
      ["m1:pnpm", 2 * 1024 ** 3],
    ],
  )

  let cleanupWatcherFires = 0
  const stop = vue.watch(() => setupState.cleanup, () => { cleanupWatcherFires++ })
  t.after(stop)

  // Advance 20 ticks of 15s (5 minutes — machines even flip from online to offline at tick 8!).
  for (let i = 1; i <= 20; i++) {
    clock15.value = new Date(baseTime + i * 15_000)
    await vue.nextTick()
    assert.equal(setupState.cleanup, initialCleanup, `cleanup ref must not rebuild on tick ${i}`)
  }
  assert.equal(cleanupWatcherFires, 0, "cleanup watcher must fire 0 times across 20 clock ticks")
})

test("WebhooksView pre-groups top-5 deliveries per webhook in exact order without recomputing on 30s ticks", async (t) => {
  const code = compileSfc(
    "components/everyplace/WebhooksView.vue",
    `import { computed, reactive, ref } from "vue";\n`,
    false,
  )
  const clock30 = vue.ref(new Date(1_766_000_000_000))
  const deliveries: Delivery[] = [
    ...Array.from({ length: 8 }, (_, i) => ({ id: `d-a-${i}`, webhookId: "h1", status: "ok", at: 1_766_000_000_000 - i * 1000, detail: `A${i}` })),
    ...Array.from({ length: 3 }, (_, i) => ({ id: `d-b-${i}`, webhookId: "h2", status: "failed", at: 1_766_000_000_000 - i * 1000, detail: `B${i}` })),
  ]
  const fetchData = vue.ref({
    webhooks: [
      { id: "h1", name: "Hook 1", enabled: true, provider: "claude", model: "sonnet", project: "p", machineId: "m1", anyComputer: false, maxPerHour: 10, signature: null },
      { id: "h2", name: "Hook 2", enabled: true, provider: "claude", model: "sonnet", project: "p", machineId: null, anyComputer: true, maxPerHour: 10, signature: null },
      { id: "h3", name: "Hook 3", enabled: true, provider: "claude", model: "sonnet", project: "p", machineId: null, anyComputer: true, maxPerHour: 10, signature: null },
    ],
    deliveries,
  })

  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const stub = { render: () => null }
  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": { formatTimeAgo: () => "1m ago" },
    "../../utils/deliveries": deliveriesUtil,
  }
  new Function("require", "module", "useFetch", "useToast", "useClock", "$fetch", code)(
    (name: string) => modules[name] ?? (name.endsWith(".vue") ? stub : {}),
    mod,
    async () => ({ data: fetchData, error: vue.ref(null), status: vue.ref("success"), refresh: async () => {} }),
    () => ({ add() {} }),
    () => clock30,
    async () => ({}),
  )

  const Comp = mod.exports.default!
  const child = vue.ref<{ $?: { setupState?: Record<string, unknown> } } | null>(null)
  const Wrapped: vue.Component = {
    setup() {
      return () => vue.h(vue.Suspense, null, { default: () => vue.h(Comp, { ref: child, workspace: makeWorkspace() }) })
    },
  }
  mountComponent(t, Wrapped, () => vue.h(Wrapped))
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  const setupState = child.value?.$?.setupState ?? {}

  const recent = setupState.recent
  assert.equal(typeof recent, "function")
  if (typeof recent === "function") {
    assert.deepEqual(recent("h1").map((d: Delivery) => d.id), ["d-a-0", "d-a-1", "d-a-2", "d-a-3", "d-a-4"])
    assert.deepEqual(recent("h2").map((d: Delivery) => d.id), ["d-b-0", "d-b-1", "d-b-2"])
    assert.deepEqual(recent("h3"), [])
  }

  const initialMap = setupState.recentByHook
  assert.ok(initialMap instanceof Map)
  for (let i = 1; i <= 10; i++) {
    clock30.value = new Date(1_766_000_000_000 + i * 30_000)
    await vue.nextTick()
    assert.equal(setupState.recentByHook, initialMap, `recentByHook Map must stay stable on 30s tick ${i}`)
  }
})

test("ComputerActions validates the selected kind only after all older actions arrive", async (t) => {
  const code = compileSfc("components/everyplace/ComputerActions.vue", 'import { computed, nextTick, ref, useTemplateRef, watch } from "vue";\n', false)
  const page = (kind: string, count: number) => ({
    answer: { computers: ["m1"], actions: Array.from({ length: count }, (_, i) => ({ id: kind + i, kind, at: i })) },
  })
  const live = vue.ref([page("park", 50)])
  const status = vue.ref("success")
  const refresh = () => {
    status.value = "pending"
    live.value = []
  }
  interface State {
    kind: vue.Ref<string>
    limit: vue.Ref<number>
    matches: vue.ComputedRef<unknown[]>
    showOlder: () => void
  }
  const mod = { exports: {} as { default: { setup: (props: { workspace: WorkspaceDetail }, context: object) => State } } }
  new Function("require", "module", "useLinkRead", code)(
    (name: string) => name === "vue" ? vue : name === "../../utils/link-sessions" ? linkSessions : {},
    mod,
    () => ({ live, status, refresh }),
  )
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => mod.exports.default.setup({ workspace: makeWorkspace() }, { expose() {} }))!
  state.kind.value = "park"
  state.showOlder()
  await vue.nextTick()
  assert.equal(state.limit.value, 100)
  assert.equal(state.kind.value, "park")
  live.value = [page("revive", 10)]
  await vue.nextTick()
  assert.equal(state.kind.value, "park")
  live.value.push(page("park", 90))
  status.value = "success"
  await vue.nextTick()
  assert.equal(state.matches.value.length, 90)

  state.showOlder()
  live.value = [page("revive", 10)]
  await vue.nextTick()
  status.value = "success"
  await vue.nextTick()
  assert.equal(state.kind.value, "")
})
