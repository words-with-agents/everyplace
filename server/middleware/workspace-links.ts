import { defineHandler, redirect } from "h3"
import { viewPath, workspaceViews } from "../../shared/workspace-routes.ts"

export default defineHandler(({ req, url }) => {
  if (req.method !== "GET" && req.method !== "HEAD") return
  if (url.pathname !== "/") {
    if (url.pathname.endsWith("/") && workspaceViews.some(name => viewPath(name) + "/" === url.pathname))
      return redirect(url.pathname.slice(0, -1) + url.search, 302)
    return
  }
  const query = new URLSearchParams(url.search)
  const legacy = query.get("view")
  if (legacy === null) return
  const view = workspaceViews.find(name => name === legacy) ?? "home"
  query.delete("view")
  return redirect(viewPath(view) + (query.size ? "?" + query : ""), 302)
})
