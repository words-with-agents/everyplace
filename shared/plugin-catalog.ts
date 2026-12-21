import * as v from "valibot"

const id = v.pipe(v.string(), v.regex(/^[a-z0-9-]{1,80}$/))

export const catalogFeed = v.object({
  version: v.literal(1),
  listings: v.pipe(v.array(v.object({
    id,
    slug: v.pipe(v.string(), v.regex(/^[a-z0-9-]{1,90}$/)),
    name: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z][A-Za-z0-9]{1,39}$/))),
    description: v.pipe(v.string(), v.minLength(1), v.maxLength(240)),
  })), v.minLength(1), v.maxLength(100)),
  unavailable: v.pipe(v.array(id), v.maxLength(100)),
  notionInstall: v.boolean(),
})

export async function fetchCatalogUpdate() {
  const response = await fetch("https://raw.githubusercontent.com/words-with-agents/everyplace/plugin-catalog/catalog.json", {
    signal: AbortSignal.timeout(5000), redirect: "error",
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error("Plugin catalog update unavailable")
  return v.parse(catalogFeed, await response.json())
}
