import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
// @ts-expect-error plain JavaScript package
import { fileStamp, hash, verifiedFileMatch } from "../cli/src/files.mjs"
// @ts-expect-error plain JavaScript package
import { apply, checkInstallation } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { importSidecars } from "../cli/src/sidecars.mjs"
import * as computerUtil from "../app/utils/computer.ts"
import * as agentsShared from "../shared/agents.ts"
import * as doctorShared from "../shared/doctor.ts"
import { agentCells, agentSetup, diagnose, diagnoseItems, diagnoseMachines, mergeFindings, startupCost } from "../shared/doctor.ts"
import type { Item, Machine } from "../server/utils/everyplace.ts"

const now = Date.parse("2026-12-15T12:00:00Z")
const GB = 1024 ** 3

const makeItem = (extra: Partial<Item>): Item => ({
  id: "it_1",
  kind: "skill",
  name: "example",
  body: "---\nname: example\ndescription: A useful skill\n---\n\nBody",
  source: "local",
  version: 1,
  updatedAt: now,
  optIn: false,
  ...extra,
})

const makeMachine = (extra: Partial<Machine>): Machine => ({
  id: "mc_1",
  name: "laptop",
  revision: 5,
  lastSeen: now - 30_000,
  conflict: false,
  diskFree: 50 * GB,
  memoryFree: 8 * GB,
  skillsOnly: false,
  skillTargets: true,
  skillFiles: true,
  connectionTargets: true,
  sharesJobs: false,
  exclusions: [],
  overrides: [],
  ...extra,
})

test("diagnoseItems and diagnoseMachines combined via mergeFindings match diagnose exactly", () => {
  const items: Item[] = [
    makeItem({ id: "sk_ok", name: "good-skill" }),
    makeItem({ id: "sk_nodesc", name: "missing-desc", body: "---\nname: missing-desc\n---\n\nNo description" }),
    makeItem({ id: "sk_long", name: "huge-skill", body: `---\nname: huge-skill\ndescription: Huge\n---\n\n${"x".repeat(41_000)}` }),
    makeItem({ id: "ins_1", kind: "instruction", name: "global-rules", body: "Always verify." }),
    makeItem({ id: "ins_2", kind: "instruction", name: "extra-rules", body: "Keep it brief." }),
  ]
  const machines: Machine[] = [
    makeMachine({
      id: "mc_behind",
      name: "desktop",
      revision: 3,
      diskFree: 5 * GB,
      agentFiles: [
        // All instructions excluded for claude -> should NOT flag claude
        { agent: "claude", instructions: { path: "~/.claude/CLAUDE.md", exists: true, everyplace: false, held: "edited" } },
        // Only ins_1 excluded for codex -> ins_2 still applies -> SHOULD flag codex
        { agent: "codex", instructions: { path: "~/.codex/AGENTS.md", exists: true, everyplace: false, held: "edited" } },
      ],
      exclusions: [
        { itemId: "ins_1", agent: "claude" },
        { itemId: "ins_2", agent: "claude" },
        { itemId: "ins_1", agent: "codex" },
      ],
    }),
    makeMachine({
      id: "mc_away",
      name: "old-box",
      lastSeen: now - 10 * 86_400_000,
      diskFree: GB,
      memoryFree: 512 * 1024 ** 2,
      agentFiles: [{ agent: "claude", error: "EACCES" }],
    }),
  ]
  const workspace = { revision: 5, items, machines }
  const combined = mergeFindings(diagnoseMachines(workspace, now), diagnoseItems(items))
  assert.deepEqual(combined, diagnose(workspace, now))

  // Verify codex is flagged for held instruction while claude (all instructions excluded) is not.
  const desktopInstructions = combined.find(f => f.title === "Review instructions on desktop")
  assert.ok(desktopInstructions)
  assert.match(desktopInstructions.detail, /Codex/)
  assert.doesNotMatch(desktopInstructions.detail, /Claude/)

  // Verify time change only affects machine findings, not item findings.
  const later = now + 5 * 60_000
  const itemFindings = diagnoseItems(items)
  assert.deepEqual(mergeFindings(diagnoseMachines(workspace, later), itemFindings), diagnose(workspace, later))
  assert.ok(!diagnoseMachines(workspace, later).some(f => f.title === "desktop is online but behind"))
})

