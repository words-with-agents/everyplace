// Ranking for the global search: one query over pages, computers, library items and catalog apps.
export interface PaletteEntry {
  label: string
  keywords?: string
}

function labelScore(label: string, query: string) {
  if (label === query) return 0
  if (label.startsWith(query)) return 1
  if (label.split(/[\s\-_/.]+/).some(word => word.startsWith(query))) return 2
  if (label.includes(query)) return 3
  return 4
}

/** Entries that contain every word of the query, best label matches first. An empty query keeps the order. */
export function rankEntries<T extends PaletteEntry>(entries: readonly T[], query: string, limit = Infinity): T[] {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, " ")
  if (!normalized) return entries.slice(0, limit)
  const terms = normalized.split(" ")
  const matches = entries.filter(entry => {
    const text = `${entry.label} ${entry.keywords ?? ""}`.toLowerCase()
    return terms.every(term => text.includes(term))
  })
  return rankMatches(matches, normalized, limit)
}

export function rankMatches<T extends PaletteEntry>(matches: readonly T[], query: string, limit: number): T[] {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, " ")
  return matches
    .map(entry => ({ entry, rank: labelScore(entry.label.toLowerCase(), normalized) }))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map(({ entry }) => entry)
}
