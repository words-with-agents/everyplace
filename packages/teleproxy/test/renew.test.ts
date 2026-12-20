import test from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fresh, readAccounts } from "../src/accounts.ts"

test("a renewal whose save fails keeps the rotated grant and redeems it next time", async t => {
  const dir = mkdtempSync(join(tmpdir(), "renew-"))
  t.after(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }) })
  writeFileSync(join(dir, "codex-a.json"), JSON.stringify({
    type: "codex", account_id: "acct-a", access_token: "old", refresh_token: "refresh-a", expired: new Date(1000).toISOString(),
  }), { mode: 0o600 })
  const [account] = readAccounts(dir)
  const exp = Math.floor(Date.now() / 1000) + 3600
  const access = `fixture.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.signature`
  const sent: string[] = []
  const http = (async (_url: unknown, init?: RequestInit) => {
    const grant = String((init!.body as URLSearchParams).get("refresh_token"))
    sent.push(grant)
    if (grant === "refresh-a") return Response.json({ access_token: access, refresh_token: "rotated" })
    if (grant === "rotated") return Response.json({ access_token: access, refresh_token: "rotated-2" })
    return new Response(null, { status: 400 })
  }) as typeof fetch
  const env = { TELEPROXY_CODEX_CLIENT_ID: "test" }
  chmodSync(dir, 0o500)
  await assert.rejects(fresh(account, env, http))
  chmodSync(dir, 0o700)
  account.credentials.expired = new Date(1000).toISOString()
  await fresh(account, env, http)
  assert.deepEqual(sent, ["refresh-a", "rotated"])
  assert.equal(JSON.parse(readFileSync(account.path, "utf8")).refresh_token, "rotated-2")
})
