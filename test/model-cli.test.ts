import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { parse } from "valibot"
// @ts-expect-error plain JavaScript package
import { hash } from "../cli/src/files.mjs"
// @ts-expect-error plain JavaScript package
import { main, paths, syncOnce } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { cachedModelReport, refreshProviderModels, syncModels } from "../cli/src/models.mjs"
import { getWorkspace, initializeWorkspaces, saveModelRule } from "../server/utils/everyplace.ts"
import { ModelReport } from "../shared/model-settings.ts"
import { deviceServer, testDb } from "./helpers.ts"

const astra = { slug: "gpt-6.3-astra", context_window: 272000, max_context_window: 872000, model_messages: "private" }
const sol = { slug: "gpt-6.2-sol", context_window: 500000 }
const luna = { slug: "gpt-6-luna", context_window: 128000, supported_reasoning_levels: [{ effort: "high" }] }
const rules = { astra: { contextWindow: 271000, autoCompact: 230000 } }
const original = '# Local\nmodel_auto_compact_token_limit = 200000\n[mcp_servers.mine]\nurl = "https://example.test"\n'

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-models-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, ".codex")
  mkdirSync(dir)
  const file = join(dir, "config.toml")
  const catalog = join(dir, "everyplace-models.json")
  const source = join(dir, "models_cache.json")
  writeFileSync(source, JSON.stringify({ models: [astra, sol], identity: "private" }))
  writeFileSync(file, original, { mode: 0o600 })
  const store = join(home, "store")
  const sync = (settings: object, agentEnv = {}) => syncModels({ home, store, agentEnv }, settings)
  return { home, file, catalog, source, store, sync }
}

test("idle model probes fall back to sync when Codex home is inaccessible", t => {
  const { home, file, store } = setup(t)
  const where = { home, store, agentEnv: { CODEX_HOME: join(file, "codex") } }
  assert.equal(cachedModelReport(where, rules), undefined)
  assert.equal(syncModels(where, rules).status, "unavailable")
})

test("pair installs the selected models, reports local limits, refreshes the source and unpairs cleanly", async t => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const server = await deviceServer(db)
  t.after(async () => { await server.close() })
  const { home, file, catalog, source } = setup(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  const run = (...args: string[]) => main(args, { env, log: () => {} })
  await saveModelRule(db, "owner", ws!.id, { target: "astra", defaults: rules.astra, machineId: null, remove: false, revision: 0 })
  server.approve("owner", ws!.id)
  assert.equal(await run("pair", "--server", server.url), 0)
  const installed = () => JSON.parse(readFileSync(catalog, "utf8"))
  assert.deepEqual(installed(), { models: [{ ...astra, context_window: 271000, max_context_window: 271000, auto_compact_token_limit: 230000 }, sol] })
  assert.equal(statSync(catalog).mode & 0o777, 0o600)
  const report = (await getWorkspace(db, "owner", ws!.id)).machines[0]!.modelReport
  assert.deepEqual(parse(ModelReport, report), { status: "applied", models: [{ slug: astra.slug, contextWindow: 271000, usableTokens: 257450, autoCompact: 200000 }] })
  writeFileSync(source, JSON.stringify({ models: [astra, sol, { ...astra, slug: "gpt-7-astra" }] }))
  await run("sync")
  assert.equal(installed().models[2].context_window, 271000)
  writeFileSync(source, JSON.stringify({ models: [astra, luna] }))
  await saveModelRule(db, "owner", ws!.id, { target: sol.slug, defaults: { contextWindow: 350000 }, machineId: null, remove: false, revision: 1 })
  await saveModelRule(db, "owner", ws!.id, { target: "astra", defaults: { contextWindow: 250000 }, machineId: null, remove: false, revision: 2 })
  await saveModelRule(db, "owner", ws!.id, { target: "luna", defaults: { reasoning: "ultra" }, machineId: null, remove: false, revision: 3 })
  assert.equal(await run("sync"), 0)
  assert.equal(installed().models[0].context_window, 250000)
  assert.deepEqual(installed().models[1], luna)
  assert.deepEqual((await getWorkspace(db, "owner", ws!.id)).machines[0]!.modelReport, {
    status: "applied", models: [{ slug: astra.slug, contextWindow: 250000, usableTokens: 237500, autoCompact: 200000 }], unmatchedTargets: [sol.slug],
    incompatibleModels: [luna.slug],
  })
  await run("unpair")
  assert.equal(readFileSync(file, "utf8"), original)
  assert.equal(existsSync(catalog), false)
})

