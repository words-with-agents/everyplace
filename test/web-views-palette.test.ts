import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { refDebounced } from "@vueuse/core"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { rankByLabel, rankEntries, rankMatches, type PaletteEntry } from "../shared/command-palette.ts"
import { computersUsingAlias } from "../shared/account-selection.ts"
import { currentLimitingQuota } from "../shared/teleproxy-quota.ts"
import { limitingQuota, quotaStale, remainingTime, savedResets, type ProxyAccount } from "../shared/teleproxy.ts"
import { formatPercent } from "../shared/usage-view.ts"
import { appGroup, groupApps } from "../app/utils/app-groups.ts"
import { connectionCatalog, searchCatalog, type CatalogApp } from "../app/utils/connection-catalog.ts"
import { connectionSearchText, indexCatalog, pickerApps, type ConnectionInventoryApp, type ConnectionRow } from "../app/utils/connection-migration.ts"
import { accountStates, visibleLimit } from "../app/utils/quota-window.ts"
import snapshot from "../public/executor-catalog.json" with { type: "json" }

const readApp = (rel: string) => readFileSync(new URL(`../app/${rel}`, import.meta.url), "utf8")

interface FakeNode {
  tag: string
  props: Record<string, any>
  children: FakeNode[]
  text?: string
  parent: FakeNode | null
  style?: Record<string, string>
  value?: string
  options?: FakeNode[]
  addEventListener?: () => void
  removeEventListener?: () => void
  scrollTo?: () => void
}

function makeRenderer() {
  return vue.createRenderer<FakeNode, FakeNode>({
    createElement: tag => ({
      tag,
      props: {},
      children: [],
      parent: null,
      style: {},
      value: "",
      options: [],
      addEventListener() {},
      removeEventListener() {},
      scrollTo() {},
    }),
    createText: text => ({ tag: "#text", props: {}, children: [], text, parent: null }),
    createComment: text => ({ tag: "#comment", props: {}, children: [], text, parent: null }),
    setText(node, text) { node.text = text },
    setElementText(el, text) { el.text = text; el.children = [] },
    patchProp(el, key, _prev, next) { el.props[key] = next },
    insert(child, parent, anchor) {
      if (child.parent) {
        const idx = child.parent.children.indexOf(child)
        if (idx >= 0) child.parent.children.splice(idx, 1)
      }
      child.parent = parent
      const idx = anchor ? parent.children.indexOf(anchor) : -1
      if (idx >= 0) parent.children.splice(idx, 0, child)
      else parent.children.push(child)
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
      return idx >= 0 ? (node.parent.children[idx + 1] ?? null) : null
    },
  })
}

function findAll(node: FakeNode, pred: (n: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (pred(node)) out.push(node)
  for (const child of node.children) findAll(child, pred, out)
  return out
}

function textContent(node: FakeNode): string {
  if (node.tag === "#text") return node.text ?? ""
  if (node.tag === "#comment") return ""
  return (node.text ?? "") + node.children.map(textContent).join("")
}

function compileSfc(
  filename: string,
  globals: Record<string, unknown>,
  modules: Record<string, unknown>,
): any {
  const source = readApp(`components/everyplace/${filename}`)
  const descriptor = parse(source, { filename }).descriptor
  const compiled = compileScript(descriptor, { id: filename, inlineTemplate: true })
  const prelude = `import { computed, defineAsyncComponent, nextTick, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";\n`
  const { code } = transformSync(prelude + compiled.content, {
    loader: "ts",
    format: "cjs",
    supported: { "dynamic-import": false },
  })
  const mod: { exports: { default?: any } } = { exports: {} }
  const stub = { render: () => null }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name in modules) return modules[name]
    if (name.endsWith(".vue")) return stub
    return {}
  }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  return mod.exports.default
}

// Reference implementation matching original shared/command-palette.ts full-sort semantics.
const WORD_CHAR = /[\p{L}\p{N}]/u
const LABEL_SPLIT = /[\s\-_/.]/
const WHITESPACE = /\s+/g

function refStartsWord(text: string, term: string) {
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + 1)) {
    if (!at || !WORD_CHAR.test(text.charAt(at - 1))) return true
  }
  return false
}

function refLabelScore(label: string, query: string, terms: string[], queryHasSeparator: boolean) {
  if (label === query) return 0
  if (label.startsWith(query)) return 1
  const at = label.indexOf(query, 1)
  if (at !== -1) {
    if (!queryHasSeparator) {
      for (let pos = at; pos !== -1; pos = label.indexOf(query, pos + 1)) {
        if (LABEL_SPLIT.test(label.charAt(pos - 1))) return 2
      }
    }
    return 3
  }
  return terms.every(term => label.includes(term)) ? 4 : 5
}

