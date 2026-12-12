import assert from "node:assert/strict"
import { test } from "node:test"
import type { WideEvent } from "evlog"
import { is } from "valibot"
import { browserEvent } from "../shared/telemetry.ts"
import { scrubEvent } from "../server/utils/telemetry.ts"

function event(extra: Record<string, unknown>): WideEvent {
  const value: WideEvent = {
    timestamp: new Date().toISOString(), level: "info", environment: "test", service: "everyplace",
    method: "POST", path: "/api/telemetry", status: 204, ...extra,
  }
  scrubEvent(value)
  return value
}

test("keep only a route template, request ID and kind when logging writes", () => {
  const requestId = crypto.randomUUID()
  const e = event({
    path: "/api/workspaces/ws_secret/items/it_secret?token=secret", kind: "skill", requestId,
    headers: { authorization: "secret" }, body: "secret", error: { message: "secret" }, user: "secret",
  })
  assert.equal(e.path, "/api/workspaces/:workspace/items/:id")
  assert.equal(event({ path: "/api/workspaces/ws_secret/doctor" }).path, "/api/workspaces/:workspace/doctor")
  assert.equal(event({ path: "/api/workspaces/ws_secret/primary" }).path, "/api/workspaces/:workspace/primary")
  assert.equal(e.requestId, requestId)
  assert.equal(e.kind, "skill")
  assert.doesNotMatch(JSON.stringify(e), /secret/)
})

test("browser error summaries reject arbitrary strings and unexpected properties", () => {
  const browser = { view: "skills", action: "vue_error", errorType: "TypeError" }
  const e = event({ browser })
  assert.equal(e.level, "error")
  assert.equal(e.service, "everyplace-browser")
  assert.equal(e.errorType, "TypeError")
  for (const extra of [{ view: "secret" }, { message: "secret" }, { errorType: "secret" }, { action: "secret" }]) {
    const invalid = { ...browser, ...extra }
    assert.ok(!is(browserEvent, invalid))
    assert.doesNotMatch(JSON.stringify(event({ browser: invalid, visit: "secret", kind: "secret", requestId: "secret" })), /secret/)
  }
})

test("request severity follows status, and authentication and import queries stay private", () => {
  assert.equal(event({ status: 401 }).level, "warn")
  assert.equal(event({ status: 503 }).level, "error")
  assert.equal(event({ path: "/api/import?source=secret" }).path, "/api/import")
  assert.equal(event({ path: "/api/auth/callback/github?code=secret" }).path, "/api/auth/callback/github")
  assert.equal(event({ path: "/api/secret" }).path, "/other")
})
