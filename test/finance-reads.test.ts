import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { checkProvider, minimize, planRead, READ_TOOL } from "../plugins/everyplace/skills/finance-reads/finance-reads.mjs"

const script = "plugins/everyplace/skills/finance-reads/finance-reads.mjs"
const skill = readFileSync("plugins/everyplace/skills/finance-reads/SKILL.md", "utf8")

// Synthetic copy of the Personal Finance contract as Executor's search and describe report it, with the account id replaced.
const open = "[key: string]: unknown,"
const current = {
  items: [
    { path: `tools["personal-finance"].search_transactions`, signature: `(input: ({ accountId: "acc_x", input: { q?: string, from?: string, to?: string, account?: string, category?: string, direction?: "in" | "out", limit?: number, cursor?: string, scope?: "household" | "me", ${open} }, ${open} })) => Promise<{ content: Array<{ ${open} }> }>` },
    { path: `tools["personal-finance"].get_finances`, signature: `(input: { view?: string, account?: string, ${open} }) => Promise<unknown>` },
    { path: `tools["personal-finance"].update_transaction`, signature: `(input: { id: string, category?: string, note?: string }) => Promise<unknown>` },
    { path: `tools["personal-finance"].add_transactions`, signature: `(input: { account?: string, rows: Array<unknown> }) => Promise<unknown>` },
  ],
}
const narrow = {
  items: [{ path: `tools["personal-finance"].search_transactions`, signature: `(input: { account: string, from: string, to: string, limit?: number, fields?: Array<string>, scope?: "me" }) => Promise<{ rows: Array<{ date: string }> }>` }],
}
const optIn = { enabled: true, profile: "personal", account: "acc-1" }
const request = { profile: "personal", account: "acc-1", from: "2026-11-01", to: "2026-11-30" }
const writes = /add_|update_|delete_|remove_|create_|set_|import_|get_finances/