function refRankEntries<T extends PaletteEntry>(entries: readonly T[], query: string, limit = Infinity): T[] {
  const normalized = query.trim().toLowerCase().replace(WHITESPACE, " ")
  if (!normalized) return entries.slice(0, limit)
  const terms = normalized.split(" ")
  const queryHasSeparator = LABEL_SPLIT.test(normalized)
  const scored: { entry: T; rank: number }[] = []
  for (const entry of entries) {
    const label = entry.label.toLowerCase()
    let keywords: string | undefined
    let description: string | undefined
    let matched = true
    for (const term of terms) {
      if (label.includes(term)) continue
      if (entry.keywords) {
        keywords ??= entry.keywords.toLowerCase()
        if (keywords.includes(term)) continue
      }
      if (entry.description) {
        description ??= entry.description.toLowerCase()
        if (refStartsWord(description, term)) continue
      }
      matched = false
      break
    }
    if (matched) scored.push({ entry, rank: refLabelScore(label, normalized, terms, queryHasSeparator) })
  }
  scored.sort((a, b) => a.rank - b.rank)
  return (limit < scored.length ? scored.slice(0, limit) : scored).map(({ entry }) => entry)
}

function refRankMatches<T extends PaletteEntry>(matches: readonly T[], query: string, limit: number): T[] {
  const normalized = query.trim().toLowerCase().replace(WHITESPACE, " ")
  const terms = normalized.split(" ")
  const queryHasSeparator = LABEL_SPLIT.test(normalized)
  return matches
    .map(entry => ({ entry, rank: refLabelScore(entry.label.toLowerCase(), normalized, terms, queryHasSeparator) }))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map(({ entry }) => entry)
}

test("rankEntries, rankMatches, and rankByLabel 6-bucket top-K match full sort across all query shapes and limits", () => {
  const catalog = connectionCatalog(snapshot)
  const entries: (PaletteEntry & { id: string })[] = [
    ...catalog.map(app => ({
      id: app.id,
      label: app.name,
      keywords: `${app.id} ${app.category}`,
      description: `Connect ${app.name} in ${app.category} workflows`,
    })),
    { id: "dup-1", label: "gamma", keywords: "first", description: "Exact tie 1" },
    { id: "dup-2", label: "Gamma", keywords: "second", description: "Exact tie 2" },
    { id: "dup-3", label: "GAMMA", keywords: "third", description: "Exact tie 3" },
    { id: "sep-1", label: "alpha-beta/gamma" },
    { id: "sep-2", label: "pre_gamma_post" },
    { id: "sub-1", label: "ungammaed" },
    { id: "multi-1", label: "bar-foo" },
    { id: "multi-2", label: "prefix bar foo suffix" },
    { id: "multi-3", label: "bar foo" },
    { id: "desc-only", label: "unrelated", description: "Runs bar and foo tools" },
  ]

  const queries = [
    "",
    "   ",
    "a",
    "g",
    "x",
    "z",
    "gi",
    "cal",
    "goog",
    "slack",
    "notion",
    "gamma",
    "  GAMMA  ",
    "drive",
    "google drive",
    "google-drive",
    "bar  foo",
    "bar foo",
    "connect workflows",
    "a/b",
    "does-not-exist-anywhere",
  ]
  const limits = [0, 1, 2, 4, 5, 10, 50, Infinity]

  for (const query of queries) {
    for (const limit of limits) {
      assert.deepStrictEqual(
        rankEntries(entries, query, limit),
        refRankEntries(entries, query, limit),
        `rankEntries mismatch for query=${JSON.stringify(query)} limit=${limit}`,
      )
    }
  }

  const catalogEntries = catalog.map(app => ({ id: app.id, label: app.name }))
  for (const query of queries) {
    const filtered = searchCatalog(catalog, query, "All categories")
    const filteredEntries = filtered.map(app => ({ id: app.id, label: app.name }))
    for (const limit of [0, 1, 2, 5, 10, Infinity]) {
      assert.deepStrictEqual(
        rankMatches(filteredEntries, query, limit),
        refRankMatches(filteredEntries, query, limit),
        `rankMatches mismatch for query=${JSON.stringify(query)} limit=${limit}`,
      )
      assert.deepStrictEqual(
        rankByLabel(filtered, app => app.name, query, limit).map(app => app.id),
        refRankMatches(filteredEntries, query, limit).map(entry => entry.id),
        `rankByLabel mismatch for query=${JSON.stringify(query)} limit=${limit}`,
      )
    }
  }
  assert.deepStrictEqual(rankMatches(catalogEntries.slice(0, 20), "a", 5), refRankMatches(catalogEntries.slice(0, 20), "a", 5))
})

