import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { createCli } from "whocalls/cli"
import * as files from "../cli/src/files.mjs"
import { main } from "../cli/src/main.mjs"
import { cliRegistry } from "../cli/src/operations-cli.mjs"
import { registry } from "../cli/src/operations.mjs"
import * as skillFiles from "../cli/src/skill-files.mjs"
import * as itemRules from "../shared/item-rules.ts"

const execFileAsync = promisify(execFile)
const FORBIDDEN = /\.ts$|[/\\]yaml[/\\]|skillrc|sidecars\.mjs|fleethosts|workflows\.mjs|bundle-files\.mjs|bundle-update\.mjs/

async function loadedUrls(code, env = {}) {
  const script = `
    import { registerHooks } from "node:module"
    const urls = []
    registerHooks({
      resolve(specifier, context, next) {
        const res = next(specifier, context)
        urls.push(res.url)
        return res
      },
    })
    ${code}
    process.stdout.write("\\n__LOADED__:" + JSON.stringify(urls) + "\\n")
  `
  const { stdout: out } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  })
  const marker = out.lastIndexOf("\n__LOADED__:")
  assert.notEqual(marker, -1, "expected loaded module list")
  return {
    stdout: out.slice(0, marker),
    urls: JSON.parse(out.slice(marker + "\n__LOADED__:".length)),
  }
}

describe("cli-startup", { concurrency: 6 }, () => {

test("files.MAX_BODY stays in sync with shared skill and item limits", () => {
  assert.equal(files.MAX_BODY, skillFiles.MAX_BODY)
  assert.equal(files.MAX_BODY, itemRules.MAX_BODY)
})

test("cliRegistry exposes the exact same CLI surface as the full operations registry", () => {
  const app = { grants: new Set(), upload: async () => ({}) }
  const full = createCli(registry, { context: () => ({ app }) }).surface()
  const slim = createCli(cliRegistry, { context: () => ({ app }) }).surface()
  assert.deepEqual(slim, full)
})

test("CLI entry modules do not eagerly load .ts, yaml, skillrc, sidecars, fleethosts or workflows", async () => {
  const modules = [
    "../cli/src/files.mjs",
    "../cli/src/bundles.mjs",
    "../cli/src/bundle-transfer.mjs",
    "../cli/src/skills.mjs",
    "../cli/src/triage.mjs",
    "../cli/src/operations-cli.mjs",
    "../cli/src/link.mjs",
  ]
  for (const rel of modules) {
    const href = new URL(rel, import.meta.url).href
    const { urls } = await loadedUrls(`await import(${JSON.stringify(href)})`)
    const unexpected = urls.filter(url => FORBIDDEN.test(url))
    assert.deepEqual(unexpected, [], `${rel} loaded unexpected modules: ${unexpected.join(", ")}`)
  }
})

test("help and guide commands skip heavy modules and .ts stripping", async () => {
  const mainHref = new URL("../cli/src/main.mjs", import.meta.url).href
  const cases = [
    [["bundles", "--help"], /everyplace bundles list/],
    [["skills", "--help"], /Manage Everyplace skills/],
    [["org", "--help"], /Manage organizations/],
    [["triage", "--help"], /everyplace triage \[--json \| --guide\]/],
    [["triage", "--guide"], /everyplace triage --json/],
    [["usage", "--help"], /everyplace usage:/],
    [["decisions", "--help"], /everyplace decisions:/],
    [["status", "--help"], /everyplace: your Everyplace skills/],
  ]
  for (const [argv, pattern] of cases) {
    const { stdout, urls } = await loadedUrls(`
      const { main } = await import(${JSON.stringify(mainHref)})
      const code = await main(${JSON.stringify(argv)})
      if (code !== 0) throw new Error("unexpected exit code " + code)
    `)
    assert.match(stdout, pattern, argv.join(" "))
    const unexpected = urls.filter(url => FORBIDDEN.test(url))
    assert.deepEqual(unexpected, [], `${argv.join(" ")} loaded unexpected modules: ${unexpected.join(", ")}`)
  }
})

test("bundles identity and list skip fleethosts, bundle-files, yaml and .ts while preserving safety checks", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-startup-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  mkdirSync(data, { recursive: true })
  const machineId = "mc_" + "a".repeat(32)
  writeFileSync(join(data, "config.json"), JSON.stringify({ machineId, server: "https://example.test", token: "tok" }))
  const mainHref = new URL("../cli/src/main.mjs", import.meta.url).href
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }

  for (const [argv, expected] of [
    [["bundles", "identity"], machineId],
    [["bundles", "list"], ""],
  ]) {
    const { stdout, urls } = await loadedUrls(`
      const { main } = await import(${JSON.stringify(mainHref)})
      const code = await main(${JSON.stringify(argv)})
      if (code !== 0) throw new Error("unexpected exit code " + code)
    `, env)
    assert.equal(stdout.trim(), expected)
    const unexpected = urls.filter(url => FORBIDDEN.test(url))
    assert.deepEqual(unexpected, [], `${argv.join(" ")} loaded unexpected modules: ${unexpected.join(", ")}`)
  }

  // Bad condition: symlinked private/bundles store is still rejected.
  const outside = join(home, "outside")
  mkdirSync(outside)
  symlinkSync(outside, join(data, "private"))
  await assert.rejects(main(["bundles", "list"], { env, log() {} }), /Unsafe bundle store/)
  await assert.rejects(main(["bundles", "identity"], { env, log() {} }), /Unsafe bundle store/)
})

