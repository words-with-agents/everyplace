const workspaceKeys = ["view", "workspace", "item"]
const appKeys = ["auth_error", "account", "changelog", "pair", ...workspaceKeys]

export function isPublicLanding(url: URL) {
  return url.pathname === "/" && !appKeys.some(key => url.searchParams.has(key))
}

export function socialReturnURLs(url: URL) {
  const workspace = new URLSearchParams()
  if (url.pathname === "/") {
    for (const key of workspaceKeys) {
      for (const value of url.searchParams.getAll(key)) workspace.append(key, value)
    }
  }

  const callbackURL = url.pathname === "/oauth" ? "/oauth" + url.search : workspace.size ? `/?${workspace}` : "/"
  workspace.set("auth_error", "1")
  return { callbackURL, errorCallbackURL: `/?${workspace}` }
}
