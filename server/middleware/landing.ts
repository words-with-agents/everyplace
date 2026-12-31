import { defineHandler } from "h3"
import { whoasks } from "whoasks/core"
import { entryRoute } from "../../app/utils/entry-route.ts"

const site = whoasks()

export default defineHandler(async ({ req, res, url }) => {
  if (req.method !== "GET" && req.method !== "HEAD") return
  const index = url.pathname === "/llms.txt"
  if (!index && !["/", "/landing", "/landing/", "/index.md", "/landing.md"].includes(url.pathname)) return

  const pick = site.ask(req, ["html", "markdown"])
  if (!index && entryRoute(pick.url, false) !== "landing") return
  res.headers.append("Link", '</index.md>; rel="alternate"; type="text/markdown"')
  if (!index) res.headers.append("Vary", "Accept")
  if (!index && pick.form !== "markdown") return

  res.headers.set("Content-Type", (index ? "text/plain" : pick.type) + "; charset=utf-8")
  if (req.method === "HEAD") return ""
  const { landingMarkdown } = await import("../utils/landing-markdown.ts")
  return landingMarkdown(url.origin)
})