test("cli entrypoint runs help commands cleanly", async () => {
  const entry = fileURLToPath(new URL("../cli/bin/everyplace.mjs", import.meta.url))
  for (const args of [["bundles", "--help"], ["skills", "--help"], ["org", "--help"], ["triage", "--help"], ["usage", "--help"], ["decisions", "--help"]]) {
    const { stdout: out } = await execFileAsync(process.execPath, [entry, ...args], { encoding: "utf8" })
    assert.ok(out.length > 10, args.join(" "))
  }
})

test("doctor-mcp, setup, ensure-claude-launcher and triage --json skip skillrc, yaml, antigravity and teleproxy-commands", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-cold-imports-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const heavy = /[/\\]yaml[/\\]|skillrc|antigravity\.mjs|teleproxy-commands|@everyplace\/teleproxy\/dist\/src\/(commands|serve|claude\.js)/

  for (const rel of ["../cli/src/doctor-mcp.mjs", "../cli/src/setup.mjs", "../cli/src/ensure-claude-launcher.mjs"]) {
    const href = new URL(rel, import.meta.url).href
    const { urls } = await loadedUrls(`await import(${JSON.stringify(href)})`)
    const unexpected = urls.filter(url => heavy.test(url) || (rel.endsWith("setup.mjs") && url === "node:http"))
    assert.deepEqual(unexpected, [], `${rel} loaded unexpected modules: ${unexpected.join(", ")}`)
  }

  // Running doctorMcp, machineSetup, ensureClaudeLauncher and triage --json stays off the heavy graph too.
  const mainHref = new URL("../cli/src/main.mjs", import.meta.url).href
  const launcherHref = new URL("../cli/src/ensure-claude-launcher.mjs", import.meta.url).href
  const pool = join(home, "pool")
  const { stdout, urls } = await loadedUrls(`
    const { main } = await import(${JSON.stringify(mainHref)})
    const { ensureClaudeLauncher } = await import(${JSON.stringify(launcherHref)})
    ensureClaudeLauncher(${JSON.stringify(pool)})
    const code = await main(["triage", "--json"])
    if (code !== 0) throw new Error("unexpected exit code " + code)
  `, { EVERYPLACE_TEST_HOME: home })
  assert.ok(JSON.parse(stdout).mcp)
  const unexpected = urls.filter(url => heavy.test(url))
  assert.deepEqual(unexpected, [], `triage/ensureClaudeLauncher loaded unexpected modules: ${unexpected.join(", ")}`)
})