test("exact settings win and invalid rules do not change the working catalog", t => {
  const { sync, catalog, source } = setup(t)
  writeFileSync(source, JSON.stringify({ models: [astra, { ...astra, slug: "gpt-6-astra" }] }))
  const report = sync({ ...rules, [astra.slug]: { contextWindow: 150000 } })
  assert.deepEqual(report.models.map((m: { contextWindow: number }) => m.contextWindow), [150000, 271000])
  const installed = readFileSync(catalog, "utf8")
  assert.equal(sync({ astra: { base_url: "elsewhere" } }).status, "unsupported")
  assert.equal(readFileSync(catalog, "utf8"), installed)
  assert.deepEqual(parse(ModelReport, sync({ astra: { contextWindow: 1000000 } })), {
    status: "unsupported", models: [], incompatibleModels: [astra.slug, "gpt-6-astra"].sort(),
  })
  assert.equal(existsSync(catalog), false)
  assert.equal(sync(rules).status, "applied")
  assert.equal(sync({ astra: null }).status, "off")
  assert.equal(existsSync(catalog), false)
})

test("an incompatible Luna setting does not block a compatible Astra update", t => {
  const { sync, source, catalog, file } = setup(t)
  writeFileSync(source, JSON.stringify({ models: [astra, luna] }))
  assert.deepEqual(parse(ModelReport, sync({ ...rules, luna: { reasoning: "ultra" } })), {
    status: "applied", models: [{ slug: astra.slug, contextWindow: 271000, usableTokens: 257450, autoCompact: 200000 }],
    incompatibleModels: [luna.slug],
  })
  const models = JSON.parse(readFileSync(catalog, "utf8")).models
  assert.equal(models[0].context_window, 271000)
  assert.deepEqual(models[1], luna)
  assert.deepEqual(parse(ModelReport, sync({ luna: { reasoning: "ultra" } })), {
    status: "unsupported", models: [], incompatibleModels: [luna.slug],
  })
  assert.equal(readFileSync(file, "utf8"), original)
  assert.equal(existsSync(catalog), false)
})

test("local catalog paths, edits and links are never overwritten", t => {
  const { sync, file, catalog, source } = setup(t)
  writeFileSync(file, 'model_catalog_json = "my.json"\n')
  assert.equal(sync(rules).status, "conflict")
  assert.equal(existsSync(catalog), false)
  rmSync(file)
  symlinkSync(source, file)
  assert.equal(sync(rules).status, "conflict")
  rmSync(file)
  writeFileSync(file, original)
  assert.equal(sync(rules).status, "applied")
  writeFileSync(catalog, "mine")
  assert.equal(sync(rules).status, "conflict")
  sync({})
  assert.equal(readFileSync(catalog, "utf8"), "mine")
  assert.equal(readFileSync(file, "utf8"), original)
})

test("an exact override can cover the only installed member of a family", t => {
  const { sync } = setup(t)
  const report = sync({ ...rules, [astra.slug]: { contextWindow: 180000 } })
  assert.equal(report.status, "applied")
  assert.equal(report.models[0].contextWindow, 180000)
  assert.equal(sync({ ...rules, [astra.slug]: null }).status, "off")
})

test("updates matches, reports missing targets, and removes stale settings when no targets match", t => {
  const { sync, file, catalog, source } = setup(t)
  assert.equal(sync(rules).status, "applied")
  writeFileSync(source, JSON.stringify({ models: [astra] }))
  assert.deepEqual(parse(ModelReport, sync({ astra: { contextWindow: 250000 }, [sol.slug]: { contextWindow: 350000 } })), {
    status: "applied", models: [{ slug: astra.slug, contextWindow: 250000, usableTokens: 237500, autoCompact: 200000 }], unmatchedTargets: [sol.slug],
  })
  assert.equal(JSON.parse(readFileSync(catalog, "utf8")).models[0].context_window, 250000)
  assert.deepEqual(sync({ luna: { contextWindow: 100000 } }), {
    status: "unsupported", models: [], unmatchedTargets: ["luna"],
  })
  assert.equal(existsSync(catalog), false)
  assert.equal(readFileSync(file, "utf8"), original)
})

