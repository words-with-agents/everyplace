import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { checkRegistration, verifyConnections, verifyIdentity } from "../plugins/everyplace/skills/stripe-access/stripe-access.mjs"

const script = "plugins/everyplace/skills/stripe-access/stripe-access.mjs"
const skill = readFileSync("plugins/everyplace/skills/stripe-access/SKILL.md", "utf8")
const stripe = { name: "stripe", enabled: true, transport: { type: "streamable_http", url: "https://mcp.stripe.com" }, auth_status: "o_auth" }
const binding = { connection: "payments", profile: "/profiles/payments", registration: "stripe", account: "acct_Synthetic", mode: "live" }

test("registration checks fail closed before deciding whether identity can be read", () => {
  assert.deepEqual(checkRegistration([stripe], "stripe"), { ok: true, auth: "oauth" })
  for (const [listing, kind] of [
    [undefined, "missing-evidence"], [[], "missing-evidence"], [[stripe, stripe], "ambiguous"],
    [[{ ...stripe, enabled: false }], "missing-evidence"],
    [[{ ...stripe, auth_status: "not_logged_in" }], "login"],
    [[{ ...stripe, transport: { ...stripe.transport, url: "https://mcp.stripe.com.example" } }], "mismatch"],
    [[{ ...stripe, transport: { ...stripe.transport, type: "stdio" } }], "mismatch"],
    [[{ ...stripe, transport: { ...stripe.transport, env_http_headers: { "Stripe-Account": "ACCOUNT" } } }], "ambiguous"],
    [[{ ...stripe, transport: { ...stripe.transport, http_headers_helper: "helper" } }], "ambiguous"],
    [[{ ...stripe, transport: { ...stripe.transport, http_headers_helper_env_vars: ["ACCOUNT"] } }], "ambiguous"],
  ] as const) assert.equal(checkRegistration(listing, "stripe").kind, kind)
})

test("binding fields must be explicit and bindings cannot share a name or profile registration", () => {
  for (const change of [
    { profile: "relative" }, { connection: " " }, { registration: "stripe.other" }, { account: "org_Synthetic" }, { mode: "test" },
  ]) assert.equal(verifyIdentity({ ...binding, ...change }).kind, "missing-evidence")
  for (const duplicate of [{ ...binding, connection: "other" }, { ...binding, profile: "/profiles/other" }]) {
    assert.ok(verifyConnections([binding, duplicate]).every(result => !result.ok && result.kind === "ambiguous"))
  }
})

test("CLI keeps raw listings and child errors private, uses the selected profile, and never opens a Stripe session", t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "stripe-access-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const profile = join(dir, "profile with spaces")
  mkdirSync(profile)
  writeFileSync(join(dir, "codex"), `#!/bin/sh
[ "$*" = 'mcp list --json' ] && [ "$PWD" = "$CODEX_HOME" ] && [ "$EVERYPLACE_GATEWAY" = 1 ] || exit 2
printf '%s\\n' 'synthetic-stderr-secret' >&2
cat listing.json
`, { mode: 0o700 })
  const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, CODEX_HOME: "/wrong-profile" }
  const bindingFile = join(dir, "bindings.json")
  const invoke = () => {
    const stdout = join(dir, "stdout")
    const stderr = join(dir, "stderr")
    const output = openSync(stdout, "w", 0o600)
    const errors = openSync(stderr, "w", 0o600)
    try {
      const run = spawnSync(process.execPath, [script, bindingFile], { env, stdio: ["ignore", output, errors] })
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
  const unrelated = { name: "unrelated", transport: { type: "stdio", env: { EXAMPLE: "synthetic-stdio-secret" } } }
  const listing = join(profile, "listing.json")

  for (const [raw, kind, reason] of [
    [[stripe, unrelated], "missing-evidence", /OAuth identity verification is unsupported/],
    [[{ ...stripe, transport: { ...stripe.transport, http_headers: { Authorization: "synthetic-header-secret" } } }, unrelated], "ambiguous", /extra headers/],
    [[{ ...stripe, transport: { ...stripe.transport, bearer_token_env_var: "KEY_VARIABLE_NAME" }, auth_status: "bearer_token" }], "missing-evidence", /Agent keys are unsupported/],
  ] as const) {
    writeFileSync(listing, JSON.stringify(raw))
    const run = invoke()
    assert.ifError(run.error)
    assert.equal(run.status, 1)
    assert.equal(run.stderr, "")
    assert.doesNotMatch(run.stdout, /synthetic-(stderr|header|stdio)-secret|KEY_VARIABLE_NAME|unrelated/i)
    const [verdict] = JSON.parse(run.stdout)
    assert.deepEqual(verdict, { ok: false, kind, reason: verdict.reason, connection: "payments", permissions: "unverified" })
    assert.match(verdict.reason, reason)
  }

  writeFileSync(listing, "synthetic-invalid-listing-secret")
  const failed = invoke()
  assert.ifError(failed.error)
  assert.equal(failed.status, 1)
  assert.equal(failed.stderr, "")
  assert.match(JSON.parse(failed.stdout)[0].reason, /Couldn't check registrations/)
  assert.doesNotMatch(failed.stdout, /synthetic-/)
  assert.equal(readFileSync(bindingFile, "utf8"), input)
  assert.deepEqual(readdirSync(dir).sort(), ["bindings.json", "codex", "profile with spaces"])
  assert.deepEqual(readdirSync(profile), ["listing.json"])
})

test("skill does not ask users to capture raw evidence or grant tools", () => {
  assert.match(skill, /Do not run `codex mcp list --json` directly/)
  assert.doesNotMatch(skill, /--allow|"identity":/)
  assert.match(skill, /Never grant or call `stripe_analytics`/)
})
