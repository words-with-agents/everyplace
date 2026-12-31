import { itemBodyLength } from "../shared/doctor.ts"
import { deepStrictEqual, match, strictEqual } from "node:assert"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as serverRenderer from "vue/server-renderer"
import { problemText } from "../app/utils/services.ts"
import * as agentsMod from "../shared/agents.ts"
import { applyWorkspacePoll, type Item, type Machine, type WorkspaceDetail } from "../shared/workspace.ts"

interface FakeNode {
  type: string
  props: Record<string, any>
  children: FakeNode[]
  text?: string
  parent: FakeNode | null
  style?: Record<string, string>
  value?: string
  options?: FakeNode[]
  addEventListener?: () => void
  removeEventListener?: () => void
}

function makeRenderer() {
  const renderer = vue.createRenderer<FakeNode, FakeNode>({
    createElement: type => ({
      type,
      props: {},
      children: [],
      parent: null,
      style: {},
      value: "",
      options: [],
      addEventListener() {},
      removeEventListener() {},
    }),
    createText: text => ({ type: "#text", props: {}, children: [], text, parent: null }),
    createComment: text => ({ type: "#comment", props: {}, children: [], text, parent: null }),
    setText(node, text) { node.text = text },
    setElementText(el, text) { el.text = text; el.children = [] },
    patchProp(el, key, _prev, next) { el.props[key] = next },
    insert(child, parent, anchor) {
      if (child.parent) {
        const idx = child.parent.children.indexOf(child)
        if (idx >= 0) child.parent.children.splice(idx, 1)
      }
      child.parent = parent
      if (anchor) {
        const idx = parent.children.indexOf(anchor)
        if (idx >= 0) parent.children.splice(idx, 0, child)
        else parent.children.push(child)
      } else {
        parent.children.push(child)
      }
    },
    remove(child) {
      if (child.parent) {
        const idx = child.parent.children.indexOf(child)
        if (idx >= 0) child.parent.children.splice(idx, 1)
        child.parent = null
      }
    },
    parentNode: node => node.parent,
    nextSibling(node) {
      if (!node.parent) return null
      const idx = node.parent.children.indexOf(node)
      return idx >= 0 ? node.parent.children[idx + 1] ?? null : null
    },
  })
  return renderer
}

function findAll(node: FakeNode, pred: (n: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (pred(node)) out.push(node)
  for (const child of node.children) findAll(child, pred, out)
  return out
}

function textContent(node: FakeNode): string {
  if (node.type === "#text") return node.text ?? ""
  if (node.type === "#comment") return ""
  return (node.text ?? "") + node.children.map(textContent).join("")
}

function compileSfc(source: string, filename: string, globals: Record<string, unknown>, modules: Record<string, unknown>, ssr = false): any {
  const { descriptor } = parse(source, { filename })
  const script = compileScript(descriptor, {
    id: filename,
    inlineTemplate: true,
    templateOptions: ssr ? { ssr: true } : undefined,
  })
  const vueImports = "import { computed, ref, shallowRef, reactive, watch, watchEffect, toRef, onMounted, useTemplateRef, useId } from \"vue\";\n"
  const { code } = transformSync(`${vueImports}${script.content}`, { loader: "ts", format: "cjs" })
  const mod: { exports: { default?: any } } = { exports: {} }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "vue/server-renderer") return serverRenderer
    if (name in modules) return modules[name]
    return {}
  }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  return mod.exports.default
}

function loadUseAgentTargets(globals: Record<string, unknown>) {
  const source = readFileSync(new URL("../app/composables/useAgentTargets.ts", import.meta.url), "utf8")
  const vueImports = "import { computed, reactive, watch, watchEffect } from \"vue\";\n"
  const { code } = transformSync(`${vueImports}${source}`, { loader: "ts", format: "cjs" })
  const mod: { exports: { useAgentTargets?: any } } = { exports: {} }
  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": { useIntervalFn: () => ({ pause() {}, resume() {} }) },
    "../utils/computer": { online: () => false },
  }
  new Function("require", "module", ...Object.keys(globals), code)(
    (name: string) => modules[name] ?? {},
    mod,
    ...Object.values(globals),
  )
  return mod.exports.useAgentTargets!
}