test("diagnoseMachines skips held instructions when workspace has no instruction items", () => {
  const items = [makeItem({ id: "sk_1" })]
  const machines = [makeMachine({
    agentFiles: [{ agent: "claude", instructions: { path: "~/.claude/CLAUDE.md", exists: true, everyplace: false, held: "edited" } }],
  })]
  assert.deepEqual(diagnoseMachines({ revision: 5, items, machines }, now), [])
  assert.equal(startupCost({ items }).rows.length, 1)
})

test("Doctor names the programs on a computer that are days older than the site", () => {
  const day = 86_400_000
  const setup = { skills: {}, routing: { claude: "default", codex: "local-proxy" } } as const
  const found = (builds?: NonNullable<Machine["setup"]>["builds"], built: number | undefined = now) =>
    diagnoseMachines({ revision: 5, items: [], machines: [makeMachine({ setup: { ...setup, builds } })] }, now, built).map(f => f.detail)
  const names = (list: string) => [`It misses recent fixes. Install the current version and restart: ${list}.`]
  assert.deepEqual(found({ everyplace: now, codex: now - 5 * day }), names("Codex's Teleproxy (5 days behind)"))
  assert.deepEqual(found({ everyplace: now, codex: null, pool: now - 4 * day }), names("Codex's Teleproxy, the Teleproxy account pool (4 days behind)"))
  // A CLI from before builds were reported.
  assert.deepEqual(found(), names("Everyplace sync"))
  assert.deepEqual(found({ everyplace: now - 2 * day, codex: now }), [])
  // A source checkout, a computer without a report yet, and a site that doesn't know its own build.
  assert.deepEqual(found({}), [])
  assert.deepEqual(diagnoseMachines({ revision: 5, items: [], machines: [makeMachine({})] }, now, now), [])
  assert.deepEqual(diagnose({ revision: 5, items: [], machines: [makeMachine({ setup: { ...setup } })] }, now), [])
})

test("agentCells marks each agent as in sync, behind, needing a look, missing or unreported", () => {
  const setup = { skills: { claude: { everyplace: 3, elsewhere: 0 }, codex: { everyplace: 3, elsewhere: 0 } }, routing: { claude: "default", codex: "default" } } as Machine["setup"]
  const instruction = makeItem({ id: "it_rules", kind: "instruction", name: "rules" })
  const states = (machine: Machine, revision = 5, items = [instruction]) => Object.fromEntries(agentCells(machine, revision, items).map(cell => [cell.id, cell.word ?? cell.state]))
  assert.deepEqual(states(makeMachine({ setup })), { codex: "sync", claude: "sync", gemini: "none", antigravity: "none" })
  assert.deepEqual(states(makeMachine({ setup }), 7), { codex: "r5", claude: "r5", gemini: "none", antigravity: "none" })
  assert.deepEqual(states(makeMachine({})), { codex: "unknown", claude: "unknown", gemini: "unknown", antigravity: "unknown" })
  assert.deepEqual(states(makeMachine({ setup, revision: -1 })), { codex: "unknown", claude: "unknown", gemini: "unknown", antigravity: "unknown" })
  const machine = makeMachine({
    setup,
    agentFiles: [{ agent: "gemini", instructions: { path: "GEMINI.md", exists: true, held: "edited" } }, { agent: "antigravity", error: "EACCES" }],
    doctor: { id: "dc_1", requestedAt: now, result: { completedAt: now, changed: 0, mcp: { claude: null, codex: { configured: 1, executor: 0 }, antigravity: null } } },
  })
  assert.deepEqual(states(machine), { codex: "sync", claude: "MCP unreadable", gemini: "Kept local", antigravity: "MCP unreadable" })
  // A file Everyplace left alone is no concern when the library has no instruction for that agent there.
  assert.equal(states(machine, 5, []).gemini, "sync")
  assert.equal(states({ ...machine, exclusions: [{ itemId: "it_rules", agent: "gemini" }] }).gemini, "sync")
})

