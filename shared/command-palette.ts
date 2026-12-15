// Ranking for the global search: one query over pages, computers, library items and catalog apps.
export interface PaletteEntry {
  label: string
  keywords?: string
  description?: string
}

function startsWord(text: string, term: string) {
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + 1)) {
    if (!at || !/[\p{L}\p{N}]/u.test(text.charAt(at - 1))) return true
  }
  return false
}

function labelScore(label: string, query: string, terms: string[]) {
  if (label === query) return 0
  if (label.startsWith(query)) return 1
  if (label.split(/[\s\-_/.]+/).some(word => word.startsWith(query))) return 2
  if (label.includes(query)) return 3
  return terms.every(term => label.includes(term)) ? 4 : 5
}

/** Entries that contain every word of the query, best label matches first. An empty query keeps the order. */
export function rankEntries<T extends PaletteEntry>(entries: readonly T[], query: string, limit = Infinity): T[] {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, " ")
  if (!normalized) return entries.slice(0, limit)
  const terms = normalized.split(" ")
  const matches = entries.filter(entry => {
    const text = `${entry.label} ${entry.keywords ?? ""}`.toLowerCase()
    const description = entry.description?.toLowerCase() ?? ""
    return terms.every(term => text.includes(term) || startsWord(description, term))
  })
  return rankMatches(matches, normalized, limit)
}

export function rankMatches<T extends PaletteEntry>(matches: readonly T[], query: string, limit: number): T[] {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, " ")
  const terms = normalized.split(" ")
  return matches
    .map(entry => ({ entry, rank: labelScore(entry.label.toLowerCase(), normalized, terms) }))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map(({ entry }) => entry)
}