test("groupApps and appGroup cache categories with exact parity across all catalog apps and edge cases", () => {
  const refTopics: [string, RegExp][] = [
    ["Meetings", /meeting|video conferencing|scheduling|transcription|webinar|event management/i],
    ["Sales & support", /sales|crm|contact management|customer|call tracking/i],
    ["Marketing", /marketing|social media|ads & conversion|newsletter|reviews|drip emails/i],
    ["Messages", /email|chat|communication|phone|notifications/i],
    ["Docs & files", /document|files|storage|spreadsheet|signature|note/i],
    ["Productivity", /productiv|project|product management|task|time tracking|bookmark|collaboration|assistant/i],
    ["Design & media", /image|design|video|website|content generation/i],
    ["Business", /accounting|commerce|business|payment|hr |human resources|tax|invoice|fundraising|forms/i],
    ["Data & tech", /developer|analytics|database|AI |artificial intelligence|security|IT operations|server|protocol|internet of things|app builder/i],
  ]
  const refAppGroup = (app: CatalogApp) => {
    if (app.id === "granola" || app.id === "wispr-flow") return "Meetings"
    return refTopics.find(([, pattern]) => pattern.test(app.category))?.[0] ?? "More"
  }
  const refGroupApps = (apps: CatalogApp[]) => {
    const groups = new Map<string, CatalogApp[]>([...refTopics.map(([name]): [string, CatalogApp[]] => [name, []]), ["More", []]])
    for (const app of apps) groups.get(refAppGroup(app))!.push(app)
    return new Map([["All", apps] as const, ...Array.from(groups).filter(([, list]) => list.length)])
  }

  const extras: CatalogApp[] = [
    { id: "granola", name: "Granola", category: "Productivity" },
    { id: "wispr-flow", name: "Wispr Flow", category: "Unknown" },
    { id: "empty-cat", name: "Empty", category: "" },
    { id: "unknown-cat", name: "Novel", category: "Quantum Toaster" },
    { id: "upper-cat", name: "Caps", category: "DEVELOPER TOOLS" },
  ]
  const all = [...connectionCatalog(snapshot), ...extras]
  // Call twice to exercise both cold regex classification and warm Map cache hits.
  for (let pass = 0; pass < 2; pass++) {
    for (const app of all) {
      assert.equal(appGroup(app), refAppGroup(app), `appGroup mismatch for ${app.id} (${app.category}) on pass ${pass}`)
    }
    const actual = groupApps(all)
    const expected = refGroupApps(all)
    assert.deepStrictEqual([...actual.keys()], [...expected.keys()])
    for (const [key, list] of expected) {
      assert.deepStrictEqual(actual.get(key), list)
    }
  }
  assert.deepStrictEqual([...groupApps([]).entries()], [["All", []]])
})

test("indexCatalog and searchCatalog WeakMap caches reuse per-array work and invalidate on distinct arrays", () => {
  const catalog = connectionCatalog(snapshot)
  const first = indexCatalog(catalog)
  const second = indexCatalog(catalog)
  assert.strictEqual(first, second, "indexCatalog must return the exact cached index for the same array")
  assert.equal(first.byId.get("github")?.name, "GitHub")
  assert.equal(first.byHost.get("api.githubcopilot.com")?.id, "github")
  assert.equal(first.byName.get("Drop")?.id, "drop")

  // Distinct array reference invalidates cache and reflects updated entries.
  const copy = [...catalog, { id: "custom-new", name: "Custom New", category: "Custom", url: "https://custom.example/mcp" }]
  const third = indexCatalog(copy)
  assert.notStrictEqual(third, first)
  assert.equal(first.byId.get("custom-new"), undefined)
  assert.equal(third.byId.get("custom-new")?.name, "Custom New")
  assert.equal(third.byHost.get("custom.example")?.id, "custom-new")

  // Duplicate entries preserve first-match semantics and invalid URLs fall back cleanly.
  const dup = indexCatalog([
    { id: "dup", name: "Same", category: "A", icon: 1, url: "not-a-valid-url" },
    { id: "dup", name: "Same", category: "B", icon: 2, url: "https://other.example/mcp" },
  ])
  assert.equal(dup.byId.get("dup")?.icon, 1)
  assert.equal(dup.byHost.get("not-a-valid-url")?.icon, 1)
  assert.equal(dup.byName.get("Same")?.icon, 1)

  // searchCatalog parity across warm cache hits and distinct arrays.
  const refSearch = (apps: readonly CatalogApp[], query: string, category: string) => {
    const term = query.trim().toLowerCase()
    return apps.filter(app => {
      if (category === "Direct MCP") {
        if (!app.url) return false
      } else if (category !== "All categories" && category !== app.category) return false
      return app.name.toLowerCase().includes(term) || app.id.includes(term) || app.category.toLowerCase().includes(term)
    })
  }
  for (const [query, category] of [
    ["", "All categories"],
    ["", "Direct MCP"],
    ["", "Email"],
    ["  GITHUB  ", "All categories"],
    ["github", "Direct MCP"],
    ["drive", "File management & storage"],
    ["custom new", "All categories"],
    ["\0", "All categories"],
  ] as const) {
    assert.deepStrictEqual(searchCatalog(catalog, query, category), refSearch(catalog, query, category))
    assert.deepStrictEqual(searchCatalog(copy, query, category), refSearch(copy, query, category))
  }
})