test("local values outside the report schema do not block catalog installation", t => {
  const { sync, file, catalog } = setup(t)
  writeFileSync(file, `tool_output_token_limit = 0\n${original}`)
  assert.deepEqual(parse(ModelReport, sync(rules)), {
    status: "applied", models: [{ slug: astra.slug, contextWindow: 271000, usableTokens: 257450, autoCompact: 200000 }],
  })
  assert.equal(JSON.parse(readFileSync(catalog, "utf8")).models[0].context_window, 271000)
  assert.match(readFileSync(file, "utf8"), /tool_output_token_limit = 0/)
})

test("a different Codex home cannot discard ownership of the original catalog", t => {
  const { sync, home, file, catalog } = setup(t)
  const other = join(home, "other")
  mkdirSync(other)
  assert.equal(sync(rules).status, "applied")
  assert.equal(sync({}, { CODEX_HOME: other }).status, "off")
  assert.equal(existsSync(catalog), true)
  assert.equal(sync({}).status, "off")
  assert.equal(existsSync(catalog), false)
  assert.equal(readFileSync(file, "utf8"), original)
})

test("a symlinked parent points to the same managed catalog for cleanup", t => {
  const { sync, home, file, catalog } = setup(t)
  const alias = join(home, "alias")
  symlinkSync(home, alias, "dir")
  assert.equal(sync(rules).status, "applied")
  assert.equal(sync({}, { CODEX_HOME: join(alias, ".codex") }).status, "off")
  assert.equal(existsSync(catalog), false)
  assert.equal(readFileSync(file, "utf8"), original)
})

test("an earlier receipt is adopted only in the home with the matching catalog", t => {
  const { sync, home, file, catalog, store } = setup(t)
  const legacy = join(store, "codex-models.json")
  const other = join(home, "other")
  mkdirSync(other)
  assert.equal(sync(rules).status, "applied")
  const scoped = join(store, `codex-models-${hash(catalog)}.json`)
  writeFileSync(legacy, readFileSync(scoped))
  rmSync(scoped)
  assert.equal(sync({}, { CODEX_HOME: other }).status, "off")
  assert.equal(existsSync(legacy), true)
  assert.equal(sync(rules).status, "applied")
  assert.equal(existsSync(legacy), false)
  assert.equal(sync({}).status, "off")
  assert.equal(existsSync(catalog), false)
  assert.equal(readFileSync(file, "utf8"), original)
})

test("sync waits for provider probes before taking the writer and stops if unpaired", async t => {
  const { home, source, catalog, file } = setup(t)
  rmSync(source)
  const env = { EVERYPLACE_TEST_HOME: home }
  const where = paths(env)
  const config = { server: "https://example.test", token: "token", workspaceId: "ws_test", machineId: "mc_test" }
  mkdirSync(where.data, { recursive: true })
  writeFileSync(where.config, JSON.stringify(config))
  const oldPath = process.env.PATH
  process.env.PATH = home + ":" + oldPath
  t.after(() => { process.env.PATH = oldPath })
  writeFileSync(join(home, "codex"), `#!/usr/bin/env node
    if (process.argv[2] !== "debug") process.exit(1)
    require("node:fs").unlinkSync(${JSON.stringify(where.config)})
    require("node:fs").writeFileSync(1, JSON.stringify({ models: [${JSON.stringify(astra)}] }))
  `, { mode: 0o700 })
  t.mock.method(globalThis, "fetch", async () => Response.json({ revision: 1, items: [], modelRules: rules }))
  await assert.rejects(syncOnce({ config, where, since: -1, applied: -1, env, log() {} }), /Pairing changed/)
  assert.equal(existsSync(catalog), false)
  assert.equal(readFileSync(file, "utf8"), original)
  assert.equal(existsSync(join(where.data, "sync-revision.db")), false)
})

