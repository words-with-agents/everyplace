const workspaceKeys = ["view", "workspace", "item"]
const appKeys = ["auth_error", "account", "changelog", "pair", ...workspaceKeys]

export function entryRoute(url: URL, signedIn: boolean) {
  if (url.pathname === "/landing" || url.pathname === "/landing/") return "landing"
  if (url.pathname !== "/" || appKeys.some(key => url.searchParams.has(key))) return "app"
  return signedIn ? "redirect" : "landing"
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
