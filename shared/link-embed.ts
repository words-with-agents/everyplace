/** The read-only live view of one session that Drop frames. It is the only page another site may frame. */
export const LINK_EMBED_PATH = "/link/embed"

/** The Drop origins that may frame it, separated by spaces. `NUXT_PUBLIC_LINK_EMBED_ORIGINS` replaces the list. */
export const LINK_EMBED_ORIGINS = "https://drop.vitehub.dev"

export const embedOrigins = (list: string) => list.split(/\s+/).filter(Boolean)

export const linkEmbedHeaders = (list: string) => ({
  "cache-control": "private, no-store",
  "content-security-policy": `frame-ancestors ${embedOrigins(list).join(" ")}`,
})
