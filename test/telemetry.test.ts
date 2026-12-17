import assert from "node:assert/strict"
import { test } from "node:test"
import type { WideEvent } from "evlog"
import { is } from "valibot"
import { browserEvent } from "../shared/telemetry.ts"
import { routeName, scrubEvent, shouldDrainEvent } from "../server/utils/telemetry.ts"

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

test("routeName recognizes teleproxy and limitations routes", () => {
  assert.equal(routeName("/api/device/teleproxy"), "/api/device/teleproxy")
  assert.equal(routeName("/api/device/limitations"), "/api/device/limitations")
  assert.equal(routeName("/api/teleproxy/v1/summary"), "/api/teleproxy/v1/summary")
  assert.equal(routeName("/api/workspaces/ws_secret/teleproxy"), "/api/workspaces/:workspace/teleproxy")
  assert.equal(routeName("/api/workspaces/ws_secret/tasks/wh_secret/run"), "/api/workspaces/:workspace/tasks/:id/run")
})

test("shouldDrainEvent drops 200 OK high-frequency polling routes while keeping errors, writes, usage, and browser events", () => {
  const silent: [string, string][] = [
    ["POST", "/api/device/sync"],
    ["POST", "/api/device/answer"],
    ["POST", "/api/device/hooks"],
    ["POST", "/api/device/teleproxy"],
    ["GET", "/api/teleproxy/v1/summary"],
    ["GET", "/api/workspaces/ws_123"],
    ["GET", "/api/workspaces/ws_123/activity"],
    ["GET", "/api/workspaces/ws_123/jobs"],
    ["GET", "/api/workspaces/ws_123/teleproxy"],
  ]
  for (const [method, path] of silent) {
    assert.equal(shouldDrainEvent(event({ method, path, status: 200 })), false, `${method} ${path} 200 should not drain`)
    assert.equal(shouldDrainEvent(event({ method, path, status: 304 })), false, `${method} ${path} 304 should not drain`)
    assert.equal(shouldDrainEvent(event({ method, path, status: 401 })), true, `${method} ${path} 401 must drain`)
    assert.equal(shouldDrainEvent(event({ method, path, status: 500 })), true, `${method} ${path} 500 must drain`)
  }

  const kept: [string, string][] = [
    ["POST", "/api/device/usage"],
    ["POST", "/api/device/workflows"],
    ["POST", "/api/device/limitations"],
    ["POST", "/api/device/activity"],
    ["POST", "/api/device/jobs"],
    ["PATCH", "/api/workspaces/ws_123"],
    ["POST", "/api/workspaces/ws_123/items"],
    ["POST", "/api/workspaces/ws_123/activity"],
    ["POST", "/api/workspaces/ws_123/teleproxy"],
    ["GET", "/api/workspaces/ws_123/usage"],
  ]
  for (const [method, path] of kept) {
    assert.equal(shouldDrainEvent(event({ method, path, status: 200 })), true, `${method} ${path} 200 must drain`)
  }

  assert.equal(shouldDrainEvent(event({ browser: { view: "home", action: "view" }, status: 204 })), true)
  assert.equal(shouldDrainEvent(event({ browser: { view: "skills", action: "vue_error", errorType: "TypeError" }, status: 204 })), true)
})
