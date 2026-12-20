import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { installCodexLauncher } from "../cli/src/accounts.mjs"

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "codex-launch-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const sharedCodex = join(home, ".codex")
  const pool = join(root, "pool")
  const bin = join(root, "bin")
  mkdirSync(sharedCodex, { recursive: true })
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(sharedCodex, "config.toml"), 'model_provider = "teleproxy"\nopenai_base_url = "http://127.0.0.1:8318"\n')
  writeFileSync(join(sharedCodex, "auth.json"), "shared-auth")
  writeFileSync(join(sharedCodex, "models_cache.json"), "shared-cache")

  const fakeCodex = join(bin, "codex")
  writeFileSync(fakeCodex, `#!/usr/bin/env node
const config = require("node:fs").readFileSync((process.env.CODEX_HOME ?? process.env.HOME + "/.codex") + "/config.toml", "utf8")
const override = process.argv.slice(2).find(arg => arg.startsWith("openai_base_url="))
console.log(JSON.stringify({
  endpoint: override ? JSON.parse(override.split("=")[1]) : process.env.OPENAI_BASE_URL ?? config.match(/openai_base_url = "([^"]+)"/)?.[1],
  home: process.env.CODEX_HOME ?? null,
  baseUrl: process.env.OPENAI_BASE_URL ?? null,
  teleproxy: process.env.TELEPROXY_CLIENT_TOKEN ?? null,
  args: process.argv.slice(2),
}))
`)
  chmodSync(fakeCodex, 0o700)

  const launcher = installCodexLauncher(pool)
  const run = (args: string[] = ["app-server"], extraEnv: Record<string, string> = {}) => {
    const out = execFileSync(launcher, args, {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        OPENAI_BASE_URL: "http://127.0.0.1:8318",
        TELEPROXY_CLIENT_TOKEN: "secret",
        ...extraEnv,
      },
    })
    return JSON.parse(out) as { endpoint: string; home: string | null; baseUrl: string | null; teleproxy: string | null; args: string[] }
  }
  return { root, home, sharedCodex, pool, launcher, run }
}

test("a fixed Codex account launches in its shadow home without the Teleproxy service", { skip: process.platform === "win32" }, (t) => {
  const { sharedCodex, pool, run } = fixture(t)
  const shadow = join(pool, "codex", "work")
  mkdirSync(shadow, { recursive: true, mode: 0o700 })
  writeFileSync(join(shadow, "auth.json"), "work-auth", { mode: 0o600 })
  symlinkSync(join(sharedCodex, "models_cache.json"), join(shadow, "models_cache.json"))
  writeFileSync(join(pool, "selection.json"), JSON.stringify({ codex: "work" }))

  const result = run(["app-server", "--flag"])
  assert.equal(result.home, shadow)
  assert.equal(result.endpoint, "https://chatgpt.com/backend-api/codex")
  assert.equal(result.baseUrl, null)
  assert.equal(result.teleproxy, null)
  assert.deepEqual(result.args, [
    "-c", "marketplaces.openai-bundled.source=" + JSON.stringify(join(shadow, ".tmp", "bundled-marketplaces", "openai-bundled")),
    "-c", 'model_provider="openai"',
    "-c", 'openai_base_url="https://chatgpt.com/backend-api/codex"',
    "-c", 'cli_auth_credentials_store="file"',
    "app-server", "--flag",
  ])
  assert.equal(realpathSync(join(shadow, "sessions")), realpathSync(join(sharedCodex, "sessions")))
  assert.equal(readFileSync(join(shadow, "config.toml"), "utf8"), 'model_provider = "teleproxy"\nopenai_base_url = "http://127.0.0.1:8318"\n')
  assert.equal(readFileSync(join(shadow, "auth.json"), "utf8"), "work-auth")
  assert.equal(existsSync(join(shadow, "models_cache.json")), false)
})

test("pinned Codex bypasses proxy profiles and uses file credentials", { skip: process.platform === "win32" }, (t) => {
  const { sharedCodex, pool, run } = fixture(t)
  const shadow = join(pool, "codex", "work")
  mkdirSync(shadow, { recursive: true })
  writeFileSync(join(shadow, "auth.json"), "work-auth")
  writeFileSync(join(pool, "selection.json"), JSON.stringify({ codex: "work" }))
  writeFileSync(join(sharedCodex, "config.toml"), `developer_instructions = """
[context]
"""
profile = "proxy"
cli_auth_credentials_store = "keyring"
[profiles.proxy]
model_provider = "teleproxy"
[profiles.fast]
model_provider = "teleproxy"
`)
  for (const [profile, args] of [["proxy", []], ["fast", ["-p", "fast"]]] as const) {
    const result = run([...args, "app-server"])
    assert.ok(result.args.includes(`profiles.${profile}.model_provider="openai"`))
    assert.ok(result.args.includes('cli_auth_credentials_store="file"'))
  }
})

test("an explicit caller model_provider override is preserved on a pinned Codex account", { skip: process.platform === "win32" }, (t) => {
  const { pool, run } = fixture(t)
  const shadow = join(pool, "codex", "work")
  mkdirSync(shadow, { recursive: true, mode: 0o700 })
  writeFileSync(join(shadow, "auth.json"), "work-auth", { mode: 0o600 })
  writeFileSync(join(pool, "selection.json"), JSON.stringify({ codex: "work" }))

  const result = run(["-c", 'model_provider="custom"', "app-server"])
  assert.equal(result.home, shadow)
  assert.equal(result.args.includes('model_provider="openai"'), false)
  assert.equal(result.args.includes('model_provider="custom"'), true)
})

test("a fixed Codex account that is not signed in says how to go back to Auto", { skip: process.platform === "win32" }, (t) => {
  const { pool, run } = fixture(t)
  writeFileSync(join(pool, "selection.json"), JSON.stringify({ codex: "missing" }))
  assert.throws(
    () => run(["app-server"]),
    (error: { stderr?: string }) => Boolean(error.stderr && /missing.*everyplace accounts use codex auto/.test(error.stderr)),
  )
})

test("a symlinked shadow auth.json is refused without spawning Codex", { skip: process.platform === "win32" }, (t) => {
  const { sharedCodex, pool, run } = fixture(t)
  const shadow = join(pool, "codex", "work")
  mkdirSync(shadow, { recursive: true, mode: 0o700 })
  symlinkSync(join(sharedCodex, "auth.json"), join(shadow, "auth.json"))
  writeFileSync(join(pool, "selection.json"), JSON.stringify({ codex: "work" }))
  assert.throws(
    () => run(["app-server"]),
    (error: { stderr?: string }) => Boolean(error.stderr && /private file/.test(error.stderr)),
  )
})

test("Auto runs plain codex without overriding CODEX_HOME or proxy routing", { skip: process.platform === "win32" }, (t) => {
  const { pool, run } = fixture(t)
  writeFileSync(join(pool, "selection.json"), "{}")
  const result = run(["app-server"])
  assert.equal(result.home, null)
  assert.equal(result.baseUrl, "http://127.0.0.1:8318")
  assert.deepEqual(result.args, ["app-server"])
})