test("settings.mjs skips yaml and setup.mjs, migrate.mjs skips yaml on plain skills/profiles, and non-enrolled sync skips settings.mjs", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-settings-isolation-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const settingsHref = new URL("../cli/src/settings.mjs", import.meta.url).href
  const migrateHref = new URL("../cli/src/migrate.mjs", import.meta.url).href
  const mainHref = new URL("../cli/src/main.mjs", import.meta.url).href

  // 1. settings.mjs never loads yaml, setup.mjs, claude-launch.mjs or skill-counts.mjs.
  const settingsLoad = await loadedUrls(`await import(${JSON.stringify(settingsHref)})`)
  const settingsBad = settingsLoad.urls.filter(url => /[/\\]yaml[/\\]|setup\.mjs|claude-launch\.mjs|skill-counts\.mjs/.test(url))
  assert.deepEqual(settingsBad, [], `settings.mjs loaded unexpected modules: ${settingsBad.join(", ")}`)

  // 2. migrate.mjs never loads yaml on plain skills and --profiles JSON, and lazy-loads yaml on complex frontmatter.
  const skillDir = join(home, ".claude", "skills", "plain-skill")
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, "SKILL.md"), "---\nname: plain-skill\ndescription: Simple skill\n---\nBody\n")
  const profilesFile = join(home, "profiles.json")
  writeFileSync(profilesFile, JSON.stringify({ Work: ["plain-skill"] }))
  const store = join(home, "store")
  mkdirSync(store, { recursive: true })
  const plainMigrate = await loadedUrls(`
    const { inventory } = await import(${JSON.stringify(migrateHref)})
    const report = inventory({ home: ${JSON.stringify(home)}, store: ${JSON.stringify(store)}, profile: "Work", profiles: ${JSON.stringify(profilesFile)} })
    process.stdout.write(JSON.stringify(report.skills.map(s => ({ name: s.name, problems: s.problems }))))
  `)
  assert.deepEqual(JSON.parse(plainMigrate.stdout), [{ name: "plain-skill", problems: [] }])
  assert.deepEqual(plainMigrate.urls.filter(url => /node_modules[/\\]yaml[/\\]/.test(url)), [], "plain migrate should not load yaml")

  const complexMigrate = await loadedUrls(`
    const { parseSkillFrontmatter } = await import(${JSON.stringify(migrateHref)})
    process.stdout.write(JSON.stringify(parseSkillFrontmatter("name: complex\\ndescription: >\\n  Folded text")))
  `)
  assert.deepEqual(JSON.parse(complexMigrate.stdout), { valid: true, name: "complex" })
  assert.ok(complexMigrate.urls.some(url => /node_modules[/\\]yaml[/\\]/.test(url)), "complex frontmatter should lazy-load yaml")

  // 3. Cold non-enrolled syncOnce skips importing settings.mjs on both enforce-only and item-apply responses.
  const data = join(home, "data")
  mkdirSync(data, { recursive: true })
  const configFile = join(data, "config.json")
  const config = { server: "https://example.test", workspaceId: "ws_1", machineId: "mc_1", token: "tok" }
  writeFileSync(configFile, JSON.stringify(config))
  const syncLoad = await loadedUrls(`
    const { syncOnce } = await import(${JSON.stringify(mainHref)})
    const where = { config: ${JSON.stringify(configFile)}, data: ${JSON.stringify(data)}, store: ${JSON.stringify(store)}, home: ${JSON.stringify(home)}, agentEnv: {} }
    const responses = [
      { revision: 1 },
      { revision: 2, items: [{ kind: "skill", name: "hello", body: "---\\nname: hello\\ndescription: hi\\n---\\n" }] },
      { revision: 2 },
    ]
    globalThis.fetch = async () => Response.json(responses.shift() ?? { revision: 2 })
    const r1 = await syncOnce({ config: ${JSON.stringify(config)}, where, since: 1, applied: 1, log() {}, env: { EVERYPLACE_TEST_HOME: ${JSON.stringify(home)} } })
    const r2 = await syncOnce({ config: ${JSON.stringify(config)}, where, since: -1, applied: -1, log() {}, env: { EVERYPLACE_TEST_HOME: ${JSON.stringify(home)} } })
    process.stdout.write(JSON.stringify([r1, r2]))
  `, { EVERYPLACE_TEST_HOME: home })
  assert.deepEqual(JSON.parse(syncLoad.stdout), [1, 2])
  assert.deepEqual(syncLoad.urls.filter(url => /settings\.mjs/.test(url)), [], "non-enrolled sync should not load settings.mjs")
})

test("gateway-launcher.mjs cold import skips connection-setup, smol-toml, skillrc/io and shared/redaction.ts", async t => {
  const launcherHref = new URL("../cli/src/gateway-launcher.mjs", import.meta.url).href
  const { urls } = await loadedUrls(`await import(${JSON.stringify(launcherHref)})`)
  const unexpected = urls.filter(url => /connection-setup\.mjs|smol-toml|skillrc|shared[/\\]redaction\.ts/.test(url))
  assert.deepEqual(unexpected, [], `gateway-launcher.mjs loaded unexpected modules: ${unexpected.join(", ")}`)

  // insideCheckout stays exported from both files.mjs and connection-setup.mjs and works identically.
  const connSetup = await import("../cli/src/connection-setup.mjs")
  assert.equal(connSetup.insideCheckout, files.insideCheckout)
  const dir = mkdtempSync(join(tmpdir(), "everyplace-inside-checkout-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const nested = join(dir, "a", "b")
  mkdirSync(nested, { recursive: true })
  assert.equal(files.insideCheckout(nested), false)
  mkdirSync(join(dir, ".git"))
  assert.equal(files.insideCheckout(nested), true)
})

test("teleproxy-commands.mjs cold import and poolCommand lazily load only the requested subpath", async () => {
  const cmdHref = new URL("../cli/src/teleproxy-commands.mjs", import.meta.url).href

  // Importing teleproxy-commands.mjs alone loads none of the heavy teleproxy subpaths.
  const cold = await loadedUrls(`await import(${JSON.stringify(cmdHref)})`)
  const eager = cold.urls.filter(url => /(?:packages|@everyplace)\/teleproxy\/dist\/src\/(commands|serve|claude|t3-recovery)\.js/.test(url))
  assert.deepEqual(eager, [], `teleproxy-commands.mjs eagerly loaded: ${eager.join(", ")}`)

  // Calling poolCommand loads commands.js but does NOT load serve.js or t3-recovery.js.
  const callPool = await loadedUrls(`
    const { poolCommand } = await import(${JSON.stringify(cmdHref)})
    try {
      await poolCommand(["status"], {})
    } catch (error) {
      if (!/TELEPROXY_POOL_DIR/.test(error.message)) throw error
    }
  `)
  assert.ok(callPool.urls.some(url => /(?:packages|@everyplace)\/teleproxy\/dist\/src\/commands\.js/.test(url)), "expected poolCommand to load commands.js")
  const unwanted = callPool.urls.filter(url => /(?:packages|@everyplace)\/teleproxy\/dist\/src\/(serve|t3-recovery)\.js/.test(url))
  assert.deepEqual(unwanted, [], `poolCommand loaded unexpected subpaths: ${unwanted.join(", ")}`)
})
})