function makeWorkspace(numSkills: number, numMachines: number, overridesPerMachine: number): WorkspaceDetail {
  const items: Item[] = Array.from({ length: numSkills }, (_, i) => ({
    id: `sk_${i}`,
    kind: "skill",
    name: `skill-${String(i).padStart(4, "0")}`,
    body: `Body ${i}`,
    source: "",
    version: 1,
    updatedAt: 1_766_000_000_000,
    optIn: false,
    targetDefaults: {},
  }))
  const machines: Machine[] = Array.from({ length: numMachines }, (_, m) => ({
    id: `mc_${m}`,
    name: `Machine ${m}`,
    icon: null,
    lastSeen: 1000,
    revision: 10,
    skillsOnly: false,
    skillFiles: true,
    skillTargets: true,
    connectionTargets: true,
    conflict: false,
    diskFree: 50e9,
    memoryFree: 8e9,
    sharesJobs: false,
    jobs: [],
    exclusions: Array.from({ length: overridesPerMachine }, (_, e) => ({
      itemId: `sk_${(m * 17 + e) % numSkills}`,
      agent: agentsMod.skillAgents[e % agentsMod.skillAgents.length]!.id,
    })),
    overrides: Array.from({ length: overridesPerMachine }, (_, e) => ({
      itemId: `sk_${(m * 17 + e) % numSkills}`,
      agent: agentsMod.skillAgents[e % agentsMod.skillAgents.length]!.id,
    })),
  }))
  return {
    id: "ws_1",
    name: "Main",
    importProfile: "default",
    revision: 10,
    agentAccess: "allow",
    agentUsageAccess: "allow",
    shareSessions: false,
    items,
    machines,
  }
}

interface HarnessOptions {
  workspace: WorkspaceDetail
  noun?: "skill" | "connection"
  withLead?: boolean
  inlineRowFns?: boolean
  compact?: boolean
  fetchHandler?: (url: string, opts: any) => Promise<{ revision: number }>
}

