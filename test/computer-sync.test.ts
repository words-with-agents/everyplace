import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as workspaceRoutes from "../shared/workspace-routes.ts"
import * as computer from "../app/utils/computer.ts"
import { component, render } from "./vue-sfc.ts"

function makeSkill(id: string, name: string, files?: Record<string, string>) {
  return { id, kind: "skill", name, body: "", source: "", version: 1, updatedAt: 0, ...(files ? { files } : {}) }
}

function makeMachine(exclusions: { itemId: string; agent: "codex" | "claude" }[], overrides: Record<string, unknown> = {}) {
  return {
    id: "mc_1",
    name: "Studio",
    icon: "desktop",
    lastSeen: 1_760_000_000_000,
    revision: 10,
    skillsOnly: false,
    skillFiles: true,
    skillTargets: true,
    connectionTargets: true,
    overrides: [],
    exclusions,
    conflict: false,
    diskFree: null,
    memoryFree: null,
    load: null,
    setup: null,
    accountSelection: {},
    doctor: null,
    jobs: [],
    sharesJobs: false,
    modelReport: null,
    agentFiles: null,
    tailscale: null,
    ...overrides,
  }
}

const modules = {
  "../../../shared/workspace-routes": workspaceRoutes,
  "../../utils/computer": computer,
}

test("ComputerSync renders exact skill assignment labels for all branches", async () => {
  const skills = [
    makeSkill("s_both", "01-both"),
    makeSkill("s_codex_only", "02-codex-only"),
    makeSkill("s_claude_only", "03-claude-only"),
    makeSkill("s_none", "04-none"),
    makeSkill("s_files", "05-files", { "ref.md": "hi" }),
  ]
  const machine = makeMachine([
    { itemId: "s_codex_only", agent: "claude" },
    { itemId: "s_claude_only", agent: "codex" },
    { itemId: "s_none", agent: "codex" },
    { itemId: "s_none", agent: "claude" },
  ])
  const now = vue.ref(new Date(1_760_000_000_000))
  const Comp = component("ComputerSync.vue", { useClock: () => now }, modules) as vue.Component
  const NuxtLink = { props: ["to"], render(this: { $slots: { default?: () => unknown } }) { return vue.h("a", this.$slots.default?.()) } }
  const UiIcon = { render() { return vue.h("span") } }

  const html = await render(
    { render: () => vue.h(Comp, { workspace: { id: "w1", name: "Main", revision: 10, items: skills, machines: [machine] }, machine }) },
    { NuxtLink, UiIcon },
  )
  const labels = [...html.matchAll(/<dd>([^<]+)<\/dd>/g)].map(m => m[1])
  assert.deepEqual(labels, ["Codex and Claude Code", "Codex", "Claude Code", "Not assigned", "Codex and Claude Code"])

  // Legacy CLI missing skillFiles and skillTargets
  const legacyMachine = makeMachine(machine.exclusions, { skillFiles: false, skillTargets: false })
  const legacyHtml = await render(
    { render: () => vue.h(Comp, { workspace: { id: "w1", name: "Main", revision: 10, items: skills, machines: [legacyMachine] }, machine: legacyMachine }) },
    { NuxtLink, UiIcon },
  )
  const legacyLabels = [...legacyHtml.matchAll(/<dd>([^<]+)<\/dd>/g)].map(m => m[1])
  assert.deepEqual(legacyLabels, ["Codex and Claude Code", "Update CLI", "Update CLI", "Update CLI", "Update CLI"])
})

test("ComputerSync indexes exclusions once in O(E) and does not rescan them on clock ticks", async (t) => {
  const skills = Array.from({ length: 200 }, (_, i) => makeSkill(`s_${i}`, `skill-${String(i).padStart(3, "0")}`))
  const rawExclusions = skills.flatMap(s => [
    { itemId: s.id, agent: "codex" as const },
    { itemId: s.id, agent: "claude" as const },
  ])
  let filterCalls = 0
  let elementReads = 0
  const exclusions = new Proxy(rawExclusions, {
    get(target, prop, receiver) {
      if (prop === "filter") filterCalls++
      if (typeof prop === "string" && /^\d+$/.test(prop)) elementReads++
      return Reflect.get(target, prop, receiver)
    },
  })
  const machine = makeMachine(exclusions)
  const workspace = { id: "w1", name: "Main", revision: 10, items: skills, machines: [machine] }
  const now = vue.ref(new Date(1_760_000_000_000))

  // Compile with client template (ssr: false) so template re-renders reactively when `now` ticks.
  const source = readFileSync(new URL("../app/components/everyplace/ComputerSync.vue", import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename: "ComputerSync.vue" }).descriptor, { id: "ComputerSync.vue", inlineTemplate: true })
  const { code } = transformSync(`import { computed, ref } from "vue";\n${script.content}`, { loader: "ts", format: "cjs" })
  const mod = { exports: {} as { default?: vue.Component } }
  const load = (name: string) => name === "vue" ? vue : modules[name as keyof typeof modules] ?? { render: () => null }
  new Function("require", "module", "useClock", code)(load, mod, () => now)
  const Comp = mod.exports.default!
  const renderer = vue.createRenderer({
    createElement: (tag: string) => ({ tag, children: [] as unknown[] }),
    createText: (text: string) => ({ text }),
    createComment: () => ({}),
    setText() {},
    setElementText() {},
    patchProp() {},
    insert() {},
    remove() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  const app = renderer.createApp({ render: () => vue.h(Comp, { workspace, machine }) })
  app.config.warnHandler = () => {}
  app.component("UiIcon", { render: () => null })
  app.component("NuxtLink", { props: ["to"], render(this: { $slots: { default?: () => unknown } }) { return this.$slots.default?.() ?? null } })
  app.mount({ tag: "root", children: [] })
  t.after(() => app.unmount())

  // Simulate 5 clock ticks (75s of live dashboard time)
  for (let tick = 1; tick <= 5; tick++) {
    now.value = new Date(1_760_000_000_000 + tick * 15_000)
    await vue.nextTick()
  }

  assert.equal(filterCalls, 0, "ComputerSync must not call exclusions.filter inside the skill loop")
  assert.ok(elementReads <= rawExclusions.length * 2, `expected O(E) exclusion scans, got ${elementReads} reads for ${rawExclusions.length} exclusions`)
})
