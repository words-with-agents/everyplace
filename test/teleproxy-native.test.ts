import assert from "node:assert/strict"
import { once } from "node:events"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
// @ts-expect-error plain JavaScript package
import { nativePool } from "../cli/src/pool.mjs"
// @ts-expect-error plain JavaScript package
import { applyReset, quotaReport } from "../cli/src/teleproxy.mjs"

test("the native socket supports quota reports and the reviewed reset without proxy credentials", async t => {
  const dir = mkdtempSync(join(tmpdir(), "quota-"))
  const now = Math.floor(Date.now() / 1000)
  const id = "opaque"
  const redeemed: string[] = []
  let connections = 0
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    assert.doesNotMatch(body, /https:|authorization|bearer|private/i)
    const input = JSON.parse(body)
    if (req.url === "/auth-files") return res.end(JSON.stringify({ files: [
      { id, provider: "codex", auth_index: id, id_token: { chatgpt_account_id: id } },
    ] }))
    assert.equal(input.auth_index, id)
    if (req.url === "/reset-quota") return res.end("{}")
    assert.equal(req.url, "/api-call")
    let data
    switch (input.operation) {
      case "usage":
        data = {
          rate_limit_reset_credits: { available_count: 1, applicable_available_count: 1 },
          rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: now + 8000 } },
        }
        break
      case "rate-limit-reset-credits":
        data = { credits: [{ id: "private", reset_type: "codex_rate_limits", status: "available", is_supported_by_plan: true, expires_at: now + 9000 }] }
        break
      case "rate-limit-reset-credits/consume":
        redeemed.push(input.requestId)
        data = { outcome: "reset" }
        break
      default: assert.fail("unexpected operation")
    }
    res.end(JSON.stringify({ status_code: 200, body: data }))
  })
  server.on("connection", () => { connections++ })
  server.listen(join(dir, "control.sock"))
  await once(server, "listening")
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
  const proxy = nativePool(dir)
  const { report, resets } = await quotaReport(proxy, "device", true)
  assert.equal(report.accounts[0].week.left, 0)
  assert.doesNotMatch(JSON.stringify(report), /private|opaque/)
  assert.equal(redeemed.length, 0)
  const requestId = crypto.randomUUID()
  assert.equal(await applyReset(proxy, resets.get(report.accounts[0].id), requestId, join(dir, "pending")), "applied")
  assert.deepEqual(redeemed, [requestId])
  assert.equal(connections, 1)
  await assert.rejects(proxy("other"))
})

test("reset-disabled pools share sorted, unexpired ticket dates without offering or attempting redemption", async t => {
  const dir = mkdtempSync(join(tmpdir(), "quota-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = Math.floor(Date.now() / 1000)
  const file = { id: "account", provider: "codex", auth_index: "index", id_token: { chatgpt_account_id: "account" } }
  const calls: string[] = []
  const proxy = async (action: string, input: { url: string; method: string }) => {
    if (action === "auth-files") return { resetsEnabled: false, files: [file] }
    assert.equal(input.method, "GET")
    const operation = new URL(input.url).pathname.split("/").at(-1)!
    calls.push(operation)
    if (operation === "usage") return { status_code: 200, body: {
      rate_limit_reset_credits: { available_count: 3, applicable_available_count: 1 },
      rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: now + 8000 } },
    } }
    const ticket = { id: "private", reset_type: "codex_rate_limits", status: "available",
      is_supported_by_plan: true, expires_at: now + 9000 }
    return { status_code: 200, body: { credits: [
      ticket, { ...ticket, expires_at: now - 1 }, { ...ticket, status: "used" }, { ...ticket, reset_type: "other" },
      { ...ticket, expires_at: new Date((now + 6000) * 1000).toISOString() },
    ] } }
  }
  const disabled = await quotaReport(proxy, "device", true)
  assert.equal(disabled.report.accounts[0].credits, 3)
  assert.deepEqual(disabled.report.accounts[0].creditExpiries, [(now + 6000) * 1000, (now + 9000) * 1000])
  assert.doesNotMatch(JSON.stringify(disabled.report), /private/)
  assert.equal(disabled.report.accounts[0].eligible, false)
  assert.equal(disabled.resets.size, 0)
  const pending = join(dir, "pending")
  await assert.rejects(applyReset(proxy, { id: file.id, index: file.auth_index }, crypto.randomUUID(), pending), /Account or limits changed/)
  assert.equal(existsSync(pending), false)
  assert.deepEqual(calls, ["usage", "rate-limit-reset-credits"])
})