function mountMatrix(t: { after: (fn: () => void) => void }, opts: HarnessOptions) {
  const counts = {
    matrixRenders: 0,
    rowRenders: 0,
    rowRendersByKey: new Map<string, number>(),
    checkboxRenders: 0,
    tooltipRenders: 0,
    toasts: [] as any[],
    refreshes: 0,
    fetches: [] as { url: string; opts: any }[],
  }
  const resetCounts = () => {
    counts.matrixRenders = 0
    counts.rowRenders = 0
    counts.rowRendersByKey.clear()
    counts.checkboxRenders = 0
    counts.tooltipRenders = 0
  }

  const scope = vue.ref("")
  const compact = vue.ref(opts.compact ?? false)
  const useAgentTargets = loadUseAgentTargets({
    useToast: () => ({ add: (entry: any) => counts.toasts.push(entry) }),
    problemText,
    useClock: () => vue.ref(1_766_000_000_000),
    $fetch: async (url: string, fetchOpts: any) => {
      counts.fetches.push({ url, opts: fetchOpts })
      if (opts.fetchHandler) return opts.fetchHandler(url, fetchOpts)
      return { revision: ws.value.revision + 1 }
    },
  })

  const rowSrc = readFileSync(new URL("../app/components/everyplace/AgentMatrixRow.vue", import.meta.url), "utf8")
  const RawRow = compileSfc(rowSrc, "AgentMatrixRow.vue", {}, {
    "../../../shared/agents": agentsMod,
  })
  const InstrumentedRow = vue.defineComponent({
    name: "AgentMatrixRow",
    props: RawRow.props,
    setup(props: any, ctx) {
      const renderFn = RawRow.setup(props, ctx)
      return function (this: any, ...args: any[]) {
        counts.rowRenders++
        const k = props.name ?? ""
        counts.rowRendersByKey.set(k, (counts.rowRendersByKey.get(k) ?? 0) + 1)
        return renderFn.apply(this, args)
      }
    },
  })

  const matrixSrc = readFileSync(new URL("../app/components/everyplace/AgentMatrix.vue", import.meta.url), "utf8")
  const RawMatrix = compileSfc(matrixSrc, "AgentMatrix.vue", {
    useAgentTargets,
    useComputerScope: () => scope,
  }, {
    "@vueuse/core": { useMediaQuery: () => compact },
    "../../../shared/agents": agentsMod,
    "./AgentMatrixRow.vue": InstrumentedRow,
    "./ComputerScope.vue": vue.defineComponent({ props: ["workspace"], setup: () => () => vue.h("div", { "data-computer-scope": "1" }) }),
    "./ComputerDevice.vue": vue.defineComponent({ props: ["icon"], setup: () => () => vue.h("span", { "data-device": "1" }) }),
  })
  const InstrumentedMatrix = vue.defineComponent({
    name: "AgentMatrix",
    props: RawMatrix.props,
    emits: RawMatrix.emits,
    setup(props: any, ctx) {
      const renderFn = RawMatrix.setup(props, ctx)
      return function (this: any, ...args: any[]) {
        counts.matrixRenders++
        return renderFn.apply(this, args)
      }
    },
  })

  const FakeUiCheckbox = vue.defineComponent({
    name: "UiCheckbox",
    props: { modelValue: Boolean, indeterminate: Boolean, disabled: Boolean, ariaLabel: String },
    emits: ["update:modelValue"],
    setup(props, { emit }) {
      return () => {
        counts.checkboxRenders++
        return vue.h("input", {
          type: "checkbox",
          checked: props.modelValue,
          indeterminate: props.indeterminate,
          disabled: props.disabled,
          "aria-label": props.ariaLabel,
          onToggle: (next: boolean) => emit("update:modelValue", next),
        })
      }
    },
  })
  const FakeUiTooltip = vue.defineComponent({
    name: "UiTooltip",
    props: { text: String },
    setup(props, { slots }) {
      return () => {
        counts.tooltipRenders++
        return vue.h("span", { "data-tooltip": props.text }, [
          slots.default?.({ trigger: { "data-trigger": "1" } }),
        ])
      }
    },
  })
  const FakeUiIcon = vue.defineComponent({
    name: "UiIcon",
    props: { name: String, ariaLabel: String },
    setup(props) {
      return () => vue.h("i", { "data-icon": props.name, "aria-label": props.ariaLabel })
    },
  })
  const FakeUiButton = vue.defineComponent({
    name: "UiButton",
    props: { label: String, variant: String, size: String },
    emits: ["click"],
    setup(props, { emit }) {
      return () => vue.h("button", { type: "button", "data-variant": props.variant, onClick: () => emit("click") }, props.label)
    },
  })

  const ws = vue.shallowRef(opts.workspace)
  const itemsRef = vue.computed(() => ws.value.items)
  const rows = vue.computed(() => itemsRef.value.map(item => ({ skill: item, items: [item], calls: 3 })))
  const customRows = vue.shallowRef<any[] | null>(null)
  const activeRows = vue.computed(() => customRows.value ?? rows.value)
  const activityOnly = vue.ref(false)
  const slotBadge = vue.shallowRef(new Map<string, string>())

  // Compile an SFC host wrapper so slots carry Vue's real STABLE slot flag (`_: 1`), matching SkillsView / ConnectionsView.
  const hostTemplate = opts.withLead !== false
    ? `<AgentMatrix
        v-model:activity-only="activityOnly"
        :rows="activeRows"
        :workspace="ws"
        :row-key="${opts.inlineRowFns ? 'row => row.key ?? row.skill.id' : 'rowKey'}"
        :row-name="${opts.inlineRowFns ? 'row => row.name ?? row.skill.name' : 'rowName'}"
        noun="${opts.noun ?? 'skill'}"
        row-label="Skill"
        @refresh="onRefresh"
      >
        <template #corner><span>Custom Corner</span></template>
        <template #lead-head><th scope="col">Calls</th></template>
        <template #row-head="{ row }"><span data-row-head="1">{{ row.name ?? row.skill.name }}<em v-if="slotBadge.has(row.key ?? row.skill.id)" data-badge="1">{{ slotBadge.get(row.key ?? row.skill.id) }}</em></span></template>
        <template #lead="{ row }"><td data-lead="1">{{ row.calls }}</td></template>
      </AgentMatrix>`
    : `<AgentMatrix
        v-model:activity-only="activityOnly"
        :rows="activeRows"
        :workspace="ws"
        :row-key="rowKey"
        :row-name="rowName"
        noun="${opts.noun ?? 'connection'}"
        row-label="Connection"
        @refresh="onRefresh"
      >
        <template #row-head="{ row }"><span data-row-head="1">{{ row.name ?? row.skill.name }}</span></template>
      </AgentMatrix>`

  const hostSrc = `<script setup lang="ts">
import AgentMatrix from "./AgentMatrix.vue"
const props = defineProps<{ state: any }>()
const ws = props.state.ws
const activeRows = props.state.activeRows
const activityOnly = props.state.activityOnly
const slotBadge = props.state.slotBadge
const rowKey = (row: any) => row.key ?? row.skill.id
const rowName = (row: any) => row.name ?? row.skill.name
const onRefresh = () => { props.state.onRefresh() }
</script>
<template>${hostTemplate}</template>`

  const Host = compileSfc(hostSrc, "Host.vue", {}, { "./AgentMatrix.vue": InstrumentedMatrix })
  const renderer = makeRenderer()
  const root: FakeNode = { type: "div", props: {}, children: [], parent: null }
  const app = renderer.createApp(Host, {
    state: { ws, activeRows, activityOnly, slotBadge, onRefresh: () => { counts.refreshes++ } },
  })
  app.component("UiCheckbox", FakeUiCheckbox)
  app.component("UiTooltip", FakeUiTooltip)
  app.component("UiIcon", FakeUiIcon)
  app.component("UiButton", FakeUiButton)
  app.mount(root)
  t.after(() => app.unmount())

  return { root, ws, scope, compact, activityOnly, customRows, slotBadge, counts, resetCounts }
}

