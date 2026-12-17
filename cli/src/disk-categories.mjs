/** Source ids the server accepts as category keys. Anything else never leaves the computer. */
export const CATEGORY_SOURCE = /^[a-z0-9][a-z0-9-]{0,39}$/
export const MAX_CATEGORIES = 40

/**
 * What each whatfrees source can free, largest first, with no path, id, command or evidence.
 * A place inside another entry's folder counts once, under the source that holds it.
 * @param {import("whatfrees").Summary} summary
 */
export function diskCategories(summary) {
  return Object.entries(summary.sources)
    .filter(([source, { safe }]) => CATEGORY_SOURCE.test(source) && safe.entries > 0)
    .map(([source, { safe }]) => ({ source, atLeast: safe.atLeast, atMost: safe.atMost, entries: safe.entries }))
    .sort((a, b) => b.atLeast - a.atLeast)
    .slice(0, MAX_CATEGORIES)
}
