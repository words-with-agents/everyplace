export const workspaceViews = ["home", "workflows", "plugins", "guide", "skills", "add-skill", "connections", "models", "teleproxy", "webhooks", "tasks", "scripts", "instructions", "computers", "usage", "history", "doctor", "feedback", "link"] as const
export type View = typeof workspaceViews[number]

export function viewPath(view: View) {
  if (view === "home") return "/"
  if (view === "guide") return "/documentation"
  if (view === "add-skill") return "/skills/new"
  return "/" + view
}

function section(path: string) {
  return workspaceViews.find(name => viewPath(name) === path) ?? "home"
}

export function workspaceView(path: string, allowed: readonly View[]) {
  const view = section(path)
  return allowed.includes(view) ? view : "home"
}

export function signInTarget(url: URL, failed = false) {
  const path = ["/oauth", "/services"].includes(url.pathname) ? url.pathname : viewPath(section(url.pathname))
  const query = url.search.slice(1).split("&").filter(Boolean)
  const params = url.searchParams.has("auth_error")
    ? query.filter(part => ![...new URLSearchParams(part).keys()].some(key => ["auth_error", "error", "error_description"].includes(key)))
    : query
  if (failed) params.push("auth_error=1")
  return path + (params.length ? "?" + params.join("&") : "")
}
