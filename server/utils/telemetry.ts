import type { WideEvent } from "evlog"
import { is } from "valibot"
import { HOSTED_ORIGIN } from "../../shared/origin.ts"
import { viewPath, workspaceViews } from "../../shared/workspace-routes.ts"
import { browserEvent } from "../../shared/telemetry.ts"

const workspacePaths = new Set([...workspaceViews.map(viewPath), "/dashboard"])

const knownPaths = new Set([
  ...workspaceViews.map(viewPath), "/api/session", "/api/workspaces", "/api/import", "/api/feedback", "/api/telemetry",
  "/api/device/pair", "/api/device/unpair", "/api/device/skills-only", "/api/device/sync", "/api/device/tailscale", "/api/device/usage", "/api/device/workflows", "/api/device/jobs", "/api/device/actions", "/api/device/hooks", "/api/device/teleproxy", "/api/device/limitations", "/api/device/services",
  "/api/teleproxy/v1/summary",
  "/api/auth/sign-in/social", "/api/auth/sign-out", "/api/auth/callback/github", "/api/auth/callback/google",
])

const WORKSPACE_ROUTE = /^\/api\/workspaces\/[^/]+(?:\/(items|machines|pair|primary|doctor|access|sync|usage|activity|jobs|teleproxy|webhooks|tasks)(\/[^/]+(\/run)?)?)?$/
const HTTP_METHOD = /^(GET|HEAD|POST|DELETE|PUT|PATCH|OPTIONS)$/
const REQUEST_ID = /^(?:[0-9a-f]{16,32}(?:-[A-Z]{3})?|[0-9a-f-]{36})$/i
const VISIT_UUID = /^[0-9a-f-]{36}$/
const ALLOWED_KINDS = new Set(["skill", "connection", "script", "instruction"])

function pathnameOf(value: unknown) {
  const path = String(value)
  const query = path.indexOf("?")
  return query === -1 ? path : path.slice(0, query)
}

export function isTelemetryPath(pathname: string) {
  return pathname.startsWith("/api/") || workspacePaths.has(pathname)
}

export function silentPollPath(method: unknown, rawPath: unknown) {
  if (method === "POST") {
    const path = pathnameOf(rawPath)
    if (path === "/api/device/sync" || path === "/api/device/hooks" || path === "/api/device/teleproxy") return path
    return undefined
  }
  if (method !== "GET") return undefined
  const path = pathnameOf(rawPath)
  if (path === "/api/teleproxy/v1/summary") return path
  if (!path.startsWith("/api/workspaces/")) return undefined
  const rest = path.slice(16)
  const slash = rest.indexOf("/")
  if (slash === -1) return rest.length > 0 ? "/api/workspaces/:workspace" : undefined
  if (slash === 0) return undefined
  const suffix = rest.slice(slash + 1)
  if (suffix === "jobs") return "/api/workspaces/:workspace/jobs"
  if (suffix === "teleproxy") return "/api/workspaces/:workspace/teleproxy"
  return undefined
}

export function routeName(path: string) {
  if (knownPaths.has(path)) return path
  if (path.startsWith("/api/hooks/")) return "/api/hooks"
  if (path.startsWith("/api/auth/passkey/")) return "/api/auth/passkey"
  if (path.startsWith("/api/auth/")) return "/api/auth"
  const ws = WORKSPACE_ROUTE.exec(path)
  if (!ws) return "/other"
  return "/api/workspaces/:workspace" + (ws[1] ? "/" + ws[1] : "") + (ws[2] ? "/:id" : "") + (ws[3] ?? "")
}

export function shouldDrainEvent(event: WideEvent) {
  if (event.level !== "info" || event.service === "everyplace-browser") return true
  if (typeof event.status === "number" && event.status >= 400) return true
  return silentPollPath(event.method, event.path) === undefined
}

// Replace the raw event before both the Worker console and the OTLP drain see it.
// Error messages, stacks, headers and request bodies can contain user-written instructions.
export function scrubEvent(event: WideEvent) {
  const { timestamp, environment, durationMs, status, method, requestId, visit, kind, usageRows } = event
  if (event.browser === undefined && event.service !== "everyplace-browser" && event.level === "info" && typeof status === "number" && status < 400) {
    const silentPath = silentPollPath(method, event.path)
    if (silentPath !== undefined) {
      for (const key in event) {
        if (key !== "timestamp" && key !== "environment" && key !== "durationMs" && key !== "status" && key !== "path" && key !== "method" && key !== "service" && key !== "level") {
          delete event[key]
        }
      }
      event.path = silentPath
      event.service = "everyplace"
      return
    }
  }
  const browser = event.browser !== undefined && is(browserEvent, event.browser) ? event.browser : undefined
  const path = routeName(pathnameOf(event.path))
  const failed = browser !== undefined && browser.action !== "view"
  const statusNum = Number(status)
  for (const key in event) delete event[key]
  event.timestamp = timestamp
  event.environment = environment
  event.durationMs = durationMs
  event.status = status
  event.path = path
  if (typeof method === "string" && HTTP_METHOD.test(method)) event.method = method
  if (typeof requestId === "string" && REQUEST_ID.test(requestId)) event.requestId = requestId
  event.service = browser ? "everyplace-browser" : "everyplace"
  event.level = failed || statusNum >= 500 ? "error" : statusNum >= 400 ? "warn" : "info"
  if (typeof visit === "string" && VISIT_UUID.test(visit)) event.visit = visit
  if (browser) Object.assign(event, browser)
  if (typeof kind === "string" && ALLOWED_KINDS.has(kind)) event.kind = kind
  if (Number.isSafeInteger(usageRows) && Number(usageRows) >= 0) event.usageRows = usageRows
}

/** The address PostHog records for a page view, on this deployment's public origin. */
export function pageviewUrl(view: string, origin = process.env.VITEHUB_PUBLIC_URL || HOSTED_ORIGIN) {
  const page = workspaceViews.find(name => name === view)
  return new URL(origin).origin + (page ? viewPath(page) : "/")
}