test("toggling one checkbox re-renders only that row and settles or rolls back cleanly", async t => {
  let resolveFetch!: (val: { revision: number }) => void
  let rejectNext = false
  const { root, counts, resetCounts } = mountMatrix(t, {
    workspace: makeWorkspace(30, 4, 10),
    inlineRowFns: true,
    fetchHandler: () => new Promise((resolve, reject) => {
      if (rejectNext) reject(new Error("network"))
      else resolveFetch = resolve
    }),
  })

  strictEqual(counts.rowRenders, 30)
  resetCounts()

  // Toggle skill-0005 Codex checkbox off -> pending (disabled) state touches ONLY skill-0005.
  const checkboxes = findAll(root, n => n.type === "input" && n.props.type === "checkbox")
  const target = checkboxes.find(n => n.props["aria-label"] === "Codex on all computers: skill-0005")!
  strictEqual(target.props.checked, true)
  strictEqual(target.props.disabled, false)

  target.props.onToggle(false)
  await vue.nextTick()

  strictEqual(counts.matrixRenders, 0, "AgentMatrix itself must not re-render on checkbox click")
  strictEqual(counts.rowRenders, 1, "Only the toggled row must re-render")
  deepStrictEqual([...counts.rowRendersByKey.keys()], ["skill-0005"])
  strictEqual(counts.checkboxRenders, 1, "Only the toggled checkbox must re-render")
  strictEqual(target.props.checked, false)
  strictEqual(target.props.disabled, true)

  // Save resolves with revision 11 -> disabled clears, still only 1 row re-renders.
  resetCounts()
  resolveFetch({ revision: 11 })
  await new Promise(r => setImmediate(r))
  await vue.nextTick()

  strictEqual(counts.matrixRenders, 0)
  strictEqual(counts.rowRenders, 1)
  deepStrictEqual([...counts.rowRendersByKey.keys()], ["skill-0005"])
  strictEqual(target.props.checked, false)
  strictEqual(target.props.disabled, false)
  strictEqual(counts.refreshes, 1)

  // Save failure on skill-0012 -> rolls back checked state and shows error toast, touching only skill-0012.
  rejectNext = true
  resetCounts()
  const target2 = checkboxes.find(n => n.props["aria-label"] === "Claude Code on all computers: skill-0012")!
  target2.props.onToggle(false)
  await new Promise(r => setImmediate(r))
  await vue.nextTick()

  strictEqual(counts.matrixRenders, 0)
  deepStrictEqual([...counts.rowRendersByKey.keys()], ["skill-0012"])
  strictEqual(target2.props.checked, true, "Failed save must revert checkbox to previous state")
  strictEqual(target2.props.disabled, false)
  strictEqual(counts.toasts.length, 1)
  strictEqual(counts.toasts[0].color, "error")
})

