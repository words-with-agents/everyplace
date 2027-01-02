import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { renderToString } from "vue/server-renderer"
import * as usageCost from "../shared/usage-cost.ts"
import * as usageView from "../shared/usage-view.ts"
import * as computer from "../app/utils/computer.ts"

const loadError = parse(readFileSync(new URL("../app/components/everyplace/LoadError.vue", import.meta.url), "utf8")).descriptor
const emptySfc = parse(readFileSync(new URL("../app/components/ui/Empty.vue", import.meta.url), "utf8")).descriptor
const UiEmpty = {
  props: { title: String, description: String, icon: String, tone: { default: "neutral" }, size: { default: "md" }, variant: { default: "ghost" } },
  render: vue.compile(emptySfc.template!.content),
}
const workspace = { id: "personal", machines: [{ id: "one", name: "Laptop" }, { id: "two", name: "Desktop" }, { id: "three", skillsOnly: true }] }
const machines = [{ id: "one", name: "Laptop", reporting: true }, { id: "two", name: "Desktop", reporting: false }]
const report = {
  machines, coverage: { reportingMachines: 1, expectedMachines: 2, completeDays: 0 }, nextPage: 2, praise: [],
  rows: [{ feedback_type: "issue", tool_name: "drop.save", reports: 5, blocked: 2, completed: 2, unknown: 1, examples: [{ summary: "PRIVATE" }] }],
}

function mount(t: TestContext, filename = "UsageLimitations.vue") {
  const source = readFileSync(new URL(`../app/components/everyplace/${filename}`, import.meta.url), "utf8")
  const { descriptor } = parse(source, { filename })
  const { content } = compileScript(descriptor, { id: filename })
  const { code } = transformSync(`import { computed, defineAsyncComponent, onMounted, ref, shallowRef, watch } from "vue";\n${content}`, { loader: "ts", format: "cjs" })
  const module = { exports: {} }
  const modules = {
    vue, "../../../shared/usage-view": usageView, "../../../shared/usage-cost": usageCost, "../../utils/computer": computer,
    "@vueuse/core": { useLocalStorage: (_, value) => vue.ref(value), useEventListener() {} },
  }
  const requests = []
  const scope = vue.ref("")
  const globals = {
    useEveryplaceSession: () => ({ data: vue.ref() }), useComputerScope: () => scope, useComputerColor: () => () => "", useClock: () => vue.ref(new Date()),
    useComputerJobs: () => ({ reports: vue.ref([]) }),
    $fetch: (url, options) => {
      const request = { ...Promise.withResolvers(), url, ...options }
      requests.push(request)
      return request.promise
    },
  }
  new Function("require", "module", ...Object.keys(globals), code)(name => modules[name] ?? {}, module, ...Object.values(globals))
  const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {} })
  const app = renderer.createApp({ ...module.exports.default, render: () => null }, { workspace })
  const view = app.mount({}).$.setupState
  t.after(() => app.unmount())
  async function html() {
    const render = vue.compile(descriptor.template!.content)
    const preview = vue.createSSRApp({ setup: () => ({ ...view, workspace }), render })
    preview.component("LoadError", { components: { UiEmpty }, props: ["title", "description", "label", "loading"], render: vue.compile(loadError.template!.content) })
    preview.component("UiEmpty", UiEmpty)
    preview.component("UiIcon", { render: () => null })
    preview.component("UiButton", { props: ["label"], render() { return vue.h("button", this.label) } })
    return renderToString(preview)
  }
  return { requests, view, scope, html }
}

test("Agents compares periods only when each contributing computer has enough history", async t => {
  const { view, requests } = mount(t, "UsageView.vue")
  const session = (machineId: string, daysAgo: number) => ({ machineId, day: usageView.utcDay(view.todayMs - daysAgo * 86_400_000), kind: "session", name: "claude", calls: 1 })
  requests[0].resolve({ rows: [session("one", 59), session("one", 0), session("two", 0)] })
  await vue.nextTick()
  assert.equal(view.previous, undefined)
  view.selectComputer("one")
  assert.equal(view.previous.sessions, 1)
})

test("Tools only offers computer filters and keeps the Agents provider selection intact", async t => {
  const { view, requests } = mount(t, "UsageView.vue")
  requests[0].resolve({ rows: [{ machineId: "one", day: usageView.utcDay(view.todayMs), kind: "tool", calls: 3, name: "Bash", errors: 0, timed: 0, durationMs: 0 }] })
  await vue.nextTick()
  view.filterItems.flat().find(item => item.label === "All providers").onUpdateChecked(false)
  assert.equal(view.filterLabel, "All computers · No providers")
  view.tab = "tools"
  assert.equal(view.activity.totals.activity.calls, 3)
  assert.equal(view.filterLabel, "All computers")
  assert.deepEqual(view.filterItems.flat().map(item => item.label), ["All computers", "Laptop"])
  view.filterItems[1][0].onUpdateChecked(true)
  assert.equal(view.filterLabel, "Laptop")
  view.tab = "agents"
  assert.equal(view.filterLabel, "Laptop · No providers")
})

