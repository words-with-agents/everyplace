import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as computer from "../app/utils/computer.ts"
import * as computerSessions from "../app/utils/computer-sessions.ts"
import * as quotaWindow from "../app/utils/quota-window.ts"
import * as doctor from "../shared/doctor.ts"
import * as teleproxy from "../shared/teleproxy.ts"

type Node = { props: Record<string, unknown>; style: Record<string, string>; children: Node[]; text: string }
const words = (node: Node): string => node.text + node.children.map(words).join(" ")
const all = (node: Node): Node[] => [node, ...node.children.flatMap(all)]

const machine = (id: string, name: string, revision: number) => ({ id, name, revision, lastSeen: Date.now(), exclusions: [], overrides: [] })

function mountHome(live: string[], onGo?: (view: string) => void, accounts?: unknown[]) {
  const { descriptor } = parse(readFileSync(new URL("../app/components/everyplace/HomeView.vue", import.meta.url), "utf8"))
  const { content } = compileScript(descriptor, { id: "HomeView", inlineTemplate: true })
  const { code } = transformSync(`import { computed, defineAsyncComponent, ref, watch } from "vue";\n${content}`, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } })
  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": { formatTimeAgo: () => "", useDocumentVisibility: () => vue.ref("visible"), useIntervalFn: () => ({ pause() {}, resume() {} }) },
    "../../../shared/doctor": doctor, "../../../shared/teleproxy": teleproxy, "../../../shared/teleproxy-quota": teleproxy,
    "../../utils/computer": computer, "../../utils/computer-sessions": computerSessions, "../../utils/quota-window": quotaWindow,
  }
  const scope = vue.ref("")
  const globals: Record<string, unknown> = {
    useRuntimeConfig: () => ({ public: {} }), useClock: () => vue.ref(new Date()), useComputerScope: () => scope,
    useComputerSessions: () => ({ sessions: vue.ref([]), links: vue.ref(new Map(live.map(id => [id, "live"]))) }), useLazyFetch: () => ({ data: vue.ref(accounts ? { report: { machineId: "mc_desk", accounts } } : null), refresh() {} }),
  }
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", ...Object.keys(globals), code)((name: string) => modules[name] ?? { render: () => null }, mod, ...Object.values(globals))

  const node = (text = ""): Node => ({ props: {}, style: {}, children: [], text })
  const renderer = vue.createRenderer<Node, Node>({
    createElement: () => node(), createText: node, createComment: () => node(), parentNode: () => null, nextSibling: () => null, remove() {},
    setText(el, text) { el.text = text }, setElementText(el, text) { el.text = text }, patchProp(el, key, _, value) { el.props[key] = value }, insert(el, parent) { parent.children.push(el) },
  })
  const root = node()
  const app = renderer.createApp({ render: () => vue.h(mod.exports.default!, {
    workspace: { id: "ws", primaryMachineId: "mc_desk", revision: 3, items: [], machines: [machine("mc_desk", "Desk", 3), machine("mc_laptop", "Office laptop", -1)] },
    views: accounts ? ["home", "computers", "teleproxy"] : ["home", "computers"], onGo,
  }) })
  app.config.warnHandler = () => {}
  app.mount(root)
  return { root, scope, unmount: () => app.unmount() }
}

test("a computer that needs attention on Home opens that computer, not Doctor", () => {
  const opened: string[] = []
  const { root, scope, unmount } = mountHome([], view => opened.push(view))
  const row = all(root).find(el => el.props.onClick && words(el).includes("Office laptop hasn't synced yet"))
  assert.ok(row, "Home lists the computer that never synced")
  ;(row.props.onClick as () => void)()
  assert.deepEqual(opened, ["computers"])
  assert.equal(scope.value, "mc_laptop")
  unmount()
})

test("Home shows Activity only when a computer can fill it", () => {
  for (const live of [[], ["mc_desk"]]) {
    const { root, unmount } = mountHome(live)
    assert.equal(all(root).some(el => words(el).trim() === "Activity"), live.length > 0)
    unmount()
  }
})

test("offline operators see Activity only with reported accounts", () => {
  for (const accounts of [[], [{ provider: "claude", name: "Work", state: "ready", checkedAt: Date.now(), models: [] }]]) {
    const { root, unmount } = mountHome([], undefined, accounts)
    assert.equal(all(root).some(el => words(el).trim() === "Activity"), accounts.length > 0)
    unmount()
  }
})
