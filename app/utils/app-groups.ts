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

export function appGroup(app: CatalogApp) {
  if (app.id === "granola" || app.id === "wispr-flow") return "Meetings"
  return topics.find(([, pattern]) => pattern.test(app.category))?.[0] ?? "More"
}

export function groupApps(apps: CatalogApp[]) {
  const groups = new Map<string, CatalogApp[]>([...topics.map(([name]): [string, CatalogApp[]] => [name, []]), ["More", []]])
  for (const app of apps) groups.get(appGroup(app))!.push(app)
  return new Map([["All", apps] as const, ...Array.from(groups).filter(([, list]) => list.length)])
}
