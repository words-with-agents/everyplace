import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { checkRegistration, IDENTITY_TOOL, verifyConnections, verifyIdentity } from "../plugins/everyplace/skills/stripe-access/stripe-access.mjs"

const script = "plugins/everyplace/skills/stripe-access/stripe-access.mjs"
const skill = readFileSync("plugins/everyplace/skills/stripe-access/SKILL.md", "utf8")

// Synthetic data only. Registrations follow `codex mcp list --json` from Codex 0.177.4.
// Identity results follow the shapes in Stripe's stripe/ai skills (stripe-bfcm-dashboard/references/queries.md).
const transport = (extra = {}) => ({
  type: "streamable_http", url: "https://mcp.stripe.com", bearer_token_env_var: null,
  http_headers: null, env_http_headers: null, http_headers_helper_env_vars: [], http_headers_helper: null, ...extra,
})
const oauth = (name: string) => ({ name, enabled: true, disabled_reason: null, transport: transport(), auth_status: "o_auth" })
const keyed = (name: string) => ({ name, enabled: true, disabled_reason: null, transport: transport({ bearer_token_env_var: "STRIPE_SYNTH_KEY" }), auth_status: "bearer_token" })
const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })
const accounts = (...entries: Array<{ stripe_context: string, livemode: unknown }>) => text({ accounts: entries.map(entry => ({ name: "Synthetic", ...entry })) })

const LIVE = "acct_1SynthLiveA0000"
const SANDBOX = "acct_1SynthSandbox000"
const OTHER = "acct_1SynthLiveB0000"
const KEYED = "acct_1SynthKeyed0000"

// Four connections, each with its own profile registration.
function four() {
  return [
    {
      binding: { connection: "payments-live", profile: "/profiles/payments", registration: "stripe", account: LIVE, mode: "live" },
      profile: "/profiles/payments", registrations: [oauth("stripe")],
      identity: { path: "stripe.list_available_accounts_or_orgs", result: accounts({ stripe_context: LIVE, livemode: true }) },
    },
    {
      binding: { connection: "payments-sandbox", profile: "/profiles/payments", registration: "stripe-sandbox", account: SANDBOX, mode: "sandbox" },
      profile: "/profiles/payments", registrations: [oauth("stripe"), oauth("stripe-sandbox")],
      identity: { path: "stripe-sandbox.list_available_accounts_or_orgs", result: { structuredContent: { accounts: [{ stripe_context: SANDBOX, livemode: false, name: "Synthetic" }] } } },
    },
    {
      binding: { connection: "billing-live", profile: "/profiles/billing", registration: "stripe", account: OTHER, mode: "live" },
      profile: "/profiles/billing", registrations: [oauth("stripe")],
      identity: { path: "stripe.list_available_accounts_or_orgs", result: accounts({ stripe_context: OTHER, livemode: true }) },
    },
    {
      binding: { connection: "agent-key", profile: "/profiles/agent", registration: "stripe", account: KEYED, mode: "live" },
      profile: "/profiles/agent", registrations: [keyed("stripe")],
      identity: { path: "stripe.get_stripe_account_info", result: text({ account_id: KEYED, display_name: "Synthetic", dashboard_api_keys_link: "https://dashboard.stripe.com/apikeys" }) },
    },
  ]
}

test("four connections are checked one by one, and a key session cannot prove its mode", () => {
  const results = verifyConnections(four())
  assert.deepEqual(results.map(result => [result.connection, result.ok]), [
    ["payments-live", true], ["payments-sandbox", true], ["billing-live", true], ["agent-key", false],
  ])
  assert.deepEqual(results[1], { ok: true, connection: "payments-sandbox", account: SANDBOX, mode: "sandbox", permissions: results[1].permissions })
  assert.equal(results[3].kind, "missing-evidence")
  assert.match(results[3].reason, /no mode/)
})

test("permissions stay unverified, whatever the session lists", () => {
  for (const result of verifyConnections(four())) assert.match(result.permissions, /^unverified/)
  const readOnlyLooking = { ...four()[0], tools: ["stripe.get_stripe_account_info", "stripe.list_available_accounts_or_orgs"] }
  const result = verifyIdentity(readOnlyLooking)
  assert.equal(result.ok, true)
  assert.match(result.permissions, /^unverified/)
  assert.equal("readOnly" in result, false)
})