test("doctor caches exclusion lookups and instruction filtering per array identity and reuses precomputed setup", () => {
  const rawItems: Item[] = [
    ...Array.from({ length: 100 }, (_, i) => makeItem({ id: `sk_${i}`, name: `skill-${i}` })),
    ...Array.from({ length: 20 }, (_, i) => makeItem({ id: `ins_${i}`, kind: "instruction", name: `AGENTS-${i}.md`, body: `# ${i}` })),
  ]
  let itemElementReads = 0
  const items = new Proxy(rawItems, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) itemElementReads++
      return Reflect.get(target, prop, receiver)
    },
  })

  const rawExclusions = [
    ...Array.from({ length: 100 }, (_, i) => ({ itemId: `sk_${i}`, agent: "claude" })),
    ...Array.from({ length: 20 }, (_, i) => ({ itemId: `ins_${i}`, agent: "claude" })),
    ...Array.from({ length: 20 }, (_, i) => ({ itemId: `ins_${i}`, agent: "codex" })),
  ]
  let exclusionElementReads = 0
  const exclusions = new Proxy(rawExclusions, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) exclusionElementReads++
      return Reflect.get(target, prop, receiver)
    },
  })

  const setup = { skills: { claude: { everyplace: 10, elsewhere: 0 }, codex: { everyplace: 10, elsewhere: 0 } }, routing: { claude: "default", codex: "default" } } as Machine["setup"]
  const machine = makeMachine({
    setup,
    exclusions,
    agentFiles: [
      { agent: "claude", instructions: { path: "~/.claude/CLAUDE.md", exists: true, everyplace: false, held: "edited" } },
      { agent: "codex", instructions: { path: "~/.codex/AGENTS.md", exists: true, everyplace: false, held: "edited" } },
    ],
  })

  const precomputed = agentSetup(machine)
  for (let tick = 0; tick < 5; tick++) {
    assert.deepEqual(diagnoseMachines({ revision: 5, items, machines: [machine] }, now + tick * 5000), [])
    assert.deepEqual(agentCells(machine, 5, items, precomputed), agentCells(machine, 5, items))
  }

  // Without WeakMap caching, 5 ticks x (diagnoseMachines + 2 agentCells) would scan items 15x (1,800 reads)
  // and exclusions linearly per instruction x agent (~84,000 reads).
  assert.equal(itemElementReads, rawItems.length)
  assert.equal(exclusionElementReads, rawExclusions.length)

  // A new exclusions reference reflects changes immediately.
  const updated = { ...machine, exclusions: rawExclusions.slice(0, -1) }
  const findings = diagnoseMachines({ revision: 5, items, machines: [updated] }, now)
  assert.equal(findings.length, 1)
  assert.match(findings[0]!.detail, /Codex/)
  assert.equal(agentCells(updated, 5, items).find(c => c.id === "codex")?.word, "Kept local")
})

test("diagnoseItems and startupCost use bodyLength when items carry frontmatter-only bodies", () => {
  const fullBody = `---\nname: huge\ndescription: Huge skill\n---\n${"x".repeat(45_000)}`
  const fullInstr = "y".repeat(8_000)
  const fullItems = [
    makeItem({ id: "sk_1", name: "huge", body: fullBody }),
    makeItem({ id: "ins_1", kind: "instruction", name: "rules.md", body: fullInstr }),
  ]
  const trimmedItems = [
    { ...makeItem({ id: "sk_1", name: "huge", body: "---\nname: huge\ndescription: Huge skill\n---\n" }), bodyLength: fullBody.length },
    { ...makeItem({ id: "ins_1", kind: "instruction", name: "rules.md", body: "" }), bodyLength: fullInstr.length },
  ]
  assert.deepEqual(diagnoseItems(trimmedItems), diagnoseItems(fullItems))
  assert.deepEqual(startupCost({ items: trimmedItems }), startupCost({ items: fullItems }))
})