test("watch refreshes the provider behind a managed catalog and retains it offline", t => {
  const { home, sync, source, file, catalog } = setup(t)
  const bin = join(home, "bin")
  mkdirSync(bin)
  const codex = join(bin, "codex")
  const oldPath = process.env.PATH
  process.env.PATH = bin + ":" + oldPath
  t.after(() => { process.env.PATH = oldPath })
  const hits = join(home, "calls")
  const fallback = { models: [sol] }
  const auth = join(home, ".codex/auth.json")
  let settings = `cli_auth_credentials_store = "auto"\n${original}`
  const probe = (body: string) => writeFileSync(codex, `#!/usr/bin/env node
    const fs = require("node:fs")
    const print = catalog => fs.writeFileSync(1, JSON.stringify(catalog))
    fs.appendFileSync(${JSON.stringify(hits)}, "x")
    const dir = process.env.CODEX_HOME
    if (process.argv.slice(2, 6).join(" ") !== 'debug models -c cli_auth_credentials_store="ephemeral"' ||
        fs.readFileSync(dir + "/config.toml", "utf8") !== ${JSON.stringify(settings)} ||
        fs.existsSync(dir + "/auth.json") ||
        !fs.readFileSync(${JSON.stringify(file)}, "utf8").includes("model_catalog_json")) process.exit(1)
    if (process.argv[6] === "--bundled") {
      print(${JSON.stringify(fallback)})
      process.exit(0)
    }
    ${body}
  `, { mode: 0o700 })
  writeFileSync(auth, "local only")
  writeFileSync(file, settings)
  const next = { ...astra, slug: "gpt-7-astra" }
  const fresh = { models: [astra, next, { ...sol, context_window: 600000 }] }
  probe(`fs.writeFileSync(dir + "/models_cache.json", JSON.stringify(${JSON.stringify(fresh)}))
    print(${JSON.stringify(fresh)})`)
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  assert.equal(sync(rules).status, "applied")
  const active = readFileSync(file, "utf8")
  assert.equal(existsSync(hits), false)
  const stale = readFileSync(source, "utf8")
  t.mock.timers.tick(301000)
  assert.equal(sync(rules).status, "applied")
  const updated = readFileSync(catalog, "utf8")
  assert.deepEqual(JSON.parse(updated).models.map((m: typeof astra) => m.context_window), [271000, 271000, 600000])
  assert.equal(readFileSync(file, "utf8"), active)
  assert.equal(readFileSync(source, "utf8"), stale)
  const cacheless = { models: [astra, next, { ...sol, context_window: 700000 }] }
  probe(`print(${JSON.stringify(cacheless)})`)
  t.mock.timers.tick(301000)
  assert.equal(sync(rules).status, "applied")
  assert.equal(readFileSync(hits, "utf8"), "xxx")
  const refreshed = readFileSync(catalog, "utf8")
  assert.deepEqual(JSON.parse(refreshed).models.map((m: typeof astra) => m.context_window), [271000, 271000, 700000])
  settings = "# unrelated edit\n" + settings
  writeFileSync(file, "# unrelated edit\n" + active)
  probe(`print(${JSON.stringify(fallback)})`)
  assert.equal(sync(rules).status, "applied")
  assert.equal(sync(rules).status, "applied")
  assert.equal(readFileSync(hits, "utf8"), "xxxxx")
  assert.equal(readFileSync(catalog, "utf8"), refreshed)
  t.mock.timers.tick(1000)
  const signedIn = { models: [...cacheless.models, { ...astra, slug: "gpt-8-astra" }] }
  writeFileSync(source, JSON.stringify(signedIn))
  utimesSync(source, new Date(), new Date())
  assert.equal(sync(rules).status, "applied")
  assert.equal(readFileSync(hits, "utf8"), "xxxxx")
  assert.deepEqual(JSON.parse(readFileSync(catalog, "utf8")).models.at(-1), {
    ...signedIn.models.at(-1), context_window: 271000, max_context_window: 271000, auto_compact_token_limit: 230000,
  })
  assert.equal(readFileSync(auth, "utf8"), "local only")
  assert.equal(sync({}).status, "off")
  assert.equal(existsSync(join(home, `store/codex-provider-${hash(catalog)}.json`)), false)
})

test("refreshProviderModels updates the provider snapshot asynchronously and syncModels reuses it without spawning", async t => {
  const { home, store, source, catalog, sync } = setup(t)
  const bin = join(home, "bin")
  mkdirSync(bin)
  const hits = join(home, "hits")
  const fresh = { models: [astra, { ...sol, context_window: 650000 }] }
  writeFileSync(join(bin, "codex"), `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
fs.appendFileSync(${JSON.stringify(hits)}, "x")
fs.writeFileSync(path.join(process.env.CODEX_HOME, "models_cache.json"), ${JSON.stringify(JSON.stringify(fresh))})
console.log(${JSON.stringify(JSON.stringify(fresh))})
`, { mode: 0o755 })
  const originalPath = process.env.PATH
  process.env.PATH = `${bin}:${originalPath ?? ""}`
  t.after(() => { process.env.PATH = originalPath })

  const old = new Date(Date.now() - 600_000)
  utimesSync(source, old, old)
  const prefetched = await refreshProviderModels({ home, store, agentEnv: {} }, rules)
  assert.deepEqual(prefetched, { refreshed: true })
  assert.equal(readFileSync(hits, "utf8"), "x")
  // syncModels uses the refreshed snapshot without spawning codex synchronously.
  const first = sync(rules)
  assert.equal(first.status, "applied")
  assert.equal(readFileSync(hits, "utf8"), "x")
  assert.deepEqual(JSON.parse(readFileSync(catalog, "utf8")).models.map((m: typeof astra) => m.context_window), [271000, 650000])
  // Subsequent quiet calls hit the stamp cache and return identical output.
  assert.deepEqual(sync(rules), first)
  assert.equal(readFileSync(hits, "utf8"), "x")
  // Touching models_cache.json invalidates the stamp cache immediately.
  const updated = { models: [astra, { ...sol, context_window: 720000 }] }
  writeFileSync(source, JSON.stringify(updated))
  utimesSync(source, new Date(), new Date())
  assert.equal(sync(rules).status, "applied")
  assert.deepEqual(JSON.parse(readFileSync(catalog, "utf8")).models.map((m: typeof astra) => m.context_window), [271000, 720000])
  assert.equal(existsSync(catalog), true)
})

