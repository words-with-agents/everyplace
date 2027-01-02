import { forgeProvider } from "vite-hub/forge"

export function skillGithubProvider(token?: string) {
  return forgeProvider({
    forge: "github", token, readOnly: !token, timeout: 15000, userAgent: "everyplace", conditionalRequests: false,
    // Workers reject "error", and the provider follows a redirect that it receives, so refuse it here.
    fetch: async (url, init) => {
      const response = await fetch(url, { ...init, redirect: "manual" })
      if (response.status < 300 || response.status >= 400) return response
      await response.body?.cancel()
      throw new TypeError("GitHub answered with a redirect.")
    },
  })
}
