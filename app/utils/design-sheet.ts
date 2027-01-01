import { DESIGN_SHEET } from "../../shared/design-sheet.ts"

type Files = Record<string, string> | null | undefined

/** A skill holds a design when a DESIGN.md or a design sheet sits beside its SKILL.md. */
export const isDesign = (files: Files) =>
  Object.keys(files ?? {}).some(path => path === DESIGN_SHEET || path.toLowerCase() === "design.md")

/** The attributes and text of each closed `<script>`, in one pass: an unclosed one ends the search, as nothing after it can close. */
function* scripts(sheet: string): Generator<[attributes: string, text: string]> {
  const open = /<script\b/gi
  const close = /<\/script>/gi
  while (open.test(sheet)) {
    const end = sheet.indexOf(">", open.lastIndex)
    if (end < 0) return
    close.lastIndex = end + 1
    const closing = close.exec(sheet)
    if (!closing) return
    yield [sheet.slice(open.lastIndex, end), sheet.slice(end + 1, closing.index)]
    open.lastIndex = close.lastIndex
  }
}

/**
 * What changed since the sheet was drawn. The sheet carries a copy of each text file it was drawn from, with "</" written
 * as "<\/" and "<!--" as "<\!--". SKILL.md can be newer than the sheet, so it counts only when the sheet has a copy.
 */
export function changedSinceDrawn(sheet: string, current: ReadonlyMap<string, string>) {
  const text = (value?: string) => value?.replaceAll("\r\n", "\n").replace(/<\\([/!])/g, "<$1").trim()
  const drawn = new Map<string, string>()
  for (const [attributes, copy] of scripts(sheet)) {
    const path = attributes.match(/\bdata-file=(["'])(.*?)\1/)?.[2]
    if (path) drawn.set(path.replaceAll("&amp;", "&"), copy)
  }
  const changed = [...current.keys()].filter(path =>
    path !== DESIGN_SHEET && (path !== "SKILL.md" || drawn.has(path)) && text(current.get(path)) !== text(drawn.get(path)))
  // A shared sheet can name any path, so a path the skill does not have is not shown.
  return [...drawn.keys()].some(path => !current.has(path)) ? [...changed, "a removed file"] : changed
}

// A shared skill can bring a sheet someone else wrote. The sandbox keeps it away from the page and the account,
// and this policy limits its network use to the font hosts the design-sheet skill allows. Neither stops the sheet from
// opening another address in its own frame. The frame-src policy in nuxt.config.ts does.
const policy = [
  "default-src 'none'", "script-src 'unsafe-inline'", "img-src data:",
  "style-src 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com",
  "font-src data: https://cdn.jsdelivr.net https://fonts.gstatic.com",
].join("; ")

/** The sheet with the policy ahead of everything it contains, so nothing in it can run first. */
export const framedSheet = (sheet: string) =>
  `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">${sheet}`
