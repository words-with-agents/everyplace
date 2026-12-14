import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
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
  await assert.rejects(proxy("other"))
})