test("checkInstallation reuses verification caches after apply and still catches tampering, chmod, link edits and missing sidecars", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-doctor-check-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const store = join(home, "store")
  const sidecars = join(home, "sidecars")
  const source = join(home, "source")
  const body = "---\nname: alpha\ndescription: Alpha skill\n---\nBody text\n"
  mkdirSync(join(source, "alpha", "scripts"), { recursive: true })
  writeFileSync(join(source, "alpha", "SKILL.md"), body)
  writeFileSync(join(source, "alpha", "scripts", "run.sh"), "#!/bin/sh\necho ok\n", { mode: 0o700 })
  importSidecars({ from: source, dir: sidecars, home, store })

  const items = [
    { kind: "skill", name: "alpha", body },
    { kind: "skill", name: "beta", body: "---\nname: beta\ndescription: Beta skill\n---\nBeta body\n" },
  ]
  const firstApply = apply({ items, store, home, sidecars })
  assert.deepEqual(firstApply.conflicts, [])
  // Age files and link directories past the 20ms racy window, then run apply() again to populate verifiedFiles + linkDirCache.
  const settled = new Date(Date.now() - 5_000)
  for (const path of [
    join(store, ".everyplace-manifest.json"),
    join(store, "connections.json"),
    join(store, "skills", "alpha", "SKILL.md"),
    join(store, "skills", "alpha", "scripts", "run.sh"),
    join(store, "skills", "beta", "SKILL.md"),
    join(home, ".claude", "skills"),
    join(home, ".agents", "skills"),
  ]) utimesSync(path, settled, settled)
  // utimes also updates ctime, which must settle before apply can cache the file.
  await sleep(50)
  apply({ items, store, home, sidecars })
  const betaFile = join(store, "skills", "beta", "SKILL.md")
  assert.equal(verifiedFileMatch(betaFile, fileStamp(betaFile).stamp, hash(items[1]!.body)), true)
  assert.equal(checkInstallation(store), 0)

  // 1. Same-size content tampering + utimes back to the original mtime still bumps ctimeNs and is caught.
  writeFileSync(betaFile, "---\nname: beta\ndescription: Beta skill\n---\nTAMPERED!\n")
  utimesSync(betaFile, settled, settled)
  assert.equal(checkInstallation(store), 1)
  writeFileSync(betaFile, "---\nname: beta\ndescription: Beta skill\n---\nBeta body\n")
  assert.equal(checkInstallation(store), 0)

  // 2. Mode change (chmod) on a tracked executable sidecar is caught.
  const sidecarFile = join(store, "skills", "alpha", "scripts", "run.sh")
  chmodSync(sidecarFile, 0o600)
  assert.equal(checkInstallation(store), 1)
  chmodSync(sidecarFile, 0o700)
  assert.equal(checkInstallation(store), 0)

  // 3. Deleted symlink is caught despite warm linkDirCache.
  const claudeBeta = join(home, ".claude", "skills", "beta")
  rmSync(claudeBeta)
  assert.equal(checkInstallation(store), 1)

  // 4. Repointed symlink is caught.
  symlinkSync(join(store, "skills", "alpha"), claudeBeta, "dir")
  assert.equal(checkInstallation(store), 1)
  rmSync(claudeBeta)
  symlinkSync(join(store, "skills", "beta"), claudeBeta, "dir")
  assert.equal(checkInstallation(store), 0)

  // 5. Missing sidecar file is caught.
  rmSync(sidecarFile)
  assert.equal(checkInstallation(store), 1)

  // 6. Corrupt manifest returns null.
  writeFileSync(join(store, ".everyplace-manifest.json"), "{broken")
  assert.equal(checkInstallation(store), null)
})

