import providers from "./plugin-catalog-docs.json" with { type: "json" }
import { publicRequest, publicUrl } from "./public-plugin-catalog.mjs"

async function readDocumentation(url) {
  const response = await publicRequest(url, { signal: AbortSignal.timeout(8000) })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error("Documentation unavailable")
  }
  let size = 0
  const chunks = []
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 3 * 1024 * 1024) throw new Error("Documentation too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString()
}

// Bind cross-domain and regional endpoints to a reviewed product, not just
// a company. Recheck the exact URL on the original page on each refresh.
export async function documentedServer(id, pluginId, publisher, read = readDocumentation) {
  const provider = Object.hasOwn(providers, id) && providers[id]
  if (!provider) return
  if (provider.pluginId !== pluginId || provider.publisher !== publisher) throw new Error("Publisher or install ID changed")
  const { page, endpoint, template } = provider
  const text = (await read(page)).replaceAll("\\/", "/").replaceAll("&lt;", "<").replaceAll("&gt;", ">")
  const target = endpoint?.replace(/\/$/, "") ?? template
  const pattern = new RegExp(String.raw`(?<![\w/=?])${RegExp.escape(target)}/?(?=$|[\s"'<>\x60*)\]\\]|[.,;](?=\s|$))`)
  if (!pattern.test(text)) throw new Error("Documented MCP address changed")
  if (template) return { step: "Account URL required" }
  return { mcp: endpoint }
}

// For an unreviewed app accept only an explicit first-party declaration.
// Leave arbitrary prose, custom domains and multiple candidates to the weekly agent run.
export async function publishedServer(origin, read = readDocumentation) {
  const domain = new URL(origin).hostname.replace(/^www\./, "")
  const card = await read(origin + "/.well-known/mcp.json").catch(() => undefined)
  if (card?.trimStart().startsWith("{")) {
    const { transport, transports } = JSON.parse(card)
    if (transports || transport?.type !== "streamable-http" || typeof transport.endpoint !== "string") return
    const url = publicUrl(transport.endpoint)
    if (url && url.href === transport.endpoint && !/[?%#]/.test(url.href)
      && (url.hostname === domain || url.hostname.endsWith("." + domain))) return { mcp: url.href }
    return
  }
  const index = await read(origin + "/llms.txt").catch(() => "")
  const lines = index.split("\n").filter(line => /\bmcp (server|endpoint|url)\b/i.test(line))
  const urls = new Set(lines.flatMap(line => line.match(/https:\/\/[^\s)`"<>]+/g) ?? []))
  const [mcp] = urls
  if (urls.size === 1 && (mcp === "https://mcp." + domain + "/mcp" || mcp === origin + "/mcp")) return { mcp }
}