test("ComputersView, TeleproxyView, and UsageView lazy-load non-initial tabs/modals and avoid unpaused useTimeAgo", () => {
  const computers = readApp("components/everyplace/ComputersView.vue")
  for (const name of ["ComputerActions", "ComputerActivity", "ComputerList", "ComputerSettings", "ComputerStorage", "ComputerSync", "FleetJobs", "JobMap"]) {
    assert.equal(new RegExp(`^\\s*import\\s+${name}\\s+from\\b`, "m").test(computers), false, `ComputersView must not statically import ${name}`)
    assert.ok(computers.includes(`defineAsyncComponent(() => import("./${name}.vue"))`), `ComputersView must async-load ${name}`)
  }
  assert.ok(/^\s*import\s+ComputerOverview\s+from\b/m.test(computers), "ComputersView keeps ComputerOverview synchronous")
  assert.ok(/^\s*import\s+ComputerDevice\s+from\b/m.test(computers), "ComputersView keeps ComputerDevice synchronous")
  assert.equal(computers.includes("useTimeAgo"), false, "ComputersView must not use unpaused useTimeAgo")
  assert.ok(computers.includes("formatTimeAgo"))
  assert.ok(computers.includes('<ComputerList v-if="choosing"'))

  const teleproxy = readApp("components/everyplace/TeleproxyView.vue")
  for (const name of ["TeleproxyActivity", "TeleproxyHistory", "TeleproxyLimits", "TeleproxySettings"]) {
    assert.equal(new RegExp(`^\\s*import\\s+${name}\\s+from\\b`, "m").test(teleproxy), false, `TeleproxyView must not statically import ${name}`)
    assert.ok(teleproxy.includes(`defineAsyncComponent(() => import("./${name}.vue"))`), `TeleproxyView must async-load ${name}`)
  }
  assert.ok(/^\s*import\s+QuotaForecast\s+from\b/m.test(teleproxy), "TeleproxyView keeps QuotaForecast synchronous")
  assert.equal(teleproxy.includes("useTimeAgo"), false, "TeleproxyView must not use unpaused useTimeAgo")
  assert.ok(teleproxy.includes("formatTimeAgo"))
  assert.ok(teleproxy.includes("useClock(60_000)"))
  assert.ok(teleproxy.includes('<TeleproxySettings v-if="settings"'))

  const usage = readApp("components/everyplace/UsageView.vue")
  for (const name of ["FleetJobs", "UsageActivity", "UsagePrices", "UsageSharing"]) {
    assert.equal(new RegExp(`^\\s*import\\s+${name}\\s+from\\b`, "m").test(usage), false, `UsageView must not statically import ${name}`)
    assert.ok(usage.includes(`defineAsyncComponent(() => import("./${name}.vue"))`), `UsageView must async-load ${name}`)
  }
  assert.ok(usage.includes('<UsagePrices v-if="pricesOpen"'))
})

