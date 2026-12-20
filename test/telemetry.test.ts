import assert from "node:assert/strict"
import { test } from "node:test"
import type { WideEvent } from "evlog"
import { mockEvent } from "h3"
import { is } from "valibot"
import telemetryMiddleware from "../server/middleware/telemetry.ts"
import { isTelemetryPath, routeName, scrubEvent, shouldDrainEvent, silentPollPath } from "../server/utils/telemetry.ts"
import { browserEvent } from "../shared/telemetry.ts"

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
    ["POST", "/api/device/hooks"],
    ["POST", "/api/device/teleproxy"],
    ["GET", "/api/teleproxy/v1/summary"],
    ["GET", "/api/workspaces/ws_123"],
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
    ["POST", "/api/device/jobs"],
    ["PATCH", "/api/workspaces/ws_123"],
    ["POST", "/api/workspaces/ws_123/items"],
    ["POST", "/api/workspaces/ws_123/teleproxy"],
    ["GET", "/api/workspaces/ws_123/usage"],
  ]
  for (const [method, path] of kept) {
    assert.equal(shouldDrainEvent(event({ method, path, status: 200 })), true, `${method} ${path} 200 must drain`)
  }

  assert.equal(shouldDrainEvent(event({ browser: { view: "home", action: "view" }, status: 204 })), true)
  assert.equal(shouldDrainEvent(event({ browser: { view: "skills", action: "vue_error", errorType: "TypeError" }, status: 204 })), true)
})

test("telemetry middleware skips logger setup on excluded public routes and keeps visit and x-request-id on telemetry routes", () => {
  const visitId = "550e8400-e29b-41d4-a716-446655440000"
  const excluded = [
    "/landing", "/docs", "/privacy", "/terms",
    "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server",
    "/mcp", "/oauth", "/favicon.svg", "/_nuxt/entry.js", "/guides/migrate-from-executor/SKILL.md", "/api",
  ]
  for (const path of excluded) {
    assert.equal(isTelemetryPath(path), false, `${path} should be outside telemetry scope`)
    const ev = mockEvent(path, { headers: { cookie: `everyplace-visit=${visitId}` } })
    // No logger attached: calling useLogger(ev) would throw if the middleware did not short-circuit.
    assert.doesNotThrow(() => telemetryMiddleware(ev))
    assert.equal(ev.res.headers.get("x-request-id"), null)
  }

  const included = ["/", "/skills", "/skills/new", "/dashboard", "/api/session", "/api/workspaces/ws_123", "/api/device/sync"]
  for (const path of included) {
    assert.equal(isTelemetryPath(path), true, `${path} should be inside telemetry scope`)
    const requestId = crypto.randomUUID()
    const logCtx: Record<string, unknown> = { requestId }
    let setCalls = 0
    const ev = mockEvent(path, { headers: { cookie: `everyplace-visit=${visitId}` } })
    ev.req.context = {
      log: {
        set(data: Record<string, unknown>) {
          setCalls++
          Object.assign(logCtx, data)
        },
        getContext() {
          return { ...logCtx }
        },
      },
    }
    telemetryMiddleware(ev)
    assert.equal(setCalls, 1)
    assert.equal(logCtx.visit, visitId)
    assert.equal(ev.res.headers.get("x-request-id"), requestId)
  }

  // Invalid visit cookie is ignored while x-request-id is still returned.
  const requestId = crypto.randomUUID()
  const badCookieCtx: Record<string, unknown> = { requestId }
  const badCookieEv = mockEvent("/api/session", { headers: { cookie: "everyplace-visit=not-a-uuid" } })
  badCookieEv.req.context = {
    log: {
      set(data: Record<string, unknown>) { Object.assign(badCookieCtx, data) },
      getContext() { return { ...badCookieCtx } },
    },
  }
  telemetryMiddleware(badCookieEv)
  assert.equal(badCookieCtx.visit, undefined)
  assert.equal(badCookieEv.res.headers.get("x-request-id"), requestId)
})

test("silent polls redact sensitive fields on the fast path while errors still scrub and drain in full", () => {
  const requestId = crypto.randomUUID()
  const visit = "550e8400-e29b-41d4-a716-446655440000"

  const okPoll: WideEvent = {
    timestamp: new Date().toISOString(), level: "info", environment: "test", service: "everyplace",
    method: "GET", path: "/api/workspaces/ws_secret/jobs?token=secret", status: 200, durationMs: 4,
    requestId, visit, headers: { authorization: "secret" }, body: "secret", user: "secret",
  }
  assert.equal(shouldDrainEvent(okPoll), false)
  scrubEvent(okPoll)
  assert.equal(okPoll.path, "/api/workspaces/:workspace/jobs")
  assert.equal(okPoll.level, "info")
  assert.equal(okPoll.service, "everyplace")
  assert.doesNotMatch(JSON.stringify(okPoll), /secret/)
  assert.equal(shouldDrainEvent(okPoll), false)

  // Raw 401/500 silent poll must still drain even before scrubbing updates level, and must preserve requestId/visit after scrubbing.
  for (const [status, expectedLevel] of [[401, "warn"], [500, "error"]] as const) {
    const failedPoll: WideEvent = {
      timestamp: new Date().toISOString(), level: "info", environment: "test", service: "everyplace",
      method: "POST", path: "/api/device/sync?token=secret", status, durationMs: 12,
      requestId, visit, headers: { authorization: "secret" }, error: { message: "secret" },
    }
    assert.equal(shouldDrainEvent(failedPoll), true)
    scrubEvent(failedPoll)
    assert.equal(failedPoll.path, "/api/device/sync")
    assert.equal(failedPoll.level, expectedLevel)
    assert.equal(failedPoll.requestId, requestId)
    assert.equal(failedPoll.visit, visit)
    assert.doesNotMatch(JSON.stringify(failedPoll), /secret/)
    assert.equal(shouldDrainEvent(failedPoll), true)
  }

  // Non-silent workspace/device routes never match silentPollPath.
  assert.equal(silentPollPath("GET", "/api/workspaces/"), undefined)
  assert.equal(silentPollPath("GET", "/api/workspaces/ws_123/"), undefined)
  assert.equal(silentPollPath("GET", "/api/workspaces/ws_123/jobs/job_1"), undefined)
  assert.equal(silentPollPath("GET", "/api/workspaces/ws_123/usage"), undefined)
  assert.equal(silentPollPath("PATCH", "/api/workspaces/ws_123"), undefined)
  assert.equal(silentPollPath("POST", "/api/device/usage"), undefined)
})
