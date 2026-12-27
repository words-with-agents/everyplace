import type { CatalogApp } from "./connection-catalog"

const topics: [string, RegExp][] = [
  ["Meetings", /meeting|video conferencing|scheduling|transcription|webinar|event management/i],
  ["Sales & support", /sales|crm|contact management|customer|call tracking/i],
  ["Marketing", /marketing|social media|ads & conversion|newsletter|reviews|drip emails/i],
  ["Messages", /email|chat|communication|phone|notifications/i],
  ["Docs & files", /document|files|storage|spreadsheet|signature|note/i],
  ["Productivity", /productiv|project|product management|task|time tracking|bookmark|collaboration|assistant/i],
  ["Design & media", /image|design|video|website|content generation/i],
  ["Business", /accounting|commerce|business|payment|hr |human resources|tax|invoice|fundraising|forms/i],
  ["Data & tech", /developer|analytics|database|AI |artificial intelligence|security|IT operations|server|protocol|internet of things|app builder/i],
]

const categoryGroupCache = new Map<string, string>()

function categoryGroup(category: string): string {
  const cached = categoryGroupCache.get(category)
  if (cached !== undefined) return cached
  let group = "More"
  for (let i = 0; i < topics.length; i++) {
    const [name, pattern] = topics[i]!
    if (pattern.test(category)) {
      group = name
      break
    }
  }
  if (categoryGroupCache.size < 1024) categoryGroupCache.set(category, group)
  return group
}

export function appGroup(app: CatalogApp) {
  if (app.id === "granola" || app.id === "wispr-flow") return "Meetings"
  return categoryGroup(app.category)
}

export function groupApps(apps: CatalogApp[]) {
  const groups = new Map<string, CatalogApp[]>()
  for (let i = 0; i < topics.length; i++) groups.set(topics[i]![0], [])
  groups.set("More", [])
  for (let i = 0; i < apps.length; i++) {
    const app = apps[i]!
    groups.get(appGroup(app))!.push(app)
  }
  const result = new Map<string, CatalogApp[]>([["All", apps]])
  for (const [name, list] of groups) {
    if (list.length) result.set(name, list)
  }
  return result
}