test("models caches --bundled output by codex binary stat and invalidates when the binary changes", async t => {
  const { home, store, source, catalog } = setup(t)
  const data = join(home, "data")
  const bin = join(home, "bin")
  mkdirSync(bin)
  const codex = join(bin, "codex")
  const logFile = join(home, "codex-calls.log")
  const bundledV1 = { models: [sol] }
  const bundledV2 = { models: [sol, luna] }
  const liveV1 = { models: [astra, { ...sol, context_window: 680000 }] }
  const writeCodex = (bundled: object, live: object) => writeFileSync(codex, `#!/usr/bin/env node
const fs = require("node:fs")
const isBundled = process.argv.includes("--bundled")
fs.appendFileSync(${JSON.stringify(logFile)}, isBundled ? "B" : "L")
fs.writeFileSync(1, JSON.stringify(isBundled ? ${JSON.stringify(bundled)} : ${JSON.stringify(live)}))
`, { mode: 0o755 })
  writeCodex(bundledV1, liveV1)
  const originalPath = process.env.PATH
  process.env.PATH = `${bin}:${originalPath ?? ""}`
  t.after(() => { process.env.PATH = originalPath })

  const where = { home, store, data, agentEnv: {} }
  const cacheFile = join(data, "codex-bundled-cache.json")
  const old = new Date(Date.now() - 600_000)
  utimesSync(source, old, old)

  // First stale refresh misses --bundled cache -> runs live ("L") then --bundled ("B") and writes cache.
  await refreshProviderModels(where, rules)
  assert.equal(readFileSync(logFile, "utf8"), "LB")
  assert.equal(existsSync(cacheFile), true)
  assert.equal(syncModels(where, rules).status, "applied")
  assert.deepEqual(JSON.parse(readFileSync(catalog, "utf8")).models.map((m: typeof astra) => m.context_window), [271000, 680000])

  // Second stale refresh with the SAME codex binary hits the --bundled cache -> runs ONLY live ("L"), zero --bundled spawn!
  const snapshot = join(store, `codex-provider-${hash(catalog)}.json`)
  writeFileSync(snapshot, JSON.stringify({ configHash: hash(original), checkedAt: Date.now() - 600_000, models: [astra, sol] }))
  await refreshProviderModels(where, rules)
  assert.equal(readFileSync(logFile, "utf8"), "LBL")

  // Corrupt cache falls back cleanly to spawning --bundled.
  writeFileSync(cacheFile, "{corrupt")
  writeFileSync(snapshot, JSON.stringify({ configHash: hash(original), checkedAt: Date.now() - 600_000, models: [astra, sol] }))
  await refreshProviderModels(where, rules)
  assert.equal(readFileSync(logFile, "utf8"), "LBLLB")

  // Updating the codex binary invalidates the cache immediately -> re-runs --bundled ("LB").
  writeCodex(bundledV2, { models: [astra, { ...sol, context_window: 740000 }] })
  writeFileSync(snapshot, JSON.stringify({ configHash: hash(original), checkedAt: Date.now() - 600_000, models: [astra, sol] }))
  await refreshProviderModels(where, rules)
  assert.equal(readFileSync(logFile, "utf8"), "LBLLBLB")
  assert.equal(syncModels(where, rules).status, "applied")
  assert.deepEqual(JSON.parse(readFileSync(catalog, "utf8")).models.map((m: typeof astra) => m.context_window), [271000, 740000])
})

