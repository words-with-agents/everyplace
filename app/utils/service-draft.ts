import { signInTarget } from "../../shared/workspace-routes.ts"

const KEY = "everyplace:service-draft"
const here = () => signInTarget(new URL(location.href))

/** Keeps the draft of this link in the tab, because signing in with another site drops what comes after the #. */
export function keepDraft() {
  if (location.pathname === "/services" && location.hash) sessionStorage.setItem(KEY, here() + location.hash)
}

/** The draft of this link, or `null` when it has none that can be read. A kept one goes back in the address, so that reloading works. */
export function takeDraft(): Record<string, unknown> | null {
  const kept = sessionStorage.getItem(KEY), page = here()
  sessionStorage.removeItem(KEY)
  if (!location.hash && kept?.startsWith(page + "#")) history.replaceState(history.state, "", kept)
  try {
    const input: unknown = JSON.parse(decodeURIComponent(location.hash.slice(1)))
    return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null
  } catch {
    return null
  }
}
