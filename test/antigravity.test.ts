import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

const add = ["add", "--name", "example", "--", "/bin/false", "gateway", "--allow", "github.github_identity"]
const remove = ["remove", "--name", "example"]

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "antigravity-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, ".gemini/config/mcp_config.json")
  const data = join(home, "data")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  const lines: string[] = []
  const run = (...args: string[]) => main(["antigravity", ...args], { env, log: (s: string) => lines.push(s) })
  const seed = (text: string) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text, { mode: 0o600 })
  }
  const read = () => readFileSync(file, "utf8")
  return { home, file, data, env, run, seed, read, lines }
}

test("Antigravity adds one stdio server with its arguments, then removes only that entry", async t => {
  const { run, seed, read, file, lines } = fixture(t)
  const original = '{"other": 7, "mcpServers": {"executor":{"command":"local","env":{"TOKEN":"private-example"}}}}\n'
  seed(original)
  assert.equal(await run(...add), 0)
  const installed = read()
  assert.ok(installed.includes('"executor":{"command":"local","env":{"TOKEN":"private-example"}}'))
  assert.deepEqual(JSON.parse(installed).mcpServers.example, {
    command: "/bin/false", args: ["gateway", "--allow", "github.github_identity"], disabled: false,
  })
  assert.equal(statSync(file).mode & 0o777, 0o600)
  await run(...add)
  await run("--dry-run", ...remove)
  assert.equal(read(), installed)
  await run(...remove)
  await run(...remove)
  assert.deepEqual(JSON.parse(read()), JSON.parse(original))
  assert.doesNotMatch(lines.join(" "), /private-example|github_identity/)
})

test("dry run writes nothing and a new Antigravity config starts private", async t => {
  const { run, home, file, data, read } = fixture(t)
  await run("--dry-run", ...add)
  await run(...remove)
  assert.equal(existsSync(join(home, ".gemini")), false)
  assert.equal(existsSync(data), false)
  await run(...add.slice(0, 5))
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(read()), { mcpServers: { example: { command: "/bin/false", disabled: false } } })
})

test("Antigravity never adopts, replaces, or removes a pre-existing identical server", async t => {
  const { run, seed, read } = fixture(t)
  const original = JSON.stringify({ mcpServers: { example: { command: "/bin/false", disabled: false } } })
  seed(original)
  await assert.rejects(run(...add.slice(0, 5)), /already has/)
  await assert.rejects(run(...add), /already has/)
  await assert.rejects(run(...remove), /already has/)
  assert.equal(read(), original)
})

test("changing a managed server or its command line requires an explicit resolution", async t => {
  const { run, seed, read } = fixture(t)
  await run(...add)
  await assert.rejects(run(...add, "different"), /already has/)
  const edited = read().replace('"disabled": false', '"disabled": true')
  seed(edited)
  await assert.rejects(run(...remove), /already has/)
  await assert.rejects(run(...add), /already has/)
  assert.equal(read(), edited)
})

test("Antigravity leaves malformed files, locks and symlinks alone", async t => {
  const { file, seed, read, run, home } = fixture(t)
  for (const bad of ["{", '{"mcpServers":false}', '{"mcpServers":{},"mcpServers":{}}']) {
    seed(bad)
    await assert.rejects(run(...add))
    assert.equal(read(), bad)
  }
  seed("{}")
  mkdirSync(file + ".lock")
  await assert.rejects(run(...add), /locked/)
  assert.equal(read(), "{}")
  rmSync(file + ".lock", { recursive: true })
  rmSync(file)
  const foreign = join(home, "foreign.json")
  writeFileSync(foreign, "{}")
  symlinkSync(foreign, file)
  await assert.rejects(run(...add), /links/)
  assert.equal(readFileSync(foreign, "utf8"), "{}")
  rmSync(dirname(file), { recursive: true })
  symlinkSync(home, dirname(file))
  await assert.rejects(run(...add), /links/)
})

test("Antigravity refuses remote commands, invalid names and credential flags", async t => {
  const { run, file, lines } = fixture(t)
  await assert.rejects(run("add", "--name", "../outside", "--", "/bin/false"), /name/)
  await assert.rejects(run("add", "--name", "example", "--", "https://example.test"), /absolute/)
  await assert.rejects(run(...add, "--token", "private-example"), /credentials/)
  await assert.rejects(run(...remove, "--", "/bin/false"), /Remove/)
  assert.equal(existsSync(file), false)
  assert.deepEqual(lines, [])
})

test("migrate inventories Antigravity config without logging command arguments, headers or query values", async t => {
  const { env, seed, read, lines } = fixture(t)
  const original = JSON.stringify({ mcpServers: {
    one: { command: "/bin/false", args: ["private-example"], disabled: false },
    two: { serverUrl: "https://example.test/mcp?token=private-example", headers: { Authorization: "private-example" }, disabled: true },
  } })
  seed(original)
  assert.equal(await main(["migrate", "--json"], { env, log: (s: string) => lines.push(s) }), 0)
  assert.doesNotMatch(lines.join(" "), /private-example|bin\/false/)
  const { mcp } = JSON.parse(lines[0]!)
  assert.equal(mcp.length, 2)
  assert.equal(mcp[0].agent, "antigravity")
  assert.equal(mcp[0].transport, "stdio")
  assert.equal(mcp[0].portable, true)
  assert.equal(mcp[1].transport, "http")
  assert.equal(mcp[1].host, "example.test")
  assert.equal(mcp[1].disabled, true)
  assert.equal(read(), original)
})