test("the Limitations view is independent of jobs and token usage", async t => {
  const { view, requests } = mount(t, "UsageView.vue")
  requests[0].resolve({ rows: [] })
  await vue.nextTick()
  assert.equal(view.hasRows, false)
  assert.equal(view.hasJobs, false)
  view.tab = "limitations"
  assert.equal(view.showsUsage, false)
  assert.equal(view.ignoreShortcut({}), true)
})

test("fleet filters apply together, restart pagination and cancel the old selection", async t => {
  const { view, scope, requests, html } = mount(t)
  assert.match(await html(), /Loading limitations/)
  assert.equal(requests[0].url, "/api/workspaces/personal/limitations")
  requests[0].resolve(report)
  await vue.nextTick()
  const content = await html()
  assert.match(content, /drop.save/)
  assert.match(content, /No counts from Desktop/)
  assert.doesNotMatch(content, /PRIVATE/)
  view.page = view.data.nextPage
  await vue.nextTick()
  assert.equal(requests[1].query.page, 2)
  const draft = { server: "drop", tool: "save", impact: "blocked", minReports: 2 }
  view.draft = draft
  view.apply()
  view.days = 30
  scope.value = "one"
  await vue.nextTick()
  assert.equal(requests[1].signal.aborted, true)
  assert.deepEqual(requests[2].query, { ...draft, days: 30, machineId: "one", page: 1 })
  requests[2].resolve({ ...report, rows: [], nextPage: null })
  requests[1].resolve(report)
  await vue.nextTick()
  assert.match(await html(), /No reports match/)
  assert.doesNotMatch(await html(), /drop.save|No counts from Desktop/)
  view.reset()
  await vue.nextTick()
  assert.equal(requests[3].query.tool, undefined)
  assert.equal(requests[3].query.machineId, "one")
  requests[3].reject(new Error("PRIVATE"))
  await vue.nextTick()
  assert.match(await html(), /role="alert".*Limitations unavailable/)
  assert.match(await html(), /Retry limitations/)
  assert.doesNotMatch(await html(), /PRIVATE/)
  view.refresh++
  await vue.nextTick()
  assert.deepEqual(requests[4].query, requests[3].query)
  requests[4].resolve(report)
  await vue.nextTick()
  assert.doesNotMatch(await html(), /role="alert"/)
  scope.value = "three"
  await vue.nextTick()
  assert.equal(requests.length, 5)
  assert.match(await html(), /syncs skills only/)
})

test("missing sync, hidden names and a zero count are distinct", async t => {
  const { requests, html, view } = mount(t)
  requests[0].resolve({ ...report, rows: [], coverage: { ...report.coverage, reportingMachines: 0 } })
  await vue.nextTick()
  assert.match(await html(), /No counts shared/)
  assert.match(await html(), /everyplace limitations sharing sync/)
  view.refresh++
  await vue.nextTick()
  requests[1].resolve({ ...report, rows: [], praise: [{ ...report.rows[0], tool_name: null, feedback_type: "praise" }] })
  await vue.nextTick()
  const content = await html()
  assert.match(content, /Tool name unavailable/)
  assert.match(content, /Praise/)
  assert.doesNotMatch(content, /No counts shared|PRIVATE/)
})

test("UsageView requests compact snapshots and expands them identically to flat rows", async t => {
  const { view, requests } = mount(t, "UsageView.vue")
  assert.equal(requests[0].url, "/api/workspaces/personal/usage")
  assert.deepEqual(requests[0].query, { format: "agents" })
  const today = usageView.utcDay(view.todayMs)
  requests[0].resolve({
    snapshots: [{ machineId: "one", day: today, rows: [{ kind: "tool", name: "Bash", server: "", calls: 4, errors: 1, timed: 2, durationMs: 300 }] }],
  })
  await vue.nextTick()
  assert.equal(view.hasRows, true)
  assert.equal(view.activity.totals.activity.calls, 4)
  assert.equal(view.activity.totals.activity.errors, 1)
})