function countingCodex(t: TestContext, home: string, models: object[], body = "") {
  const bin = join(home, "bin")
  const hits = join(home, "hits")
  mkdirSync(bin)
  writeFileSync(hits, "")
  writeFileSync(join(bin, "codex"), `#!/usr/bin/env node
const fs = require("node:fs")
fs.appendFileSync(${JSON.stringify(hits)}, "x")
${body}
const catalog = ${JSON.stringify(JSON.stringify({ models }))}
fs.writeFileSync(process.env.CODEX_HOME + "/models_cache.json", catalog)
fs.writeFileSync(1, catalog)
`, { mode: 0o755 })
  const originalPath = process.env.PATH
  process.env.PATH = `${bin}:${originalPath ?? ""}`
  t.after(() => { process.env.PATH = originalPath })
  return () => readFileSync(hits, "utf8").length
}

test("a locally edited catalog never starts Codex until its ownership is restored", async t => {
  const { home, store, source, catalog, file, sync } = setup(t)
  const spawns = countingCodex(t, home, [astra, { ...sol, context_window: 650000 }])
  const where = { home, store, agentEnv: {} }
  const receipt = join(store, `codex-models-${hash(catalog)}.json`)
  assert.equal(sync(rules).status, "applied")
  const owned = readFileSync(catalog, "utf8")
  const config = readFileSync(file, "utf8")
  const old = new Date(Date.now() - 600_000)
  utimesSync(source, old, old)

  writeFileSync(file, original)
  const detached = await refreshProviderModels(where, rules)
  assert.equal(syncModels(where, rules, detached).status, "conflict")
  assert.equal(spawns(), 0)
  writeFileSync(file, config)

  writeFileSync(catalog, `${owned} `)
  for (let i = 0; i < 2; i++) {
    const prefetched = await refreshProviderModels(where, rules)
    assert.deepEqual(syncModels(where, rules, prefetched), { status: "conflict", models: [] })
  }
  assert.equal(spawns(), 0)
  assert.equal(readFileSync(catalog, "utf8"), `${owned} `)
  assert.equal(readFileSync(file, "utf8"), config)
  assert.equal(readFileSync(receipt, "utf8"), hash(owned))

  rmSync(catalog)
  const missing = await refreshProviderModels(where, rules)
  assert.equal(syncModels(where, rules, missing).status, "conflict")
  assert.equal(spawns(), 0)

  rmSync(receipt)
  const dangling = await refreshProviderModels(where, rules)
  assert.equal(syncModels(where, rules, dangling).status, "conflict")
  assert.equal(spawns(), 0)

  writeFileSync(receipt, hash(owned))
  writeFileSync(catalog, owned)
  const prefetched = await refreshProviderModels(where, rules)
  assert.deepEqual(prefetched, { refreshed: true })
  assert.equal(syncModels(where, rules, prefetched).status, "applied")
  assert.equal(spawns(), 1)
  const updated = readFileSync(catalog, "utf8")
  assert.deepEqual(JSON.parse(updated).models.map((m: typeof astra) => m.context_window), [271000, 650000])
  assert.equal(readFileSync(receipt, "utf8"), hash(updated))
})

test("a catalog edited while Codex runs stays untouched", async t => {
  const { home, store, source, catalog, sync } = setup(t)
  const where = { home, store, agentEnv: {} }
  const spawns = countingCodex(t, home, [astra, { ...sol, context_window: 650000 }], `fs.appendFileSync(${JSON.stringify(catalog)}, " ")`)
  assert.equal(sync(rules).status, "applied")
  const owned = readFileSync(catalog, "utf8")
  const old = new Date(Date.now() - 600_000)
  utimesSync(source, old, old)

  const prefetched = await refreshProviderModels(where, rules)
  assert.deepEqual(prefetched, { refreshed: true })
  assert.equal(syncModels(where, rules, prefetched).status, "conflict")
  assert.equal(readFileSync(catalog, "utf8"), `${owned} `)
  assert.equal(spawns(), 1)

  // Without a prefetch, Codex runs under the lock and the edit lands between the check and the write.
  writeFileSync(catalog, owned)
  rmSync(join(store, `codex-provider-${hash(catalog)}.json`))
  assert.equal(sync(rules).status, "conflict")
  assert.equal(readFileSync(catalog, "utf8"), `${owned} `)
  assert.equal(spawns(), 2)
})

