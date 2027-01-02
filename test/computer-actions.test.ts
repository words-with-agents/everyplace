import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as linkSessions from "../app/utils/link-sessions.ts"

const HOUR = 3_600_000
const BASE_NOW = Date.parse("2026-12-26T14:00:00Z")

function compileClientSfc(
  filename: string,
  globals: Record<string, unknown>,
  modules: Record<string, unknown>,
): vue.Component {
  const source = readFileSync(new URL(`../app/components/everyplace/${filename}`, import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename }).descriptor, { id: filename, inlineTemplate: true })
  const { code } = transformSync(
    `import { computed, nextTick, ref, useTemplateRef, watch } from "vue";\n${script.content}`,
    { loader: "ts", format: "cjs" },
  )
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (name: string) => name === "vue" ? vue : modules[name] ?? { render: () => null }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  const comp = mod.exports.default
  if (!comp) throw new Error(`failed to compile ${filename}`)
  return comp
}

interface MockNode {
  tag?: string
  text?: string
  props?: Record<string, unknown>
  options?: unknown[]
  addEventListener?: () => void
  removeEventListener?: () => void
  parent: MockNode | null
  children: MockNode[]
}

function createMockRenderer() {
  const root: MockNode = { tag: "root", parent: null, children: [] }
  const removeNode = (child: MockNode) => {
    if (!child.parent) return
    const idx = child.parent.children.indexOf(child)
    if (idx >= 0) child.parent.children.splice(idx, 1)
    child.parent = null
  }
  const renderer = vue.createRenderer<MockNode, MockNode>({
    createElement: (tag: string) => ({ tag, props: {}, options: [], addEventListener() {}, removeEventListener() {}, parent: null, children: [] }),
    createText: (text: string) => ({ text, parent: null, children: [] }),
    createComment: () => ({ parent: null, children: [] }),
    setText(node, text) { node.text = text },
    setElementText(node, text) { node.children = [{ text, parent: node, children: [] }] },
    patchProp(el, key, _prev, next) {
      if (el.props) el.props[key] = next
    },
    insert(child, parent, anchor) {
      removeNode(child)
      child.parent = parent
      const idx = anchor ? parent.children.indexOf(anchor) : -1
      if (idx >= 0) parent.children.splice(idx, 0, child)
      else parent.children.push(child)
    },
    remove: removeNode,
    parentNode: node => node.parent,
    nextSibling: node => {
      const siblings = node.parent?.children
      if (!siblings) return null
      const idx = siblings.indexOf(node)
      return idx >= 0 ? siblings[idx + 1] ?? null : null
    },
  })
  return { root, renderer }
}

function collectText(node: MockNode): string {
  if (node.text !== undefined) return node.text
  return node.children.map(collectText).join("")
}

test("ComputerActions does not re-render its action list on 30s clock ticks while ActionChart still updates", async (t) => {
  const clock = vue.shallowRef(new Date(BASE_NOW))
  const machines = Array.from({ length: 5 }, (_, i) => ({ id: `mc_${i}`, name: `Computer ${i}` }))
  let subjectReads = 0
  const rawActions: Omit<linkSessions.ComputerAction, "machineId">[] = Array.from({ length: 100 }, (_, i) => ({
    id: `act_${i}`,
    at: BASE_NOW - (i % 24) * HOUR - 30_000,
    kind: "revive",
    actor: "recovery",
    subjectKind: "session",
    subject: `abcdef1234567890_${i}`,
    outcome: i % 5 === 0 ? "failed" : "ok",
    cause: "quota",
    project: `proj-${i % 10}`,
  }))

  const live = vue.shallowRef([{
    answer: {
      computers: machines.map(m => m.id),
      actions: rawActions,
      more: false,
      checkedAt: BASE_NOW,
    },
  }])
  const links = vue.shallowRef(new Map(machines.map(m => [m.id, "live"])))
  const loaded = vue.ref(true)

  const trackedLinkSessions = {
    ...linkSessions,
    mergeActions(parts: readonly linkSessions.ComputerAction[][]) {
      return linkSessions.mergeActions(parts).map(row => {
        const value = row.subject
        return Object.defineProperty({ ...row }, "subject", {
          enumerable: true,
          get() {
            subjectReads++
            return value
          },
        })
      })
    },
  }

  const ActionChart = compileClientSfc("ActionChart.vue", {
    useClock: () => clock,
  }, {})
  const ComputerActions = compileClientSfc("ComputerActions.vue", {
    useClock: () => clock,
    useLinkRead: () => ({ live, links, loaded, status: vue.ref("success"), refresh: async () => {} }),
  }, {
    "../../utils/link-sessions": trackedLinkSessions,
    "./ActionChart.vue": ActionChart,
    "./ComputerLinkNote.vue": { render: () => null },
  })

  const { root, renderer } = createMockRenderer()
  const app = renderer.createApp({
    render: () => vue.h(ComputerActions, { workspace: { id: "w1", name: "Main", machines } }),
  })
  app.config.warnHandler = () => {}
  app.component("UiIcon", { render: () => null })
  app.component("UiButton", { render: () => null })
  app.mount(root)
  t.after(() => app.unmount())

  // Wait for initial render; the list shows the first 50 of 500 rows (5 machines x 100 actions).
  const initialReads = subjectReads
  assert.ok(initialReads >= 50, `expected initial list render to read subjects, got ${initialReads}`)

  // Tick the 30s clock 10 times (5 minutes). ComputerActions list must not re-render!
  for (let tick = 1; tick <= 10; tick++) {
    clock.value = new Date(BASE_NOW + tick * 30_000)
    await vue.nextTick()
  }
  assert.equal(
    subjectReads,
    initialReads,
    `ComputerActions re-rendered its list on 30s ticks (${subjectReads - initialReads} extra subject reads)`,
  )

  // Advance clock by 25 hours so all actions age out of the 24h window in ActionChart.
  clock.value = new Date(BASE_NOW + 25 * HOUR)
  await vue.nextTick()
  assert.equal(subjectReads, initialReads, "ComputerActions list must still not re-render on clock advance")
  assert.match(collectText(root), /No completed actions/, "ActionChart must update its 24h summary when clock advances")
})

test("ActionChart honors explicit :now prop override without needing useClock", async (t) => {
  const ActionChart = compileClientSfc("ActionChart.vue", {}, {})
  const nowProp = vue.ref(BASE_NOW)
  const rows: linkSessions.ComputerAction[] = [
    { machineId: "mc_0", id: "a1", at: BASE_NOW - 10_000, kind: "revive", actor: "recovery", subjectKind: "session", subject: "12345678", outcome: "ok" },
    { machineId: "mc_0", id: "a2", at: BASE_NOW - 20_000, kind: "revive", actor: "recovery", subjectKind: "session", subject: "87654321", outcome: "failed" },
  ]
  const { root, renderer } = createMockRenderer()
  const app = renderer.createApp({
    render: () => vue.h(ActionChart, { rows, now: nowProp.value, partial: false }),
  })
  app.config.warnHandler = () => {}
  app.mount(root)
  t.after(() => app.unmount())

  assert.match(collectText(root), /50% succeeded · 1 failed/)

  nowProp.value = BASE_NOW + 25 * HOUR
  await vue.nextTick()
  assert.match(collectText(root), /No completed actions/)
})