test("the current provider contract can't enforce restricted reads, so they stay disabled", () => {
  const missing = checkProvider(current)
  assert.equal(missing.length, 4)
  assert.match(missing[0]!, /read-only grant: .*update_transaction, add_transactions/)
  assert.match(missing[1]!, /account-bound grant/)
  assert.match(missing[2]!, /closed input schema/)
  assert.match(missing[3]!, /field selection/)
  const plan = planRead(optIn, missing, request)
  assert.equal(plan.ok, false)
  assert.match(plan.reason, /can't enforce restricted reads yet/)
})

test("a required account and a short tool list cannot establish the grant", () => {
  const missing: string[] = checkProvider(narrow)
  assert.ok(missing.some((reason: string) => reason.includes("read-only grant")))
  assert.ok(missing.some((reason: string) => reason.includes("account-bound grant")))
  assert.equal(planRead(optIn, missing, request).ok, false)
})

test("only the full Finance input signature describes the request", () => {
  const path = current.items[0]!.path
  const items = [{ path, input: "summary" }, { path, signature: "(input: { account?: string }) => Promise<{ fields: string[] }>" }]
  assert.ok(checkProvider({ items }).some((reason: string) => reason.includes("field selection")))
  assert.ok(checkProvider({ items: [items[0], ...narrow.items] }).every((reason: string) => !reason.includes("field selection")))
  assert.match(checkProvider({ items: [{ path: "tools.other.search_transactions" }] })[0]!, /no search_transactions/)
})

test("reads are denied by default even if prerequisites were independently verified", () => {
  const missing: string[] = []
  for (const config of [undefined, {}, { enabled: false, profile: "personal", account: "acc-1" }, { enabled: "true", profile: "personal", account: "acc-1" }]) {
    const plan = planRead(config, missing, request)
    assert.equal(plan.ok, false)
    assert.match(plan.reason, /off/)
  }
  assert.equal(planRead({ enabled: true }, missing, request).ok, false)
  for (const empty of [{ account: "" }, { profile: " " }]) {
    assert.equal(planRead({ ...optIn, ...empty }, missing, { ...request, ...empty }).ok, false)
  }
})

test("an opted-in read is one bounded, read-only search on the opted-in account", () => {
  const plan = planRead(optIn, [], { ...request, q: "rent", direction: "out" })
  assert.deepEqual(plan, {
    ok: true,
    tool: READ_TOOL,
    input: { account: "acc-1", from: "2026-11-01", to: "2026-11-30", limit: 25, scope: "me", fields: ["date", "amount", "currency", "category"], q: "rent", direction: "out" },
  })
  assert.doesNotMatch(plan.tool, writes)
})

test("the wrong profile or account is refused, never widened", () => {
  for (const change of [{ profile: "work" }, { profile: undefined }, { account: "acc-2" }, { account: undefined }]) {
    const plan = planRead(optIn, [], { ...request, ...change })
    assert.equal(plan.ok, false, JSON.stringify(change))
    assert.equal("input" in plan, false)
  }
})

test("filters must be explicit and bounded", () => {
  const refused = [
    { from: undefined },
    { to: undefined },
    { from: "2026-11" },
    { from: "2026-02-30", to: "2026-03-03" },
    { from: "2026-11-01", to: "2026-12-02" },
    { q: { nested: true } },
    { q: "a".repeat(201) },
    { cursor: ["x"] },
    { category: 123 },
    { from: "2026-12-01", to: "2026-11-01" },
    { from: "2026-01-01", to: "2026-12-31" },
    { limit: 26 },
    { limit: 0 },
    { limit: 2.5 },
    { direction: "both" },
    { scope: "household" },
    { accounts: ["acc-1", "acc-2"] },
    { id: "tx-1", note: "changed" },
  ]
  for (const change of refused) assert.equal(planRead(optIn, [], { ...request, ...change }).ok, false, JSON.stringify(change))
  assert.equal(planRead({ ...optIn, maxDays: 7, maxRows: 10 }, [], request).ok, false)
  assert.equal(planRead({ ...optIn, maxDays: 365 }, [], { ...request, from: "2026-01-01" }).ok, false, "the opt-in can't raise the caps")
  assert.equal(planRead({ ...optIn, maxRows: 10 }, [], request).input?.limit, 10)
})

test("results keep only the minimal fields and fail on rows from another account", () => {
  const rows = [{ id: "tx-1", account: "acc-1", date: "2026-11-03", amount: -12.5, currency: "EUR", category: "Food", description: "Shop", counterparty: "Someone", note: "private" }]
  assert.deepEqual(minimize(rows, "acc-1"), [{ date: "2026-11-03", amount: -12.5, currency: "EUR", category: "Food" }])
  assert.throws(() => minimize([{ ...rows[0], account: "acc-2" }], "acc-1"), /another account/)
})

test("the check exits non-zero and names the missing prerequisites", t => {
  const dir = mkdtempSync(join(tmpdir(), "finance-reads-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "current.json"), JSON.stringify(current))
  writeFileSync(join(dir, "narrow.json"), JSON.stringify(narrow))
  assert.throws(() => execFileSync(process.execPath, [script, join(dir, "current.json")], { encoding: "utf8" }), (error: { status: number, stdout: string }) => {
    assert.equal(error.status, 1)
    assert.match(error.stdout, /stay disabled/)
    assert.match(error.stdout, /account-bound grant/)
    return true
  })
  assert.throws(() => execFileSync(process.execPath, [script, join(dir, "narrow.json")]), { status: 1 })
})

test("the skill keeps reads off and doesn't rely on the prompt for safety", () => {
  assert.match(skill, /disabled/)
  assert.match(skill, /node .*finance-reads\.mjs/)
  assert.match(skill, /Never call `update_transaction`, `add_transactions`/)
  assert.match(skill, /These instructions are not a security boundary/)
  assert.doesNotMatch(skill, /scope: "household"/)
})
