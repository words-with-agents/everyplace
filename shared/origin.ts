/** Words With Agents' own Everyplace. Self-hosted builds put their VITEHUB_PUBLIC_URL wherever this appears. */
export const HOSTED_ORIGIN = "https://everyplace.dev"
export const LEGACY_HOSTED_ORIGIN = "https://loadout.wordswithagents.com"

export const isHostedOrigin = (origin: string) => origin === HOSTED_ORIGIN || origin === LEGACY_HOSTED_ORIGIN

export const NON_BROWSER_WRITE_ROUTES = ["/mcp", "/api/device/pair", "/api/device/sync", "/api/device/unpair", "/api/device/tailscale", "/api/device/usage", "/api/device/teleproxy", "/api/device/activity", "/api/device/answer"]
