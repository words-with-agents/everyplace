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

function collectBuckets<T>(buckets: readonly (readonly T[])[], limit: number): T[] {
  const out: T[] = []
  for (let r = 0; r < buckets.length; r++) {
    const bucket = buckets[r]!
    for (let i = 0; i < bucket.length; i++) {
      out.push(bucket[i]!)
      if (out.length >= limit) return out
    }
  }
  return out
}

function trimCutoff(buckets: readonly (readonly unknown[])[], limit: number, cutoff: number): number {
  let count = 0
  for (let r = 0; r <= cutoff; r++) {
    count += buckets[r]!.length
    if (count >= limit) return r - 1
  }
  return cutoff
}

/** Ranks pre-filtered items by label without sorting the full array. */
export function rankByLabel<T>(matches: readonly T[], getLabel: (item: T) => string, query: string, limit: number): T[] {
  if (limit <= 0 || !matches.length) return []
  const normalized = query.trim().toLowerCase().replace(WHITESPACE, " ")
  const terms = normalized.split(" ")
  const queryHasSeparator = LABEL_SPLIT.test(normalized)
  const buckets: [T[], T[], T[], T[], T[], T[]] = [[], [], [], [], [], []]
  let cutoff = 5
  for (let i = 0; i < matches.length; i++) {
    const item = matches[i]!
    const label = getLabel(item).toLowerCase()
    if (cutoff === 0) {
      if (label !== normalized) continue
      buckets[0].push(item)
      if (buckets[0].length >= limit) break
      continue
    }
    if (cutoff === 1) {
      if (!label.startsWith(normalized)) continue
      const rank = label.length === normalized.length ? 0 : 1
      buckets[rank].push(item)
      cutoff = trimCutoff(buckets, limit, cutoff)
      if (cutoff < 0) break
      continue
    }
    if (cutoff < 4 && !label.includes(normalized)) continue
    const rank = labelScore(label, normalized, terms, queryHasSeparator)
    if (rank > cutoff) continue
    buckets[rank]!.push(item)
    if (limit !== Infinity) {
      cutoff = trimCutoff(buckets, limit, cutoff)
      if (cutoff < 0) break
    }
  }
  return collectBuckets(buckets, limit)
}

const lowerLabelsCache = new WeakMap<readonly PaletteEntry[], string[]>()

function lowerLabels(entries: readonly PaletteEntry[]): string[] {
  const cached = lowerLabelsCache.get(entries)
  if (cached && cached.length === entries.length) return cached
  const labels = entries.map(entry => entry.label.toLowerCase())
  lowerLabelsCache.set(entries, labels)
  return labels
}

/** Entries that contain every word of the query, best label matches first. An empty query keeps the order. */
export function rankEntries<T extends PaletteEntry>(entries: readonly T[], query: string, limit = Infinity): T[] {
  if (limit <= 0 || !entries.length) return []
  const normalized = query.trim().toLowerCase().replace(WHITESPACE, " ")
  if (!normalized) return entries.slice(0, limit)
  const terms = normalized.split(" ")
  const queryHasSeparator = LABEL_SPLIT.test(normalized)
  const labels = lowerLabels(entries)
  const buckets: [T[], T[], T[], T[], T[], T[]] = [[], [], [], [], [], []]
  let cutoff = 5
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const label = labels[i]!
    if (cutoff === 0) {
      if (label !== normalized) continue
      buckets[0].push(entry)
      if (buckets[0].length >= limit) break
      continue
    }
    if (cutoff === 1) {
      if (!label.startsWith(normalized)) continue
      const rank = label.length === normalized.length ? 0 : 1
      buckets[rank].push(entry)
      cutoff = trimCutoff(buckets, limit, cutoff)
      if (cutoff < 0) break
      continue
    }
    if (cutoff < 4 && !label.includes(normalized)) continue
    let keywords: string | undefined
    let description: string | undefined
    let matched = true
    let allInLabel = true
    for (let j = 0; j < terms.length; j++) {
      const term = terms[j]!
      if (label.includes(term)) continue
      allInLabel = false
      if (cutoff < 5) {
        matched = false
        break
      }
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
    if (!matched) continue
    const rank = allInLabel ? labelScore(label, normalized, terms, queryHasSeparator) : 5
    if (rank > cutoff) continue
    buckets[rank]!.push(entry)
    if (limit !== Infinity) {
      cutoff = trimCutoff(buckets, limit, cutoff)
      if (cutoff < 0) break
    }
  }
  return collectBuckets(buckets, limit)
}

export function rankMatches<T extends PaletteEntry>(matches: readonly T[], query: string, limit: number): T[] {
  return rankByLabel(matches, entry => entry.label, query, limit)
}
