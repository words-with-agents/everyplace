import { rankEntries } from "./command-palette.ts"
import { skillDescription } from "./skill-fields.ts"

export function searchSkills<T extends { name: string; body: string }>(items: T[], query: string) {
  const entries = items.map(({ body, ...item }) => {
    const description = skillDescription(body).trim()
    return {
      label: item.name,
      description,
      summary: description ? { ...item, description } : item,
    }
  })
  return rankEntries(entries, query).map(entry => entry.summary)
}