test("idle 20s heartbeat polls changing lastSeen and load trigger 0 row and 0 tooltip renders", async t => {
  const { ws, scope, counts, resetCounts } = mountMatrix(t, {
    workspace: makeWorkspace(1000, 20, 250),
    inlineRowFns: true,
  })
  strictEqual(counts.rowRenders, 1000)

  // 1. All computers scope (with inline row-key/row-name arrows matching SkillsView.vue)
  resetCounts()
  for (let p = 0; p < 10; p++) {
    const prev = ws.value
    const next = applyWorkspacePoll(prev, {
      ...prev,
      items: undefined,
      machines: prev.machines.map((m, i) => ({
        ...m,
        lastSeen: i === 0 ? 2000 + p * 20_000 : m.lastSeen,
        load: i === 0 ? { one: 1.5 + p } : m.load,
        exclusions: undefined,
        overrides: undefined,
      })),
    })!
    ws.value = next
    await vue.nextTick()
  }
  strictEqual(counts.rowRenders, 0, "Idle polls must trigger 0 row renders in all-computers view")
  strictEqual(counts.tooltipRenders, 0, "Idle polls must trigger 0 tooltip renders in all-computers view")
  strictEqual(counts.checkboxRenders, 0, "Idle polls must trigger 0 checkbox renders in all-computers view")

  // 2. Single-computer scope (mc_0 selected while mc_0's lastSeen and load change)
  scope.value = "mc_0"
  await vue.nextTick()
  resetCounts()

  for (let p = 0; p < 5; p++) {
    const prev = ws.value
    const next = applyWorkspacePoll(prev, {
      ...prev,
      items: undefined,
      machines: prev.machines.map((m, i) => ({
        ...m,
        lastSeen: i === 0 ? 500_000 + p * 20_000 : m.lastSeen,
        load: i === 0 ? { one: 2.0 + p } : m.load,
        exclusions: undefined,
        overrides: undefined,
      })),
    })!
    ws.value = next
    await vue.nextTick()
  }
  strictEqual(counts.rowRenders, 0, "Idle polls must trigger 0 row renders in single-computer view")
  strictEqual(counts.tooltipRenders, 0, "Idle polls must trigger 0 tooltip renders in single-computer view")
  strictEqual(counts.checkboxRenders, 0, "Idle polls must trigger 0 checkbox renders in single-computer view")

  // 3. Clicking 1 checkbox on the 1,000-row table re-renders only that 1 row.
  resetCounts()
  // Trigger via all-computers scope
  scope.value = ""
  await vue.nextTick()
  resetCounts()
  // Update one machine's override on a single skill -> only that 1 row re-renders!
  const prev = ws.value
  ws.value = {
    ...prev,
    machines: prev.machines.map((m, i) => i === 0
      ? { ...m, overrides: [...m.overrides, { itemId: "sk_999", agent: "codex" }] }
      : m),
  }
  await vue.nextTick()
  strictEqual(counts.rowRenders, 1, "Adding one override must re-render only the 1 affected row")
  deepStrictEqual([...counts.rowRendersByKey.keys()], ["skill-0999"])
})

