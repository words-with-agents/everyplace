import { summarize } from "whatfrees"

/** Source ids the server accepts as category keys. Anything else never leaves the computer. */
export const CATEGORY_SOURCE = /^[a-z0-9][a-z0-9-]{0,39}$/
export const MAX_CATEGORIES = 40

/**
 * What each whatfrees source could free on its own, largest first, with no path, id, command or evidence.
 * Every source is summarized apart, so an entry another source's folder holds counts in both.
 * @param {import("whatfrees").Report} report
 */
export function diskCategories(report) {
  const sources = new Set(report.entries.map(entry => entry.source).filter(source => CATEGORY_SOURCE.test(source)))
  return [...sources]
    .map((source) => {
      const { safe } = summarize({ ...report, entries: report.entries.filter(entry => entry.source === source) }).verdicts
      return { source, atLeast: safe.atLeast, atMost: safe.atMost, entries: safe.entries }
    })
    .filter(category => category.entries > 0)
    .sort((a, b) => b.atLeast - a.atLeast)
    .slice(0, MAX_CATEGORIES)
}
