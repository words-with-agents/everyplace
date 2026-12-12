// Run with node scripts/update-connection-catalog.mjs to refresh the public Executor snapshot.
import { writeFile } from "node:fs/promises"
import icons from "@iconify-json/simple-icons/icons.json" with { type: "json" }

const response = await fetch("https://catalog.executor.sh/index.json")
if (!response.ok) throw new Error(`Executor catalog returned ${response.status}`)
const { apps } = await response.json()

// Use the local icon collection so browsing apps never requests logos from Executor.
const aliases = { outlook: "microsoftoutlook", twitter: "x", excel: "microsoftexcel", perplexityai: "perplexity" }
const catalog = new Map()
for (const { id, name, category, package: pkg } of apps) {
  if (!pkg.startsWith("@executor.sh/") || catalog.has(id)) continue
  const slug = aliases[id] ?? id.replaceAll("-", "")
  const icon = Object.hasOwn(icons.icons, slug) ? slug : undefined
  const label = (category || "Other").replace(/\b(ai|crm|sms|it|hr|url)\b|^./g, word => word.toUpperCase())
  catalog.set(id, JSON.stringify({ id, name, category: label, icon }))
}
await writeFile(new URL("../public/executor-catalog.json", import.meta.url), `[\n${[...catalog.values()].join(",\n")}\n]\n`)