test("machine exclusions, overrides, name, and sync revision updates reflect immediately", async t => {
  const base = makeWorkspace(10, 2, 0)
  base.machines[0]!.revision = 9
  base.machines[0]!.overrides = [{ itemId: "sk_1", agent: "codex" }]
  base.machines[0]!.exclusions = [{ itemId: "sk_1", agent: "codex" }]

  const { root, ws, scope, counts, resetCounts } = mountMatrix(t, {
    workspace: base,
    inlineRowFns: true,
  })

  // Check initial override tooltip on skill-0001
  const tooltips = () => findAll(root, n => "data-tooltip" in n.props).map(n => n.props["data-tooltip"])
  strictEqual(tooltips().includes("Overridden on Machine 0"), true)

  // Rename Machine 0 -> tooltip text updates for skill-0001 and header button, untouched rows stay unrendered.
  resetCounts()
  ws.value = {
    ...ws.value,
    machines: ws.value.machines.map((m, i) => i === 0 ? { ...m, name: "Studio Mac" } : m),
  }
  await vue.nextTick()
  strictEqual(counts.rowRenders, 1)
  deepStrictEqual([...counts.rowRendersByKey.keys()], ["skill-0001"])
  strictEqual(tooltips().includes("Overridden on Studio Mac"), true)
  strictEqual(tooltips().includes("Studio Mac"), true)

  // Switch to Machine 0 scope: waiting clock icon shown (revision 9 < 10), skill-0001 Codex unchecked + reset button shown.
  scope.value = "mc_0"
  await vue.nextTick()
  const sk1Codex = () => findAll(root, n => n.type === "input" && n.props["aria-label"] === "Codex on Studio Mac: skill-0001")[0]!
  strictEqual(sk1Codex().props.checked, false)
  strictEqual(findAll(root, n => n.props["aria-label"] === "Use default for skill-0001 in Codex").length, 1)
  strictEqual(findAll(root, n => n.props["aria-label"] === "Waiting for sync").length > 0, true)

  // Machine 0 exclusion cleared + revision catches up -> checkbox becomes checked and waiting icons disappear.
  ws.value = {
    ...ws.value,
    machines: ws.value.machines.map((m, i) => i === 0 ? { ...m, revision: 10, exclusions: [], overrides: [] } : m),
  }
  await vue.nextTick()
  strictEqual(sk1Codex().props.checked, true)
  strictEqual(findAll(root, n => n.props["aria-label"] === "Use default for skill-0001 in Codex").length, 0)
  strictEqual(findAll(root, n => n.props["aria-label"] === "Waiting for sync").length, 0)
})

test("scoped slots, empty rows, skillsOnly, unsupported CLI, mixed items, and compact activityOnly match behavior", async t => {
  const base = makeWorkspace(2, 2, 0)
  base.items[0]!.optIn = false
  base.items[1]!.optIn = true
  base.machines[0]!.skillsOnly = true
  base.machines[1]!.connectionTargets = false

  const { root, scope, compact, activityOnly, customRows, slotBadge } = mountMatrix(t, {
    workspace: base,
    noun: "connection",
    withLead: true,
  })

  customRows.value = [
    { key: "empty", name: "Pending App", items: [], calls: 0 },
    { key: "mixed", name: "Mixed App", items: [base.items[0]!, base.items[1]!], calls: 5 },
    { key: "conn", name: "Single Conn", items: [{ ...base.items[0]!, id: "c_1", kind: "connection", name: "Single Conn" }], calls: 2 },
  ]
  await vue.nextTick()

  // Corner, lead-head, row-head, lead slots rendered
  match(textContent(root), /Custom Corner/)
  match(textContent(root), /Calls/)
  strictEqual(findAll(root, n => n.props["data-row-head"] === "1").length, 3)
  strictEqual(findAll(root, n => n.props["data-lead"] === "1").length, 3)

  // Empty row shows em-dash
  match(textContent(root), /—/)

  // Mixed row checkbox is indeterminate
  const mixedBox = findAll(root, n => n.type === "input" && n.props["aria-label"] === "Codex on all computers: Mixed App")[0]!
  strictEqual(mixedBox.props.checked, false)
  strictEqual(mixedBox.props.indeterminate, true)

  // Compact mode with activityOnly hides checkboxes and shows lead cells
  compact.value = true
  activityOnly.value = true
  await vue.nextTick()
  strictEqual(findAll(root, n => n.type === "input" && n.props.type === "checkbox").length, 0)
  strictEqual(findAll(root, n => n.props["data-lead"] === "1").length, 3)

  // Compact mode with activityOnly = false hides lead cells and shows checkboxes
  activityOnly.value = false
  await vue.nextTick()
  strictEqual(findAll(root, n => n.type === "input" && n.props.type === "checkbox").length, 4)
  strictEqual(findAll(root, n => n.props["data-lead"] === "1").length, 0)

  // Desktop mode + skillsOnly machine shows "Skills only" for noun="connection"
  compact.value = false
  scope.value = "mc_0"
  await vue.nextTick()
  match(textContent(root), /Skills only/)

  // Unsupported machine shows "Update CLI"
  scope.value = "mc_1"
  await vue.nextTick()
  match(textContent(root), /Update CLI/)

  // Reactive state read inside #row-head slot updates immediately even when rows prop is unchanged
  slotBadge.value = new Map([["conn", "v2 available"]])
  await vue.nextTick()
  match(textContent(root), /v2 available/)
})