test("a provider switch after a native cache hit forces a probe", async t => {
  const { home, file, sync } = setup(t)
  const spawns = countingCodex(t, home, [astra])
  assert.equal(sync(rules).status, "applied")
  assert.equal(spawns(), 0)
  writeFileSync(file, `model_provider = "other"\n${readFileSync(file, "utf8")}`)
  assert.equal(sync(rules).status, "applied")
  assert.equal(spawns(), 1)
})

test("a failed provider switch detaches the old owned catalog", async t => {
  const { home, file, store, sync, catalog } = setup(t)
  const spawns = countingCodex(t, home, [], "process.exit(1)")
  assert.equal(sync(rules).status, "applied")
  writeFileSync(file, `model_provider = "other"\n${readFileSync(file, "utf8")}`)
  const prefetched = await refreshProviderModels({ home, store }, rules)
  assert.equal(syncModels({ home, store }, rules, prefetched).status, "unavailable")
  assert.equal(spawns(), 1)
  assert.equal(readFileSync(file, "utf8"), `model_provider = "other"\n${original}`)
  assert.equal(existsSync(catalog), false)
})

test("a failed retry after a provider switch during a stale native probe ignores old models", async t => {
  const { home, file, store, source, catalog, sync } = setup(t)
  utimesSync(source, 1, 1)
  const spawns = countingCodex(t, home, [], `
fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify('model_provider = "other"\n' + original)})
process.exit(1)
`)
  await refreshProviderModels({ home, store }, rules)
  assert.equal(sync(rules).status, "unavailable")
  assert.equal(existsSync(catalog), false)
  assert.equal(spawns(), 2)
})

for (const native of ["missing", "older"]) {
  test(`an offline upgrade can reuse a legacy snapshot when the native cache is ${native}`, t => {
    const { home, file, store, sync, catalog, source } = setup(t)
    countingCodex(t, home, [], "process.exit(1)")
    if (native === "missing") rmSync(source)
    else {
      writeFileSync(source, JSON.stringify({ models: [sol] }))
      utimesSync(source, 1, 1)
    }
    mkdirSync(store)
    const snapshot = join(store, `codex-provider-${hash(catalog)}.json`)
    writeFileSync(snapshot, JSON.stringify({ checkedAt: Math.ceil(statSync(file).mtimeMs), models: [astra] }))
    assert.equal(sync(rules).status, "applied")
    assert.equal(JSON.parse(readFileSync(snapshot, "utf8")).configHash, hash(original))
  })
}

test("a provider switch retries a failed prefetch with an unchanged cache", async t => {
  const { home, store, source, file } = setup(t)
  const where = { home, store }
  const spawns = countingCodex(t, home, [astra], `
if (!fs.readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8").includes("model_provider")) process.exit(1)
`)
  rmSync(source)
  const prefetched = await refreshProviderModels(where, rules)
  assert.equal(prefetched?.probeFailed, true)
  writeFileSync(file, `model_provider = "other"\n${original}`)
  assert.equal(syncModels(where, rules, prefetched).status, "applied")
  assert.equal(spawns(), 2)
})

test("a provider switch after prefetch forces a new probe under the lock", async t => {
  const { home, store, source, file } = setup(t)
  const where = { home, store, agentEnv: {} }
  const spawns = countingCodex(t, home, [astra, luna])
  rmSync(source)
  const prefetched = await refreshProviderModels(where, rules)
  assert.deepEqual(prefetched, { refreshed: true })
  writeFileSync(source, JSON.stringify({ models: [sol] }))
  writeFileSync(file, `model_provider = "other"\n${original}`)
  assert.equal(syncModels(where, rules, prefetched).status, "applied")
  assert.equal(spawns(), 2)
  await refreshProviderModels(where, rules)
  assert.equal(spawns(), 2)
})

for (const mode of ["synchronous", "asynchronous"]) {
  test(`a provider switch during a ${mode} probe forces a new probe`, async t => {
    const { home, store, source, file, sync } = setup(t)
    const spawns = countingCodex(t, home, [astra, luna], `
const file = ${JSON.stringify(file)}
const config = fs.readFileSync(file, "utf8")
if (!config.includes("model_provider")) fs.writeFileSync(file, 'model_provider = "other"\\n' + config)
`)
    assert.equal(sync(rules).status, "applied")
    rmSync(source)
    if (mode === "synchronous") assert.equal(sync(rules).status, "conflict")
    else await refreshProviderModels({ home, store }, rules)
    assert.equal(spawns(), 1)
    assert.equal(sync(rules).status, "applied")
    assert.equal(spawns(), 2)
  })
}

