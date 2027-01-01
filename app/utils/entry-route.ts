const appKeys = ["auth_error", "account", "changelog", "pair", "view", "workspace", "item"]

const publicPages = ["docs", "privacy", "terms", "landing", "catalog", "shared-skill"] as const
const assetRoots = ["/table", "/guide", "/guides/migrate-from-executor", "/everyplace-cli"]

export function staticPublicRoute(url: URL) {
  const path = url.pathname.replace(/\/$/, "")
  if (assetRoots.some(root => path === root || path.startsWith(root + "/"))
    || path === "/plugin-catalog.json" || path === "/executor-catalog.json" || path === "/executor-catalog.v2.json" || /^\/executor-logos-[^/]*\.webp$/.test(path)) return "missing-asset"
  return publicPages.find(page => path === "/" + page)
}

export function entryRoute(url: URL, signedIn: boolean) {
  const page = staticPublicRoute(url)
  if (page) return page
  if (url.pathname !== "/" || appKeys.some(key => url.searchParams.has(key))) return "app"
  return signedIn ? "redirect" : "landing"
}
