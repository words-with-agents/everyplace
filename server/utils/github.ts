import { forgeProvider } from "vite-hub/forge"

export function skillGithubProvider(token?: string) {
  return forgeProvider({
    forge: "github", token, readOnly: !token, timeout: 15000, userAgent: "everyplace", conditionalRequests: false,
    fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
  })
}