test("TeleproxyView uses 60s clock bucket and precomputed account Maps with exact parity and zero tick recomputation of alias/limit", async t => {
  const baseNow = 1_766_000_000_000
  let wallTime = baseNow
  t.mock.method(Date, "now", () => wallTime)
  const clock = vue.shallowRef(new Date(baseNow))
  const clockIntervals: number[] = []
  let aliasCalls = 0
  let limitCalls = 0
  let settingsLoads = 0

  const accounts: ProxyAccount[] = [
    {
      id: "a".repeat(32), name: "alpha", provider: "codex", state: "ready", checkedAt: baseNow - 60_000,
      session: { left: 40, renews: baseNow + 180_000 }, week: { left: 70, renews: baseNow + 3_600_000 },
      models: [], plan: "plus", credits: 2, creditKind: "Weekly", creditExpiries: [baseNow - 1_000, baseNow + 120_000],
      eligible: true, activity: [],
    },
    {
      id: "b".repeat(32), name: "beta", provider: "codex", state: "ready", checkedAt: baseNow - 60_000,
      session: { left: 0, renews: baseNow + 120_000 }, week: { left: 50, renews: baseNow + 3_600_000 },
      models: [], plan: "plus", credits: 0, eligible: false, activity: [],
    },
    {
      id: "c".repeat(32), name: "gamma", provider: "codex", state: "ready", checkedAt: baseNow - 60_000,
      session: { left: 30, renews: baseNow + 120_000 }, week: { left: 0, renews: baseNow + 3_600_000 },
      models: [], plan: "pro", credits: null, eligible: false, activity: [],
    },
    {
      id: "d".repeat(32), name: "delta", provider: "claude", state: "ready", checkedAt: baseNow - 60_000,
      session: { left: 50, renews: baseNow + 120_000 }, week: { left: 60, renews: baseNow + 3_600_000 },
      models: [{ name: "Fable", left: 0, renews: baseNow + 120_000 }], plan: "max5", credits: 1, creditKind: "Fable",
      creditExpiries: [baseNow + 90_000], eligible: true, activity: [],
    },
    {
      id: "e".repeat(32), name: "epsilon", provider: "codex", state: "ready", checkedAt: baseNow - 400_000,
      session: { left: 80, renews: baseNow + 120_000 }, week: null,
      models: [], plan: "plus", credits: null, eligible: false, activity: [],
    },
    {
      id: "f".repeat(32), name: "zeta", provider: "antigravity", state: "ready", checkedAt: baseNow - 60_000,
      session: null, week: null,
      models: [{ name: "Gemini", left: 0, renews: baseNow + 120_000 }, { name: "Claude", left: 25, renews: baseNow + 240_000 }],
      plan: null, credits: null, eligible: false, activity: [],
    },
    {
      id: "0".repeat(32), name: "eta", provider: "anthropic", state: "metered", checkedAt: baseNow - 60_000,
      session: null, week: null, models: [], plan: null, credits: null, eligible: false, activity: [],
    },
  ]

  const reportData = vue.shallowRef({
    hasReader: false,
    report: { machineId: "mc_1", snapshot: "snap-1", updatedAt: baseNow - 30_000, accounts, reset: null },
  })
  const workspace = vue.shallowRef({
    id: "ws_1",
    name: "Personal",
    primaryMachineId: "mc_1",
    machines: [
      { id: "mc_1", name: "Studio", skillsOnly: false, accountSelection: { codex: "alpha", claude: "delta" } },
      { id: "mc_2", name: "Laptop", skillsOnly: false, accountSelection: { codex: "alpha" } },
      { id: "mc_3", name: "SkillsOnly", skillsOnly: true, accountSelection: { codex: "alpha" } },
    ],
  })

  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document")
  Object.defineProperty(globalThis, "document", { value: { hidden: false }, configurable: true })
  t.after(() => {
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc)
    else Reflect.deleteProperty(globalThis, "document")
  })

  const TeleproxyView = compileSfc("TeleproxyView.vue", {
    useClock(interval: number) {
      clockIntervals.push(interval)
      return clock
    },
    useFetch: () => ({ data: reportData, error: vue.ref(null), status: vue.ref("success"), refresh: async () => {} }),
    useToast: () => ({ add() {} }),
  }, {
    "./TeleproxySettings.vue": vue.defineComponent({
      setup() {
        settingsLoads++
        return () => vue.h("div", { "data-settings": "1" })
      },
    }),
    "@vueuse/core": {
      formatTimeAgo: (date: Date, _opts: unknown, nowDate: Date) => `${Math.round((nowDate.getTime() - date.getTime()) / 1000)}s ago`,
      useDocumentVisibility: () => vue.ref("visible"),
      useIntervalFn: () => ({ pause() {}, resume() {} }),
    },
    "../../../shared/account-selection": {
      computersUsingAlias(machines: any, provider: string, alias: string) {
        aliasCalls++
        return computersUsingAlias(machines, provider, alias)
      },
    },
    "../../../shared/teleproxy-quota": {
      currentLimitingQuota,
      limitingQuota(a: ProxyAccount) {
        limitCalls++
        return limitingQuota(a)
      },
      quotaStale,
      remainingTime,
      savedResets,
    },
    "../../../shared/usage-view": { formatPercent },
    "../../utils/quota-window": { accountStates, visibleLimit },
  })

  const renderer = makeRenderer()
  const root: FakeNode = { tag: "div", props: {}, children: [], parent: null }
  const child = vue.ref<any>()
  const app = renderer.createApp({
    render: () => vue.h(TeleproxyView, { ref: child, workspace: workspace.value, refresh: async () => {} }),
  })
  app.config.warnHandler = () => {}
  const modalComp = vue.defineComponent({
    props: ["open"],
    setup(_props, { slots }) {
      return () => vue.h("div", [slots.body?.(), slots.footer?.()])
    },
  })
  app.component("UiModal", modalComp)
  app.component("LazyUiModal", modalComp)
  app.component("UiButton", vue.defineComponent({
    props: ["label", "ariaLabel"],
    emits: ["click"],
    setup(props, { emit, slots }) {
      return () => vue.h("button", { type: "button", "data-label": props.label, "aria-label": props.ariaLabel, onClick: () => emit("click") }, [props.label, slots.default?.()])
    },
  }))
  app.component("UiIcon", { render: () => vue.h("span") })
  app.component("UiBadge", vue.defineComponent({
    setup(_props, { slots }) { return () => vue.h("span", { "data-badge": "1" }, slots.default?.()) },
  }))
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  assert.deepStrictEqual(clockIntervals, [60_000], "TeleproxyView must use 60s clock bucket")
  assert.equal(aliasCalls, accounts.length, "computersUsingAlias must run once per account, not 4x in template")
  assert.equal(limitCalls, accounts.length, "limitingQuota must run once per account, not 2-4x in template")
  assert.equal(settingsLoads, 0, "TeleproxySettings must stay unmounted until settings modal opens")
  assert.match(textContent(root), /Reported 30s ago/)

  const refState = (a: ProxyAccount, at: number) => {
    if (a.state !== "ready") return accountStates[a.state]
    if (quotaStale(a, at)) return "Out of date"
    const limit = currentLimitingQuota(a, at)
    if (!limit && limitingQuota(a)) return "Updating"
    if (a.provider !== "antigravity" && limit?.left === 0) return limit === a.week ? "Weekly limit" : "5h limit"
    const blocked = a.models.find(m => m.left === 0 && (m.renews === null || m.renews > at))
    return blocked ? blocked.name + " limited" : accountStates.ready
  }

  // Switch to table view so every account renders its status, alias badge, and saved resets.
  const aliasBefore = aliasCalls
  const limitBefore = limitCalls
  const tableToggle = findAll(root, n => n.tag === "button" && n.props["data-label"] === "View as table")[0]!
  tableToggle.props.onClick()
  await vue.nextTick()

  const assertTableParity = (at: number) => {
    const rendered = textContent(root)
    for (const a of accounts) {
      const expectedState = refState(a, at)
      assert.ok(rendered.includes(expectedState), `expected state ${JSON.stringify(expectedState)} for ${a.name} at ${at}`)
      const matches = computersUsingAlias(workspace.value.machines, a.provider, a.name)
      if (matches.length) {
        assert.ok(rendered.includes(`Same alias selected on ${matches.join(", ")}`), `expected alias badge for ${a.name}`)
      }
      const resets = savedResets(a, at)
      if (resets && resets.count > 0 && a.eligible && at - reportData.value.report.updatedAt < 240_000) {
        assert.ok(rendered.includes(`Use · ${resets.count} left`), `expected reset button count ${resets.count} for ${a.name}`)
      }
    }
    // SkillsOnly machine must never appear in alias matches.
    assert.equal(rendered.includes("SkillsOnly"), false)
  }

  assertTableParity(baseNow)
  // Verify exact expected states at baseNow:
  assert.equal(refState(accounts[0]!, baseNow), "Available")
  assert.equal(refState(accounts[1]!, baseNow), "5h limit")
  assert.equal(refState(accounts[2]!, baseNow), "Weekly limit")
  assert.equal(refState(accounts[3]!, baseNow), "Fable limited")
  assert.equal(refState(accounts[4]!, baseNow), "Out of date")
  assert.equal(refState(accounts[5]!, baseNow), "Gemini limited")
  assert.equal(refState(accounts[6]!, baseNow), "Metered")

  // A poll can cross the server's four-minute cutoff between clock ticks.
  wallTime += 30_000
  const poll = async (updatedAt: number) => {
    reportData.value = { ...reportData.value, report: { ...reportData.value.report, updatedAt } }
    await vue.nextTick()
  }
  await poll(wallTime - 240_000)
  assert.doesNotMatch(textContent(root), /Use · /)
  await poll(wallTime - 5_000)
  assert.match(textContent(root), /Reported 5s ago/)
  assertTableParity(wallTime)

  // Tick clock 3 minutes forward: aliasMatches and limitingQuota must NOT rerun,
  // while state and savedResets stay in 100% parity as renewals and expiries pass.
  for (let m = 1; m <= 3; m++) {
    const nextMs = baseNow + m * 60_000
    wallTime = nextMs
    clock.value = new Date(nextMs)
    await vue.nextTick()
    assertTableParity(nextMs)
  }
  assert.equal(aliasCalls, aliasBefore, "clock ticks and table toggles must not re-run computersUsingAlias")
  assert.equal(limitCalls, limitBefore, "clock ticks and table toggles must not re-run limitingQuota")

  // Opening settings modal loads TeleproxySettings.
  const settingsBtn = findAll(root, n => n.tag === "button" && textContent(n).includes("Teleproxy settings"))[0]!
  settingsBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(settingsLoads, 1)
})

