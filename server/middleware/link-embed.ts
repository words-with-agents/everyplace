import { defineHandler } from "h3"
import { useRuntimeConfig } from "nuxt/server"
import { LINK_EMBED_PATH, linkEmbedHeaders } from "../../shared/link-embed"

// Workspace pages send `x-frame-options: DENY` from route rules. The embed has no rule, and its frame
// ancestors come from runtime config, so a deployment can name its own Drop.
export default defineHandler(({ url, res }) => {
  if (url.pathname !== LINK_EMBED_PATH) return
  for (const [name, value] of Object.entries(linkEmbedHeaders(useRuntimeConfig().public.linkEmbedOrigins))) res.headers.set(name, value)
})