test("SkillsView, PluginTargets and useModelChoices consume narrow usage summaries with deep: false", async t => {
  const fetchCalls: { url: string; options: Record<string, any> }[] = []
  const read = (rel: string) => readFileSync(new URL(`../app/${rel}`, import.meta.url), "utf8")

  // 1. Mount PluginTargets.vue
  {
    const filename = "PluginTargets.vue"
    const source = read(`components/everyplace/${filename}`)
    const { descriptor } = parse(source, { filename })
    const { content } = compileScript(descriptor, { id: filename })
    const { code } = transformSync(`import { computed, ref } from "vue";\n${content}`, { loader: "ts", format: "cjs" })
    const data = vue.shallowRef()
    const mod: { exports: { default?: any } } = { exports: {} }
    const globals = {
      useAgentTargets: () => ({}),
      useEveryplaceSession: () => ({ data: vue.ref({ user: { views: ["usage"] } }) }),
      useLazyFetch: (url: () => string, options: Record<string, any>) => {
        fetchCalls.push({ url: url(), options })
        return { data, error: vue.ref(null), status: vue.ref("success") }
      },
    }
    const modules: Record<string, any> = { vue, "../../../shared/usage-view": usageView, "../../../shared/agents": { skillAgents: [] } }
    new Function("require", "module", ...Object.keys(globals), code)((name: string) => modules[name] ?? {}, mod, ...Object.values(globals))
    const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {} })
    const app = renderer.createApp({ ...mod.exports.default, render: () => null }, {
      items: [{ id: "it_1", kind: "skill", name: "review", body: "", source: "", version: 1, updatedAt: 1 }],
      workspace,
    })
    const view = app.mount({}).$.setupState as any
    t.after(() => app.unmount())
    assert.equal(fetchCalls[0]!.url, "/api/workspaces/personal/usage")
    assert.equal(fetchCalls[0]!.options.deep, false)
    assert.deepEqual(fetchCalls[0]!.options.query.value, { summary: "plugin", days: "30", kind: "skill", name: ["review"] })
    const today = usageView.utcDay(Date.now())
    data.value = { days: [{ day: today, calls: 7, errors: 2 }] }
    await vue.nextTick()
    assert.equal(view.usage.calls, 7)
    assert.equal(view.usage.errors, 2)
    assert.equal(view.usage.peak, 7)
    assert.equal(view.usage.last, today)
    assert.equal(view.usage.days.length, 30)
  }

  // 2. Execute useModelChoices composable
  {
    const source = read("composables/useModelChoices.ts")
    const { code } = transformSync(`import { computed } from "vue";\n${source}`, { loader: "ts", format: "cjs" })
    const data = vue.shallowRef()
    const mod: { exports: { useModelChoices?: any } } = { exports: {} }
    const globals = {
      useEveryplaceSession: () => ({ data: vue.ref({ user: { views: ["usage"] } }) }),
      useLazyFetch: (url: string, options: Record<string, any>) => {
        fetchCalls.push({ url, options })
        return { data }
      },
    }
    const modules: Record<string, any> = {
      vue,
      "@vueuse/core": { useLocalStorage: (_k: string, initial: unknown) => vue.ref(initial) },
      "../../packages/teleproxy/src/claude-fallback": { claudeModels: { sonnet: "claude-sonnet-4-5" }, modelFamily: (id: string) => id.includes("sonnet") ? "sonnet" : undefined },
      "../../shared/model-settings": { codexPickerFamily: (id: string) => id.startsWith("gpt-5") ? "GPT" : undefined },
    }
    new Function("require", "module", ...Object.keys(globals), code)((name: string) => modules[name] ?? {}, mod, ...Object.values(globals))
    const { groups } = mod.exports.useModelChoices!("personal", () => [])
    assert.equal(fetchCalls[1]!.url, "/api/workspaces/personal/usage")
    assert.equal(fetchCalls[1]!.options.deep, false)
    assert.deepEqual(fetchCalls[1]!.options.query, { summary: "models" })
    data.value = { models: ["gpt-5.3-codex"] }
    await vue.nextTick()
    assert.ok(groups.value.some((g: any) => g.provider === "codex" && g.models.some((m: any) => m.options.includes("gpt-5.3-codex"))))
  }

  // 3. Verify HomeView, TeleproxyView and SkillsView fetch options
  assert.match(read("components/everyplace/HomeView.vue"), /teleproxy`[^}]*deep:\s*false/)
  assert.match(read("components/everyplace/TeleproxyView.vue"), /useFetch\(path,\s*\{[^}]*deep:\s*false/)
  assert.match(read("components/everyplace/SkillsView.vue"), /summary:\s*"skills"[\s\S]*days:\s*"30"[\s\S]*deep:\s*false/)
})