test("CommandPalette splits sources so heartbeats skip library rebuilds and ranks catalog apps before entry creation", async t => {
  let skillFieldCalls = 0
  const catalog = connectionCatalog(snapshot)
  const items = Array.from({ length: 200 }, (_, i) => ({
    id: `sk_${i}`, kind: "skill" as const, name: `skill-${i}`, body: `---\ndescription: Tool ${i}\n---\nbody`,
    source: "github:org/repo", version: 1, updatedAt: 0,
  }))
  const machines = Array.from({ length: 10 }, (_, i) => ({
    id: `mc_${i}`, name: `Machine ${i}`, lastSeen: 1000,
  }))

  const open = vue.ref(false)
  const workspace = vue.shallowRef({ id: "ws_1", name: "Main", items, machines })
  const rows: ConnectionRow<any>[] = [
    { app: { slug: "github", name: "GitHub", accounts: ["saved"], status: "direct" }, items: [{ name: "GitHub", body: "https://api.githubcopilot.com/mcp/" }] },
  ]
  const pages = [
    { view: "home", label: "Home", icon: "i-lucide-home" },
    { view: "computers", label: "Computers", icon: "i-lucide-laptop" },
    { view: "connections", label: "Connections", icon: "i-lucide-plug" },
    { view: "skills", label: "Skills", icon: "i-lucide-book" },
  ] as const

  let setQuery: ((value: string) => void) | undefined
  const passthrough = { setup(_p: unknown, { slots }: { slots: Record<string, () => unknown> }) { return () => vue.h("div", slots.default?.()) } }
  const CommandStub = vue.defineComponent({
    props: ["controller", "query", "value", "filter"],
    emits: ["update:query", "update:value"],
    setup(_props, { emit, slots }) {
      setQuery = (v: string) => emit("update:query", v)
      return () => vue.h("div", slots.default?.())
    },
  })
  const CommandItemStub = vue.defineComponent({
    props: ["value"],
    setup(props, { slots }) {
      return () => vue.h("div", { "data-item": props.value }, slots.default?.())
    },
  })
  const CommandPalette = compileSfc("CommandPalette.vue", {
    nextTick: vue.nextTick,
  }, {
    "@vueuse/core": { refDebounced },
    "./AppLogo.vue": { render: () => null },
    "@ui-sdk/vue/command": {
      Command: CommandStub, CommandGroup: passthrough, CommandGroupLabel: passthrough,
      CommandInput: { render: () => null }, CommandItem: CommandItemStub, CommandList: passthrough,
      createCommandController: () => ({ focus() {} }),
    },
    "@ui-sdk/vue/dialog": {
      Dialog: passthrough, DialogBackdrop: { render: () => null }, DialogContent: passthrough,
      DialogDescription: passthrough, DialogTitle: passthrough,
    },
    "../../../shared/skill-fields": {
      skillFields(body: string) {
        skillFieldCalls++
        return { description: body.slice(0, 20) }
      },
    },
    "../../../shared/command-palette": { rankByLabel, rankEntries },
    "../../utils/connection-catalog": { searchCatalog },
    "../../utils/connection-migration": { connectionSearchText },
  })

  const renderer = makeRenderer()
  const root: FakeNode = { tag: "div", props: {}, children: [], parent: null }
  const app = renderer.createApp({
    render: () => vue.h(CommandPalette, {
      open: open.value,
      "onUpdate:open": (v: boolean) => { open.value = v },
      workspace: workspace.value,
      pages,
      actions: [{ label: "Add computer", icon: "i-lucide-plus", onSelect() {} }],
      rows,
      catalog,
      catalogStatus: "success",
    }),
  })
  app.config.warnHandler = () => {}
  for (const name of ["UiIcon", "UiEmpty"]) app.component(name, { render: () => null })
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  // Closed palette does 0 library work.
  assert.equal(skillFieldCalls, 0)

  // Opening palette with empty query only shows Pages & Actions -> still 0 library work!
  open.value = true
  await vue.nextTick()
  assert.equal(skillFieldCalls, 0)

  // Typing a query builds libraryEntries once (200 skills) and produces top 5 catalog apps + "all-apps" entry.
  setQuery?.("g")
  await vue.nextTick()
  assert.equal(skillFieldCalls, 200)
  const addItems = findAll(root, n => typeof n.props["data-item"] === "string" && n.props["data-item"].startsWith("Add a connection-"))
    .map(n => n.props["data-item"])
  assert.equal(addItems.length, 6)
  assert.equal(addItems.at(-1), "Add a connection-all-apps")
  assert.equal(addItems.includes("Add a connection-github"), false, "already-saved github must be excluded")

  // Further keystrokes and 20s machine heartbeat polls (same items ref) must NOT rebuild libraryEntries!
  setQuery?.("go")
  await vue.nextTick()
  workspace.value = {
    ...workspace.value,
    machines: workspace.value.machines.map((m, i) => i === 0 ? { ...m, lastSeen: m.lastSeen + 20_000 } : m),
  }
  await vue.nextTick()
  assert.equal(skillFieldCalls, 200, "20s heartbeats and keystrokes must never rebuild libraryEntries")

  // Updating workspace.items DOES rebuild libraryEntries.
  workspace.value = {
    ...workspace.value,
    items: [...workspace.value.items, { id: "sk_new", kind: "skill", name: "google-helper", body: "desc", source: "", version: 1, updatedAt: 0 }],
  }
  await vue.nextTick()
  assert.equal(skillFieldCalls, 401)
  const skillItems = findAll(root, n => n.props["data-item"] === "Skills-sk_new")
  assert.equal(skillItems.length, 1)
})

