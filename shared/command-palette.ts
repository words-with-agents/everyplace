// Ranking for the global search: one query over pages, computers, library items and catalog apps.
export interface PaletteEntry {
  label: string
  keywords?: string
  description?: string
}

const WORD_CHAR = /[\p{L}\p{N}]/u
const LABEL_SPLIT = /[\s\-_/.]/
const WHITESPACE = /\s+/g

function startsWord(text: string, term: string) {
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + 1)) {
    if (!at || !WORD_CHAR.test(text.charAt(at - 1))) return true
  }
  return false
}

function labelScore(label: string, query: string, terms: string[], queryHasSeparator: boolean) {
  if (label === query) return 0
  if (label.startsWith(query)) return 1
  const at = label.indexOf(query, 1)
  if (at !== -1) {
    if (!queryHasSeparator) {
      for (let pos = at; pos !== -1; pos = label.indexOf(query, pos + 1)) {
        if (LABEL_SPLIT.test(label.charAt(pos - 1))) return 2
      }
    }
    return 3
  }
  return terms.every(term => label.includes(term)) ? 4 : 5
}

function rankPrepared<T extends PaletteEntry>(matches: readonly T[], normalized: string, terms: string[], limit: number): T[] {
  const queryHasSeparator = LABEL_SPLIT.test(normalized)
  return matches
    .map(entry => ({ entry, rank: labelScore(entry.label.toLowerCase(), normalized, terms, queryHasSeparator) }))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map(({ entry }) => entry)
}

/** Entries that contain every word of the query, best label matches first. An empty query keeps the order. */
export function rankEntries<T extends PaletteEntry>(entries: readonly T[], query: string, limit = Infinity): T[] {
  const normalized = query.trim().toLowerCase().replace(WHITESPACE, " ")
  if (!normalized) return entries.slice(0, limit)
  const terms = normalized.split(" ")
  const queryHasSeparator = LABEL_SPLIT.test(normalized)
  const scored: { entry: T; rank: number }[] = []
  for (const entry of entries) {
    const label = entry.label.toLowerCase()
    let keywords: string | undefined
    let description: string | undefined
    let matched = true
    for (const term of terms) {
      if (label.includes(term)) continue
      if (entry.keywords) {
        keywords ??= entry.keywords.toLowerCase()
        if (keywords.includes(term)) continue
      }
      if (entry.description) {
        description ??= entry.description.toLowerCase()
        if (startsWord(description, term)) continue
      }
      matched = false
      break
    }
    if (matched) scored.push({ entry, rank: labelScore(label, normalized, terms, queryHasSeparator) })
  }
  scored.sort((a, b) => a.rank - b.rank)
  return (limit < scored.length ? scored.slice(0, limit) : scored).map(({ entry }) => entry)
}

export function rankMatches<T extends PaletteEntry>(matches: readonly T[], query: string, limit: number): T[] {
  const normalized = query.trim().toLowerCase().replace(WHITESPACE, " ")
  return rankPrepared(matches, normalized, normalized.split(" "), limit)
}
