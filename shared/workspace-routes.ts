export const workspaceViews = ["home", "skills", "add-skill", "connections", "teleproxy", "scripts", "instructions", "computers", "usage", "doctor", "feedback"] as const
export type View = typeof workspaceViews[number]

export function viewPath(view: View) {
  if (view === "home") return "/"
  if (view === "add-skill") return "/skills/new"
  return "/" + view
}

function section(path: string) {
  return workspaceViews.find(name => viewPath(name) === path) ?? "home"
}

export function workspaceView(path: string, teleproxy: boolean) {
  const view = section(path)
  return view === "teleproxy" && !teleproxy ? "home" : view
}

export function signInTarget(url: URL) {
  if (url.pathname === "/oauth") return "/oauth" + url.search
  const query = new URLSearchParams(url.search)
  query.delete("auth_error")
  return viewPath(section(url.pathname)) + (query.size ? "?" + query : "")
}