test("a wrong account, mode or principal is refused", () => {
  const cases: Array<[string, unknown, string]> = [
    ["another account", accounts({ stripe_context: OTHER, livemode: true }), "mismatch"],
    ["sandbox for live", accounts({ stripe_context: LIVE, livemode: false }), "mismatch"],
    ["organization", accounts({ stripe_context: "org_1Synth", livemode: true }), "ambiguous"],
    ["two accounts", accounts({ stripe_context: LIVE, livemode: true }, { stripe_context: OTHER, livemode: true }), "ambiguous"],
    ["both modes", accounts({ stripe_context: LIVE, livemode: true }, { stripe_context: LIVE, livemode: false }), "ambiguous"],
    ["account and organization", accounts({ stripe_context: LIVE, livemode: true }, { stripe_context: "org_1Synth", livemode: true }), "ambiguous"],
    ["no mode", accounts({ stripe_context: LIVE, livemode: "true" }), "missing-evidence"],
    ["no accounts", text({ accounts: [] }), "missing-evidence"],
    ["unparsed text", { content: [{ type: "text", text: "Account acct_1SynthLiveA0000 (live)" }] }, "missing-evidence"],
    ["two blocks", { content: [{ type: "text", text: "{}" }, { type: "text", text: "{}" }] }, "missing-evidence"],
    ["failed read", { isError: true, content: [{ type: "text", text: "Read 1 failed." }] }, "login"],
    ["nothing", undefined, "missing-evidence"],
  ]
  for (const [label, result, kind] of cases) {
    const [evidence] = four()
    const outcome = verifyIdentity({ ...evidence, identity: { ...evidence.identity, result } })
    assert.equal(outcome.ok, false, label)
    assert.equal(outcome.kind, kind, label)
    assert.equal("account" in outcome, false, label)
  }
  const key = four()[3]
  const other = verifyIdentity({ ...key, identity: { ...key.identity, result: text({ account_id: OTHER }) } })
  assert.equal(other.kind, "mismatch")
})

test("the registration must be the selected one, at Stripe, signed in, without extra headers", () => {
  const cases: Array<[string, unknown[], string]> = [
    ["missing", [oauth("other")], "missing-evidence"],
    ["duplicate", [oauth("stripe"), oauth("stripe")], "ambiguous"],
    ["disabled", [{ ...oauth("stripe"), enabled: false }], "missing-evidence"],
    ["another host", [{ ...oauth("stripe"), transport: transport({ url: "https://mcp.stripe.com.example/" }) }], "mismatch"],
    ["executor", [{ ...oauth("stripe"), transport: transport({ url: "https://mcp.executor.sh/mcp?connection=stripe" }) }], "mismatch"],
    ["stdio", [{ ...oauth("stripe"), transport: { type: "stdio", command: "npx" } }], "mismatch"],
    ["connected account header", [{ ...keyed("stripe"), transport: transport({ bearer_token_env_var: "K", http_headers: { "Stripe-Account": "acct_1SynthOther0" } }) }], "ambiguous"],
    ["env header", [{ ...keyed("stripe"), transport: transport({ bearer_token_env_var: "K", env_http_headers: { "Stripe-Account": "SYNTH_ACCOUNT" } }) }], "ambiguous"],
    ["header helper", [{ ...oauth("stripe"), transport: transport({ http_headers_helper: "helper" }) }], "ambiguous"],
    ["not signed in", [{ ...oauth("stripe"), auth_status: "not_logged_in" }], "login"],
    ["unknown sign-in", [{ ...oauth("stripe"), auth_status: "unsupported" }], "missing-evidence"],
    ["key without variable", [{ ...oauth("stripe"), auth_status: "bearer_token" }], "missing-evidence"],
  ]
  for (const [label, registrations, kind] of cases) {
    const outcome = verifyIdentity({ ...four()[0], registrations })
    assert.equal(outcome.ok, false, label)
    assert.equal(outcome.kind, kind, label)
  }
  assert.equal(checkRegistration([{ ...oauth("stripe"), transport: transport({ url: "https://mcp.stripe.com/" }) }], "stripe").ok, true)
  assert.equal(checkRegistration(undefined, "stripe").ok, false)
})

