import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { checkRegistration, verifyConnections, verifyIdentity } from "../cli/src/stripe-access.mjs"

const script = fileURLToPath(new URL("../cli/bin/everyplace.mjs", import.meta.url))
const skill = readFileSync(new URL("../plugins/everyplace/skills/stripe-access/SKILL.md", import.meta.url), "utf8")
const stripe = { url: "https://mcp.stripe.com" }
const binding = { connection: "payments", profile: "/profiles/payments", registration: "stripe", account: "acct_Synthetic", mode: "live" }

test("registration checks fail closed before deciding whether identity can be read", () => {
  assert.match(checkRegistration({ stripe }, "stripe").reason, /Sign-in is unverified.*OAuth identity verification is unsupported/)
  assert.equal(checkRegistration(undefined, "stripe").kind, "missing-evidence")
  assert.equal(checkRegistration({ other: stripe }, "stripe").kind, "missing-evidence")
  for (const [overrides, kind] of [
    [{ enabled: false }, "missing-evidence"],
    [{ enabled: "true" }, "missing-evidence"],
    [{ url: "https://mcp.stripe.com.example" }, "mismatch"],
    [{ command: "not-an-http-transport" }, "mismatch"],
    [{ env_http_headers: { "Stripe-Account": "ACCOUNT" } }, "ambiguous"],
    [{ http_headers_helper: "helper" }, "ambiguous"],
    [{ http_headers_helper_env_vars: ["ACCOUNT"] }, "ambiguous"],
    [{ bearer_token_env_var: 123 }, "missing-evidence"],
  ] as const) assert.equal(checkRegistration({ stripe: { ...stripe, ...overrides } }, "stripe").kind, kind)
})

test("binding fields must be explicit and bindings cannot share a name or profile registration", () => {
  for (const change of [
    { profile: "relative" }, { connection: " " }, { registration: "stripe.other" }, { account: "org_Synthetic" }, { mode: "test" },
  ]) assert.equal(verifyIdentity({ ...binding, ...change }).kind, "missing-evidence")
  for (const duplicate of [{ ...binding, connection: "other" }, { ...binding, profile: "/profiles/other" }]) {
    assert.ok(verifyConnections([binding, duplicate]).every(result => !result.ok && result.kind === "ambiguous"))
  }
})

test("CLI reads only the selected profile config, never launches Codex, and keeps raw TOML private", t => {
  const dir = mkdtempSync(join(tmpdir(), "stripe-access-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const profile = join(dir, "profile with spaces")
  mkdirSync(profile)
  writeFileSync(join(dir, "codex"), `#!/bin/sh
touch "$CODEX_WAS_RUN"
exit 2
`, { mode: 0o700 })
  const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, CODEX_HOME: dir, CODEX_WAS_RUN: join(dir, "codex-was-run") }
  writeFileSync(join(dir, "config.toml"), '[mcp_servers.stripe]\nurl = "https://wrong.example"\n')
  const bindingFile = join(dir, "bindings.json")
  const invoke = () => {
    const stdout = join(dir, "stdout")
    const stderr = join(dir, "stderr")
    const output = openSync(stdout, "w", 0o600)
    const errors = openSync(stderr, "w", 0o600)
    try {
      const run = spawnSync(process.execPath, [script, "stripe-access", bindingFile], { cwd: dir, env, stdio: ["ignore", output, errors] })
      return { ...run, stdout: readFileSync(stdout, "utf8"), stderr: readFileSync(stderr, "utf8") }
    } finally {
      closeSync(output)
      closeSync(errors)
      rmSync(stdout)
      rmSync(stderr)
    }
  }
  const input = JSON.stringify([{ ...binding, profile }])
  writeFileSync(bindingFile, input)
  const config = join(profile, "config.toml")
  const selected = '[mcp_servers."stripe"]\nurl = "https://mcp.stripe.com/"\n'
  const unrelated = `
[mcp_servers.unrelated]
url = "https://unrelated.example"
http_headers = { "X-Synthetic" = "synthetic-unrelated-secret" }
[mcp_servers.local]
command = "unrelated"
env = { EXAMPLE = "synthetic-stdio-secret" }
`

  for (const [settings, kind, reason] of [
    ["", "missing-evidence", /Sign-in is unverified.*OAuth identity verification is unsupported/],
    ['http_headers = { Authorization = "synthetic-header-secret" }\n', "ambiguous", /extra headers/],
    ['bearer_token_env_var = "KEY_VARIABLE_NAME"\n', "missing-evidence", /Sign-in is unverified.*Agent keys are unsupported/],
    [selected, "missing-evidence", /Couldn't read or parse config\.toml/],
    ['not-toml = "synthetic-invalid-secret\n', "missing-evidence", /Couldn't read or parse config\.toml/],
  ] as const) {
    const raw = selected + settings + unrelated
    writeFileSync(config, raw)
    const run = invoke()
    assert.ifError(run.error)
    assert.equal(run.status, 1)
    assert.equal(run.stderr, "")
    assert.doesNotMatch(run.stdout, /synthetic-|KEY_VARIABLE_NAME|unrelated/i)
    const [verdict] = JSON.parse(run.stdout)
    assert.deepEqual(verdict, { ok: false, kind, reason: verdict.reason, connection: "payments", permissions: "unverified" })
    assert.match(verdict.reason, reason)
    assert.equal(readFileSync(config, "utf8"), raw)
  }

  rmSync(config)
  const failed = invoke()
  assert.ifError(failed.error)
  assert.equal(failed.status, 1)
  assert.equal(failed.stderr, "")
  assert.match(JSON.parse(failed.stdout)[0].reason, /Couldn't read or parse config\.toml/)
  assert.equal(readFileSync(bindingFile, "utf8"), input)
  assert.deepEqual(readdirSync(dir).sort(), ["bindings.json", "codex", "config.toml", "profile with spaces"])
  assert.deepEqual(readdirSync(profile), [])
})

test("skill does not ask users to capture raw evidence or grant tools", () => {
  assert.match(skill, /Do not run `codex mcp list --json`/)
  assert.doesNotMatch(skill, /--allow|"identity":/)
  assert.match(skill, /Never grant or call `stripe_analytics`/)
})
