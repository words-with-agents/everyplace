import { rankEntries } from "./command-palette.ts"
import { skillFields } from "./skill-fields.ts"

export function searchSkills<T extends { name: string; body: string }>(items: T[], query: string) {
  const entries = items.map(({ body, ...item }) => {
    const description = skillFields(body).description.trim()
    return {
      label: item.name,
      description,
      summary: description ? { ...item, description } : item,
    }
  })
  return rankEntries(entries, query).map(entry => entry.summary)
}