test("evidence counts only for the selected profile and the tool its sign-in method answers", () => {
  const [evidence] = four()
  const refused = [
    { ...evidence, profile: "/profiles/billing" },
    { ...evidence, profile: undefined },
    { ...evidence, identity: { ...evidence.identity, path: "stripe.get_stripe_account_info" } },
    { ...evidence, identity: { ...evidence.identity, path: "other.list_available_accounts_or_orgs" } },
    { ...evidence, identity: undefined },
    { ...four()[3], identity: { ...four()[3].identity, path: "stripe.list_available_accounts_or_orgs" } },
  ]
  for (const entry of refused) assert.equal(verifyIdentity(entry).ok, false, JSON.stringify(entry.identity?.path ?? entry.profile))
  assert.deepEqual(IDENTITY_TOOL, { oauth: "list_available_accounts_or_orgs", key: "get_stripe_account_info" })
})

test("the expected account and mode must be named explicitly", () => {
  const [evidence] = four()
  for (const change of [
    { account: undefined }, { account: "acct_" }, { account: "org_1Synth" }, { account: "LIVE" },
    { mode: undefined }, { mode: "test" }, { mode: true },
    { profile: "profiles/payments" }, { registration: "stripe.other" }, { connection: " " },
  ]) {
    const outcome = verifyIdentity({ ...evidence, binding: { ...evidence.binding, ...change } })
    assert.equal(outcome.ok, false, JSON.stringify(change))
  }
  assert.equal(verifyIdentity(undefined).ok, false)
})

test("two connections can't share a name or a profile registration", () => {
  const [first, second] = four()
  const shared = verifyConnections([first, { ...second, binding: { ...second.binding, registration: "stripe" } }])
  assert.ok(shared.every(result => !result.ok && result.kind === "ambiguous"))
  const renamed = verifyConnections([first, { ...second, binding: { ...second.binding, connection: "payments-live" } }])
  assert.ok(renamed.every(result => !result.ok && result.kind === "ambiguous"))
  assert.equal(verifyConnections([]).at(0)?.ok, false)
  assert.equal(verifyConnections([null]).at(0)?.ok, false)
})

test("the script exits non-zero unless every connection is verified", t => {
  const dir = mkdtempSync(join(tmpdir(), "stripe-access-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "verified.json"), JSON.stringify(four().slice(0, 3)))
  writeFileSync(join(dir, "four.json"), JSON.stringify(four()))
  writeFileSync(join(dir, "broken.json"), "{")
  const verified = JSON.parse(execFileSync(process.execPath, [script, join(dir, "verified.json")], { encoding: "utf8" }))
  assert.equal(verified.length, 3)
  for (const name of ["four.json", "broken.json"]) {
    assert.throws(() => execFileSync(process.execPath, [script, join(dir, name)], { encoding: "utf8" }), (error: { status: number, stdout: string }) => {
      assert.equal(error.status, 1)
      assert.doesNotMatch(error.stdout, /STRIPE_SYNTH_KEY|Synthetic/)
      return true
    })
  }
})

test("the skill runs only identity reads and claims nothing about permissions", () => {
  assert.match(skill, /node .*stripe-access\.mjs/)
  assert.match(skill, /--allow "\$registration\.list_available_accounts_or_orgs"/)
  assert.match(skill, /--allow "\$registration\.get_stripe_account_info"/)
  assert.match(skill, /codex mcp list --json/)
  const grants = [...skill.matchAll(/--allow "\$registration\.(\w+)"/g)].map(match => match[1])
  assert.deepEqual(grants.sort(), Object.values(IDENTITY_TOOL).sort())
  assert.match(skill, /Never call `stripe_api_read`, `stripe_api_write`/)
  assert.match(skill, /These instructions are not a security boundary/)
  assert.match(skill, /unverified/)
})