test("detaching the catalog during a synchronous probe prevents replacement", t => {
  const { home, store, source, catalog, file, sync } = setup(t)
  countingCodex(t, home, [astra, luna], `fs.writeFileSync(${JSON.stringify(file)}, "")`)
  assert.equal(sync(rules).status, "applied")
  const owned = readFileSync(catalog, "utf8")
  rmSync(source)
  assert.equal(sync(rules).status, "conflict")
  assert.equal(readFileSync(file, "utf8"), "")
  assert.equal(readFileSync(catalog, "utf8"), owned)
  assert.equal(readFileSync(join(store, `codex-models-${hash(catalog)}.json`), "utf8"), hash(owned))
})

for (const [outcome, models] of [["unchanged", [astra, sol]], ["removed", [sol]]] as const) {
  test(`an edit during a synchronous probe survives when the catalog would be ${outcome}`, t => {
    const { home, store, source, catalog, file, sync } = setup(t)
    countingCodex(t, home, [...models], `fs.appendFileSync(${JSON.stringify(catalog)}, " ")`)
    assert.equal(sync(rules).status, "applied")
    const owned = readFileSync(catalog, "utf8")
    const config = readFileSync(file, "utf8")
    rmSync(source)
    assert.equal(sync(rules).status, "conflict")
    assert.equal(readFileSync(catalog, "utf8"), `${owned} `)
    assert.equal(readFileSync(file, "utf8"), config)
    assert.equal(readFileSync(join(store, `codex-models-${hash(catalog)}.json`), "utf8"), hash(owned))
  })
}

test("a future fetched_at cannot keep a stale provider snapshot fresh", async t => {
  const { home, store, source, catalog } = setup(t)
  const spawns = countingCodex(t, home, [astra, sol])
  rmSync(source)
  mkdirSync(store)
  const snapshot = join(store, `codex-provider-${hash(catalog)}.json`)
  writeFileSync(snapshot, JSON.stringify({
    configHash: hash(original),
    checkedAt: Date.now() - 600_000,
    fetched_at: new Date(Date.now() + 600_000).toISOString(),
    models: [sol],
  }))
  assert.deepEqual(await refreshProviderModels({ home, store, agentEnv: {} }, rules), { refreshed: true })
  assert.equal(spawns(), 1)
})

test("invalid snapshot fields cannot hide a valid native catalog", t => {
  const { store, catalog, sync } = setup(t)
  mkdirSync(store)
  const snapshot = join(store, `codex-provider-${hash(catalog)}.json`)
  for (const saved of [
    { checkedAt: Date.now() + 1000, models: [{}] },
    { checkedAt: Date.now() + 600_000, models: [sol] },
    { models: [sol] },
  ]) {
    writeFileSync(snapshot, JSON.stringify({ configHash: hash(original), ...saved }))
    assert.equal(sync(rules).status, "applied")
  }
})

test("a corrupt provider snapshot counts as absent, and an unreadable one is still reported", async t => {
  const broken = setup(t)
  const healthy = setup(t)
  const snapshot = join(broken.store, `codex-provider-${hash(broken.catalog)}.json`)
  mkdirSync(broken.store)
  writeFileSync(snapshot, '{"checkedAt":1,"models":[')
  const report = broken.sync(rules)
  assert.equal(report.status, "applied")
  assert.deepEqual(report, healthy.sync(rules))
  assert.equal(readFileSync(broken.catalog, "utf8"), readFileSync(healthy.catalog, "utf8"))
  assert.equal(readFileSync(broken.file, "utf8").replaceAll(broken.home, healthy.home), readFileSync(healthy.file, "utf8"))
  const receipt = ({ store, catalog }: typeof broken) => readFileSync(join(store, `codex-models-${hash(catalog)}.json`), "utf8")
  assert.equal(receipt(broken), receipt(healthy))

  // Without a native catalog, the next refresh replaces the corrupt snapshot.
  const spawns = countingCodex(t, broken.home, [astra, sol])
  rmSync(broken.source)
  assert.deepEqual(await refreshProviderModels({ home: broken.home, store: broken.store, agentEnv: {} }, rules), { refreshed: true })
  assert.equal(spawns(), 1)
  assert.deepEqual(JSON.parse(readFileSync(snapshot, "utf8")).models, [astra, sol])

  rmSync(snapshot)
  mkdirSync(snapshot)
  assert.deepEqual(broken.sync(rules), { status: "unavailable", models: [] })
})
