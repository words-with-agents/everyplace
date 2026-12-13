import { defineHandler, HTTPError } from "h3"
import { useRuntimeConfig } from "nuxt/server"
import { isHostedOrigin, NON_BROWSER_WRITE_ROUTES } from "../../shared/origin"

export default defineHandler(event => {
  if (!useRuntimeConfig().everyplaceHosted) return
  const { origin, pathname } = new URL(event.req.url)
  const { method, headers } = event.req
  if (method === "GET" || method === "HEAD" || method === "OPTIONS" || !headers.has("cookie")) return
  const source = headers.get("origin")
  if (source && (source !== origin || !isHostedOrigin(origin)) && !NON_BROWSER_WRITE_ROUTES.some(path => pathname === path || pathname.startsWith(`${path}/`))) {
    throw new HTTPError({ status: 403, message: "Cookie-authenticated writes must come from the same origin." })
  }
})
