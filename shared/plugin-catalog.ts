import * as v from "valibot"
import { githubRepository, mcpSteps, openaiPluginId, registryName } from "../packages/ai-plugins/src/index.ts"

const id = v.pipe(v.string(), v.regex(/^[a-z0-9-]{1,80}$/))

const listing = {
  id,
  rank: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  name: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(120), v.regex(/^[^<>\r\n]+$/))),
  description: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
}

export const catalogCheck = v.object({
  id: v.pipe(v.string(), v.regex(/^[a-z0-9-]{1,90}$/)),
  step: v.optional(v.picklist(mcpSteps)),
  source: v.optional(v.picklist(["Claude", "MCP Registry", "Provider docs"])),
  registry: v.optional(v.pipe(v.string(), v.maxLength(150), v.regex(registryName))),
  github: v.optional(v.object({
    repo: v.pipe(v.string(), v.maxLength(150), v.regex(githubRepository)),
    stars: v.pipe(v.number(), v.integer(), v.minValue(0)),
    pushedAt: v.pipe(v.string(), v.isoTimestamp()),
  })),
})

export const catalogFeed = v.object({
  version: v.literal(1),
  listings: v.pipe(v.array(v.object({
    ...listing,
    slug: v.pipe(v.string(), v.regex(/^[a-z0-9-]{1,90}$/)),
    kind: v.optional(v.picklist(["plugin", "desktop"])),
    tier: v.optional(v.picklist(["partner", "anthropic"])),
  })), v.minLength(1), v.maxLength(5000), v.check(items => new Set(items.map(item => item.slug)).size === items.length)),
  openai: v.optional(v.pipe(v.array(v.object({
    ...listing,
    pluginId: v.pipe(v.string(), v.regex(openaiPluginId)),
  })), v.maxLength(2000), v.check(items => new Set(items.map(item => item.pluginId)).size === items.length
    && new Set(items.map(item => item.id)).size === items.length))),
  checks: v.optional(v.pipe(v.array(catalogCheck), v.maxLength(7100),
    v.check(items => new Set(items.map(item => (item.source ?? "") + ":" + item.id)).size === items.length))),
  unavailable: v.pipe(v.array(id), v.maxLength(100)),
  notionInstall: v.boolean(),
})

export async function fetchCatalogUpdate() {
  const response = await fetch("https://raw.githubusercontent.com/words-with-agents/everyplace/plugin-catalog/catalog.json", {
    // Workers reject "error". With "manual", a redirect is not followed and fails the check below.
    signal: AbortSignal.timeout(5000), redirect: "manual",
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error("Plugin catalog update unavailable")
  return v.parse(catalogFeed, await response.json())
}