test("AddConnections defers pickerApps until opened and resets on close", async t => {
  const catalog = connectionCatalog(snapshot)
  let pickerAppsCalls = 0
  let openedWith: CatalogApp[] | undefined
  let closeHandler: (() => void) | undefined

  const FakeAppPicker = vue.defineComponent({
    props: ["apps", "title", "selected", "loading", "failed"],
    emits: ["retry", "choose", "custom"],
    setup(_props, { expose, attrs }) {
      const onClose = attrs.onClose
      if (typeof onClose === "function") closeHandler = () => { onClose() }
      expose({
        open(initial: CatalogApp[]) {
          openedWith = initial
        },
      })
      return () => vue.h("dialog")
    },
  })

  const AddConnections = compileSfc("AddConnections.vue", {}, {
    "~/utils/connection-migration": {
      pickerApps(cat: CatalogApp[], r: ConnectionRow<any>[], inv: ConnectionInventoryApp[]) {
        pickerAppsCalls++
        return pickerApps(cat, r, inv)
      },
    },
    "./AppPicker.vue": FakeAppPicker,
    "./ConnectionEditor.vue": { render: () => null },
  })

  const rows = vue.shallowRef<ConnectionRow<any>[]>([])
  const catalogRef = vue.shallowRef<CatalogApp[] | undefined>(catalog)
  const loadCatalogCount = vue.ref(0)
  const child = vue.ref<any>()
  const renderer = makeRenderer()
  const root: FakeNode = { tag: "div", props: {}, children: [], parent: null }
  const app = renderer.createApp({
    render: () => vue.h(AddConnections, {
      ref: child,
      workspace: { id: "ws_1" },
      inventory: [],
      rows: rows.value,
      catalog: catalogRef.value,
      catalogStatus: "idle",
      onLoadCatalog: () => { loadCatalogCount.value++ },
    }),
  })
  app.config.warnHandler = () => {}
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  // Initial mount and prop updates while closed must NOT compute pickerApps.
  assert.equal(pickerAppsCalls, 0)
  rows.value = [{ items: [{ name: "Custom", body: "https://custom.example/mcp" }] }]
  await vue.nextTick()
  assert.equal(pickerAppsCalls, 0)

  // Opening with an app id computes pickerApps and passes the matching initial app.
  child.value.open("drop")
  await vue.nextTick()
  assert.equal(loadCatalogCount.value, 1)
  assert.equal(pickerAppsCalls, 1)
  assert.deepStrictEqual(openedWith?.map(a => a.id), ["drop"])

  // Closing the dialog resets pickerOpen so subsequent prop updates skip pickerApps again.
  closeHandler?.()
  await vue.nextTick()
  rows.value = []
  await vue.nextTick()
  assert.equal(pickerAppsCalls, 1)
})