test("AgentMatrix SSR renders identically without errors", async () => {
  const ws = makeWorkspace(3, 2, 1)
  const useAgentTargets = loadUseAgentTargets({
    useToast: () => ({ add() {} }),
    problemText,
    useClock: () => vue.ref(1_766_000_000_000),
    $fetch: async () => ({ revision: 11 }),
  })
  const rowSrc = readFileSync(new URL("../app/components/everyplace/AgentMatrixRow.vue", import.meta.url), "utf8")
  const Row = compileSfc(rowSrc, "AgentMatrixRow.vue", {}, { "../../../shared/agents": agentsMod }, true)
  const matrixSrc = readFileSync(new URL("../app/components/everyplace/AgentMatrix.vue", import.meta.url), "utf8")
  const Matrix = compileSfc(matrixSrc, "AgentMatrix.vue", {
    useAgentTargets,
    useComputerScope: () => vue.ref(""),
  }, {
    "@vueuse/core": { useMediaQuery: () => vue.ref(false) },
    "../../../shared/agents": agentsMod,
    "./AgentMatrixRow.vue": Row,
    "./ComputerScope.vue": { render: () => vue.h("div") },
    "./ComputerDevice.vue": { render: () => vue.h("span") },
  }, true)

  const rows = ws.items.map(skill => ({ skill, items: [skill] }))
  const app = vue.createSSRApp({
    render: () => vue.h(Matrix, {
      rows,
      workspace: ws,
      rowKey: (r: any) => r.skill.id,
      rowName: (r: any) => r.skill.name,
      noun: "skill",
      rowLabel: "Skill",
    }, {
      "row-head": ({ row }: any) => vue.h("span", row.skill.name),
    }),
  })
  app.config.warnHandler = () => {}
  for (const name of ["UiCheckbox", "UiTooltip", "UiIcon", "UiButton"]) {
    app.component(name, { render() { return vue.h("span") } })
  }
  const html = await serverRenderer.renderToString(app)
  match(html, /skill-0000/)
  match(html, /skill-0002/)
  match(html, /<table/)
  match(html, /<tr/)
})