test("DoctorView lazy-loads PairModal, uses 15s idle clock (5s only while running), and skips idle row rebuilds", async (t) => {
  const source = readFileSync(new URL("../app/components/everyplace/DoctorView.vue", import.meta.url), "utf8")
  assert.equal(/^\s*import\s+PairModal\s+from\b/m.test(source), false, "DoctorView must not statically import PairModal")
  assert.ok(source.includes('defineAsyncComponent(() => import("./PairModal.vue"))'))
  assert.ok(source.includes('<PairModal v-if="pairing"'))

  const descriptor = parse(source, { filename: "DoctorView.vue" }).descriptor
  const compiled = compileScript(descriptor, { id: "DoctorView.vue", inlineTemplate: false })
  const prelude = `import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";\n`
  const { code } = transformSync(prelude + compiled.content, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } })

  const baseTime = 1_766_000_000_000
  const clock15 = vue.ref(new Date(baseTime))
  const clock5 = vue.ref(new Date(baseTime))
  const activeIntervals = new Map<number, number>()
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const stub = { render: () => null }
  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": { formatTimeAgo: () => "1m ago" },
    "../../utils/computer": computerUtil,
    "../../../shared/agents": agentsShared,
    "../../../shared/doctor": doctorShared,
  }
  new Function(
    "require", "module", "useToast", "useRuntimeConfig", "useClock", "useComputerScope", "useScopedMachines", "$fetch",
    code,
  )(
    (name: string) => modules[name] ?? (name.endsWith(".vue") ? stub : {}),
    mod,
    () => ({ add() {} }),
    () => ({ public: { everyplaceBuilt: 0 } }),
    (ms: number) => {
      activeIntervals.set(ms, (activeIntervals.get(ms) ?? 0) + 1)
      vue.onScopeDispose(() => {
        const next = (activeIntervals.get(ms) ?? 1) - 1
        if (next <= 0) activeIntervals.delete(ms)
        else activeIntervals.set(ms, next)
      })
      return ms === 5000 ? clock5 : clock15
    },
    () => vue.ref(""),
    (ws: () => { machines: Machine[] }) => vue.computed(() => ws().machines),
    async () => ({}),
  )

  const ws = vue.ref({
    id: "ws-1",
    name: "Personal",
    logo: null,
    personal: true,
    revision: 5,
    primaryMachineId: "mc_1",
    agentAccess: "off",
    shareSessions: false,
    items: [],
    modelRules: [],
    machines: [
      makeMachine({ id: "mc_1", name: "studio", lastSeen: baseTime + 500_000, revision: 5 }),
      makeMachine({ id: "mc_2", name: "laptop", lastSeen: baseTime + 500_000, revision: 5, diskFree: 5 * GB }),
    ],
  })

  const Comp = mod.exports.default!
  let setupState: Record<string, unknown> = {}
  const Wrapped: vue.Component = {
    setup() {
      const child = vue.ref<{ $?: { setupState?: Record<string, unknown> } } | null>(null)
      vue.onMounted(() => { setupState = child.value?.$?.setupState ?? {} })
      return () => vue.h(Comp, { ref: child, workspace: ws.value, refresh: async () => {} })
    },
  }
  interface MiniNode { children: MiniNode[]; parent: MiniNode | null }
  const renderer = vue.createRenderer<MiniNode, MiniNode>({
    createElement: () => ({ children: [], parent: null }),
    createText: () => ({ children: [], parent: null }),
    createComment: () => ({ children: [], parent: null }),
    setText() {},
    setElementText() {},
    patchProp() {},
    insert(child, parent) { parent.children.push(child); child.parent = parent },
    remove() {},
    parentNode: (node) => node.parent,
    nextSibling: () => null,
  })
  const app = renderer.createApp({ render: () => vue.h(Wrapped) })
  app.config.warnHandler = () => {}
  app.mount({ children: [], parent: null })
  t.after(() => app.unmount())
  await vue.nextTick()

  // Idle: only 15s clock subscribed (0 5s or 1s subscriptions).
  assert.equal(activeIntervals.get(15_000), 1)
  assert.equal(activeIntervals.get(5000), undefined)
  assert.equal(activeIntervals.get(1000), undefined)

  const initialRows = setupState.rows
  assert.ok(Array.isArray(initialRows) && initialRows.length === 2)

  // 20 idle 15s ticks produce 0 row rebuilds.
  for (let i = 1; i <= 20; i++) {
    clock15.value = new Date(baseTime + i * 15_000)
    await vue.nextTick()
    assert.equal(setupState.rows, initialRows, `rows array stays stable on idle tick ${i}`)
  }

  // Starting a doctor check subscribes to 5s clock; completing or expiring releases it cleanly.
  const startedAt = baseTime + 20 * 15_000
  clock5.value = new Date(startedAt)
  ws.value = {
    ...ws.value,
    machines: [
      makeMachine({ id: "mc_1", name: "studio", lastSeen: startedAt, revision: 5, doctor: { id: "d1", requestedAt: startedAt } }),
      ws.value.machines[1]!,
    ],
  }
  await vue.nextTick()
  assert.equal(activeIntervals.get(5000), 1, "subscribes to 5s clock while running")

  // Advance fast clock past 90s while slow clock is still behind -> stops 5s clock without ping-ponging.
  clock5.value = new Date(startedAt + 95_000)
  await vue.nextTick()
  assert.equal(activeIntervals.get(5000), undefined, "releases 5s clock once running finishes without ping-ponging")

  // When one machine transitions from online to offline, only that row is rebuilt; unchanged row keeps its object identity.
  const rowsBeforeOffline = setupState.rows
  assert.ok(Array.isArray(rowsBeforeOffline))
  const unchangedBefore = rowsBeforeOffline[1]
  clock15.value = new Date(startedAt + 130_000)
  await vue.nextTick()
  const rowsAfterOffline = setupState.rows
  assert.ok(Array.isArray(rowsAfterOffline))
  assert.notEqual(rowsAfterOffline, rowsBeforeOffline)
  assert.equal(rowsAfterOffline[0].online, false)
  assert.equal(rowsAfterOffline[1], unchangedBefore, "unchanged machine row preserves reference identity")
})