test("ComputersView guards ComputerList behind choosing modal and formats offline seen time with useClock", async t => {
  const baseNow = 1_766_000_000_000
  const clock = vue.shallowRef(new Date(baseNow))
  let listLoads = 0

  const ComputersView = compileSfc("ComputersView.vue", {
    useComputerScope: () => vue.ref("mc_1"),
    useComputerColor: () => () => "red",
    useClock: () => clock,
    useComputerJobs: () => ({ reports: vue.ref([]), links: vue.ref(new Map()) }),
    useComputerSessions: () => ({ sessions: vue.ref([]), links: vue.ref(new Map()), loaded: vue.ref(true), answer: async () => {}, canSend: () => false }),
    useRoute: () => ({ path: "/computers", query: {} }),
    useRouter: () => ({ replace: async () => {} }),
  }, {
    "./ComputerList.vue": vue.defineComponent({
      setup() {
        listLoads++
        return () => vue.h("div", { "data-computer-list": "1" })
      },
    }),
    "@vueuse/core": {
      formatTimeAgo: (date: Date, _opts: unknown, nowDate: Date) => `${Math.round((nowDate.getTime() - date.getTime()) / 60_000)}m ago`,
    },
    "../../utils/computer": {
      initialComputerId: () => "mc_1",
      online: () => false,
      syncStatus: () => ({ label: "Up to date", color: "success" }),
    },
  })

  const workspace = {
    id: "ws_1",
    name: "Main",
    revision: 1,
    primaryMachineId: "mc_1",
    machines: [{ id: "mc_1", name: "Offline Mac", icon: null, lastSeen: baseNow - 300_000, revision: 1 }],
  }
  const child = vue.ref<any>()
  const renderer = makeRenderer()
  const root: FakeNode = { tag: "div", props: {}, children: [], parent: null }
  const app = renderer.createApp({
    render: () => vue.h(ComputersView, { ref: child, workspace, refresh: async () => {} }),
  })
  app.config.warnHandler = () => {}
  const choosingModalComp = vue.defineComponent({
    props: ["open"],
    setup(_props, { slots }) {
      return () => vue.h("div", [slots.body?.()])
    },
  })
  app.component("UiModal", choosingModalComp)
  app.component("LazyUiModal", choosingModalComp)
  for (const name of ["UiButton", "UiIcon"]) app.component(name, { render: () => vue.h("span") })
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  assert.equal(listLoads, 0, "ComputerList must not mount while choosing modal is closed")
  assert.match(textContent(root), /Seen 5m ago/)

  clock.value = new Date(baseNow + 120_000)
  await vue.nextTick()
  assert.match(textContent(root), /Seen 7m ago/)

  const chooseBtn = findAll(root, n => n.tag === "button" && n.props["aria-label"] === "Choose computer")[0]!
  chooseBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(listLoads, 1, "ComputerList mounts once choosing modal opens")
})
