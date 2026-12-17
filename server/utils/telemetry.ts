import type { WideEvent } from "evlog"
import { is } from "valibot"
import { HOSTED_ORIGIN } from "../../shared/origin.ts"
import { viewPath, workspaceViews } from "../../shared/workspace-routes.ts"
import { browserEvent } from "../../shared/telemetry.ts"

const paths = [
  ...workspaceViews.map(viewPath), "/api/session", "/api/workspaces", "/api/import", "/api/feedback", "/api/telemetry",
  "/api/device/pair", "/api/device/unpair", "/api/device/skills-only", "/api/device/sync", "/api/device/tailscale", "/api/device/usage", "/api/device/workflows", "/api/device/activity", "/api/device/jobs", "/api/device/actions", "/api/device/answer", "/api/device/hooks", "/api/device/teleproxy", "/api/device/limitations",
  "/api/teleproxy/v1/summary",
  "/api/auth/sign-in/social", "/api/auth/sign-out", "/api/auth/callback/github", "/api/auth/callback/google",
]

const silentPolls = new Set([
  "POST /api/device/sync",
  "POST /api/device/answer",
  "POST /api/device/hooks",
  "POST /api/device/teleproxy",
  "GET /api/teleproxy/v1/summary",
  "GET /api/workspaces/:workspace",
  "GET /api/workspaces/:workspace/activity",
  "GET /api/workspaces/:workspace/jobs",
  "GET /api/workspaces/:workspace/teleproxy",
])

export function routeName(path: string) {
  if (paths.includes(path)) return path
  if (path.startsWith("/api/hooks/")) return "/api/hooks"
  if (path.startsWith("/api/auth/passkey/")) return "/api/auth/passkey"
  if (path.startsWith("/api/auth/")) return "/api/auth"
  const ws = path.match(/^\/api\/workspaces\/[^/]+(?:\/(items|machines|pair|primary|doctor|access|sync|usage|activity|jobs|teleproxy|webhooks|tasks)(\/[^/]+(\/run)?)?)?$/)
  if (!ws) return "/other"
  return "/api/workspaces/:workspace" + (ws[1] ? "/" + ws[1] : "") + (ws[2] ? "/:id" : "") + (ws[3] ?? "")
}

export function shouldDrainEvent(event: WideEvent) {
  if (event.level !== "info" || event.service === "everyplace-browser") return true
  return !silentPolls.has(`${event.method} ${event.path}`)
}

// Replace the raw event before both the Worker console and the OTLP drain see it.
// Error messages, stacks, headers and request bodies can contain user-written instructions.
export function scrubEvent(event: WideEvent) {
  const { timestamp, environment, durationMs, status, method, requestId, visit, kind, usageRows } = event
  const browser = is(browserEvent, event.browser) ? event.browser : undefined
  const path = routeName(String(event.path).split("?")[0]!)
  const failed = browser && browser.action !== "view"
  const safe: WideEvent = {
    timestamp, environment, durationMs, status, path,
    ...(typeof method === "string" && /^(GET|HEAD|POST|DELETE|PUT|PATCH|OPTIONS)$/.test(method) ? { method } : {}),
    ...(typeof requestId === "string" && /^(?:[0-9a-f]{16,32}(?:-[A-Z]{3})?|[0-9a-f-]{36})$/i.test(requestId) ? { requestId } : {}),
    service: browser ? "everyplace-browser" : "everyplace",
    level: failed || Number(status) >= 500 ? "error" : Number(status) >= 400 ? "warn" : "info",
    ...(typeof visit === "string" && /^[0-9a-f-]{36}$/.test(visit) ? { visit } : {}),
    ...(browser ? { ...browser } : {}),
    ...(typeof kind === "string" && ["skill", "connection", "script", "instruction"].includes(kind) ? { kind } : {}),
    ...(Number.isSafeInteger(usageRows) && Number(usageRows) >= 0 ? { usageRows } : {}),
  }
  for (const key of Object.keys(event)) delete event[key]
  Object.assign(event, safe)
}

/** The address PostHog records for a page view, on this deployment's public origin. */
export function pageviewUrl(view: string, origin = process.env.VITEHUB_PUBLIC_URL || HOSTED_ORIGIN) {
  const page = workspaceViews.find(name => name === view)
  return new URL(origin).origin + (page ? viewPath(page) : "/")
}
