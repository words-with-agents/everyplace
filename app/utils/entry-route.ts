const appKeys = ["auth_error", "account", "changelog", "pair", "view", "workspace", "item"]

export function isPublicLanding(url: URL) {
  return url.pathname === "/" && !appKeys.some(key => url.searchParams.has(key))
}
