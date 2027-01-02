import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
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
  return { root, home, sharedCodex, pool, bin, launcher, run }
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

test("a Codex account choice that cannot be read is named on stderr, and Codex still starts", { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
  const { pool, home, bin, launcher } = fixture(t)
  const file = join(pool, "selection.json")
  const start = () => {
    const { status, stdout, stderr } = spawnSync(launcher, ["app-server"], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: home } })
    assert.equal(status, 0, stderr)
    assert.equal(JSON.parse(stdout).home, null)
    return stderr
  }
  assert.equal(start(), "")
  writeFileSync(file, "{")
  assert.equal(start(), "")
  chmodSync(file, 0)
  assert.equal(start(), `Could not read ${file}, so Codex ignores any account chosen there and uses its default. Check the file's permissions.\n`)
})

test("codex-launch defers smol-toml and codex-shadow on auto launch and skips smol-toml when config.toml has no profile key", { skip: process.platform === "win32" }, (t) => {
  const { sharedCodex, pool, home, root } = fixture(t)
  const shadow = join(pool, "codex", "work")
  mkdirSync(shadow, { recursive: true, mode: 0o700 })
  writeFileSync(join(shadow, "auth.json"), "work-auth", { mode: 0o600 })

  const moduleUrl = new URL("../cli/src/codex-launch.mjs", import.meta.url).href
  const traceRun = (selection: Record<string, string>, configToml: string, args: string[] = ["app-server"]) => {
    writeFileSync(join(pool, "selection.json"), JSON.stringify(selection))
    writeFileSync(join(sharedCodex, "config.toml"), configToml)
    const script = `
      import { registerHooks } from "node:module"
      const loaded = []
      registerHooks({
        resolve(specifier, context, nextResolve) {
          loaded.push(specifier)
          return nextResolve(specifier, context)
        },
      })
      let execArgs = null
      process.execve = (_file, argv) => {
        execArgs = argv.slice(2)
        process.stdout.write(JSON.stringify({ loaded, execArgs }))
        process.exit(0)
      }
      const { runPoolCodex } = await import(${JSON.stringify(moduleUrl)})
      await runPoolCodex(${JSON.stringify(pool)}, ${JSON.stringify(args)}, { HOME: ${JSON.stringify(home)}, PATH: process.env.PATH })
    `
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", cwd: root })
    return JSON.parse(out)
  }

  // 1. Unpinned auto launch loads neither smol-toml nor codex-shadow.
  const auto = traceRun({}, 'profile = "proxy"\n[profiles.proxy]\nmodel_provider = "teleproxy"\n')
  assert.equal(auto.loaded.some((s: string) => s.includes("smol-toml")), false, "auto launch must not load smol-toml")
  assert.equal(auto.loaded.some((s: string) => s.includes("codex-shadow")), false, "auto launch must not load codex-shadow")
  assert.deepEqual(auto.execArgs, ["app-server"])

  // 2. Pinned launch without a top-level profile key loads codex-shadow, skips smol-toml.
  const pinnedNoProfile = traceRun(
    { codex: "work" },
    'model_provider = "teleproxy"\n[profiles.proxy]\nmodel_provider = "teleproxy"\n',
  )
  assert.equal(pinnedNoProfile.loaded.some((s: string) => s.includes("codex-shadow")), true)
  assert.equal(pinnedNoProfile.loaded.some((s: string) => s.includes("smol-toml")), false, "pinned launch without top-level profile key must skip smol-toml")
  assert.equal(pinnedNoProfile.execArgs.some((a: string) => a.includes("profiles.proxy.model_provider")), false)

  // 3. Pinned launch with a top-level profile key loads both codex-shadow and smol-toml and overrides the profile.
  for (const key of ["profile", '"\\u0070rofile"', '"\\U00000070rofile"', '"\\x70rofile"']) {
    const pinnedWithProfile = traceRun(
      { codex: "work" },
      `${key} = "proxy"\n[profiles.proxy]\nmodel_provider = "teleproxy"\n`,
    )
    assert.equal(pinnedWithProfile.loaded.some((s: string) => s.includes("codex-shadow")), true)
    assert.equal(pinnedWithProfile.loaded.some((s: string) => s.includes("smol-toml")), true, key)
    assert.equal(pinnedWithProfile.execArgs.includes('profiles.proxy.model_provider="openai"'), true, key)
  }
})
