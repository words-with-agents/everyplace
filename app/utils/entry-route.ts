const appKeys = ["auth_error", "account", "changelog", "pair", "view", "workspace", "item"]

export function entryRoute(url: URL, signedIn: boolean) {
  if (url.pathname === "/privacy" || url.pathname === "/privacy/") return "privacy"
  if (url.pathname === "/terms" || url.pathname === "/terms/") return "terms"
  if (url.pathname === "/landing" || url.pathname === "/landing/") return "landing"
  if (url.pathname !== "/" || appKeys.some(key => url.searchParams.has(key))) return "app"
  return signedIn ? "redirect" : "landing"
}