test("SkillsView passes stable rowKey/rowName refs and default name sort matches localeCompare without re-sorting", async t => {
  const skillsSrc = readFileSync(new URL("../app/components/everyplace/SkillsView.vue", import.meta.url), "utf8")
  const captured: Array<{ rowKey: unknown; rowName: unknown; names: string[] }> = []

  const CaptureMatrix = vue.defineComponent({
    name: "AgentMatrix",
    props: ["rows", "workspace", "rowKey", "rowName", "noun", "rowLabel", "sort", "activityOnly"],
    emits: ["update:activityOnly", "refresh"],
    setup(props: any, { slots }) {
      return () => {
        captured.push({
          rowKey: props.rowKey,
          rowName: props.rowName,
          names: (props.rows ?? []).map((r: any) => props.rowName(r)),
        })
        return vue.h("div", { "data-matrix": "1" }, [slots.corner?.()])
      }
    },
  })

  const usageData = vue.shallowRef<any>({ empty: false, hasRows: true, skills: [] })
  const SkillsView = compileSfc(skillsSrc, "SkillsView.vue", {
    useComputerScope: () => vue.ref(""),
    useLazyFetch: () => ({ data: usageData, error: vue.ref(null), refresh: async () => {}, status: vue.ref("success") }),
    defineAsyncComponent: vue.defineAsyncComponent,
    nextTick: vue.nextTick,
  }, {
    "./LoadError.vue": { render: () => null },
    "./AgentMatrix.vue": CaptureMatrix,
    "./CopyPrompt.vue": { render: () => null },
    "./SkillLibraryControls.vue": { render: () => null },
    "./PageHeader.vue": { render: () => null },
    "../../utils/skill-source": { skillSource: () => ({ key: "local", label: "Written here" }) },
    "../../utils/skill-review": { availableUpdates: () => new Map() },
    "../../utils/design-sheet": { isDesign: () => false },
    "../../../shared/design-sheet": { DESIGN_SHEET: "design.md" },
    "../../../shared/doctor": { itemBodyLength, estimateTokens: (len: number) => Math.ceil(len / 4) },
    "../../../shared/skill-fields": { skillFields: () => ({ description: "" }) },
  })

  const rawNames = ["zeta", "Alpha", "beta-2", "beta-10", "éclair", "apple", "delta", "Gamma"]
  const base = makeWorkspace(rawNames.length, 2, 0)
  base.items = rawNames.map((name, i) => ({
    ...base.items[i]!,
    id: `sk_${i}`,
    name,
    body: "x".repeat((i + 1) * 40),
  }))

  const ws = vue.shallowRef(base)
  const renderer = makeRenderer()
  const root: FakeNode = { type: "div", props: {}, children: [], parent: null }
  const app = renderer.createApp({
    render: () => vue.h(SkillsView, { workspace: ws.value, adding: false }),
  })
  app.config.warnHandler = () => {}
  for (const name of ["NuxtLink", "UiTooltip", "UiButton", "UiIcon"]) {
    app.component(name, { render() { return vue.h("span") } })
  }
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  const expectedAsc = [...rawNames].sort((a, b) => a.localeCompare(b))
  const expectedDesc = [...rawNames].sort((a, b) => -a.localeCompare(b))
  strictEqual(captured.length >= 1, true)
  const first = captured[0]!
  deepStrictEqual(first.names, expectedAsc)

  // Updating usage data and polling machines must keep strictly identical rowKey/rowName function refs.
  usageData.value = { empty: false, hasRows: true, skills: [{ name: "Alpha", calls: 9, errors: 0 }] }
  ws.value = { ...ws.value, machines: ws.value.machines.map(m => ({ ...m, lastSeen: m.lastSeen + 20_000 })) }
  await vue.nextTick()
  const afterUpdate = captured.at(-1)!
  strictEqual(afterUpdate.rowKey, first.rowKey, "rowKey function reference must remain stable across renders")
  strictEqual(afterUpdate.rowName, first.rowName, "rowName function reference must remain stable across renders")
  deepStrictEqual(afterUpdate.names, expectedAsc)

  // Clicking the corner "Skill" sort button toggles to descending name order matching localeCompare.
  const sortBtn = findAll(root, n => n.type === "button" && textContent(n).includes("Skill"))[0]!
  sortBtn.props.onClick()
  await vue.nextTick()
  const afterDesc = captured.at(-1)!
  strictEqual(afterDesc.rowKey, first.rowKey)
  strictEqual(afterDesc.rowName, first.rowName)
  deepStrictEqual(afterDesc.names, expectedDesc)

  // Toggling back returns ascending order.
  sortBtn.props.onClick()
  await vue.nextTick()
  deepStrictEqual(captured.at(-1)!.names, expectedAsc)
})
