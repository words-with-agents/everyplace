import { DESIGN_SHEET } from "../../shared/design-sheet.ts"

type Files = Record<string, string> | null | undefined

/** A skill holds a design when a DESIGN.md or a design sheet sits beside its SKILL.md. */
export const isDesign = (files: Files) =>
  Object.keys(files ?? {}).some(path => path === DESIGN_SHEET || path.toLowerCase() === "design.md")

/** The files that changed since the sheet was drawn. The sheet carries a copy of each file it was drawn from. */
export function changedSinceDrawn(sheet: string, current: ReadonlyMap<string, string>) {
  const text = (value = "") => value.replaceAll("\r\n", "\n").trim()
  return [...sheet.matchAll(/<script type="text\/plain" class="source" data-file="([^"]+)">([\s\S]*?)<\/script>/g)]
    .filter(([, path, drawn]) => text(drawn) !== text(current.get(path!)))
    .map(([, path]) => path!)
}

// A shared skill can bring a sheet someone else wrote. The sandbox keeps it away from the page and the account,
// and this policy limits its network use to the two font hosts the design-sheet skill allows.
const policy = [
  "default-src 'none'", "script-src 'unsafe-inline'", "img-src data:",
  "style-src 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com",
  "font-src data: https://cdn.jsdelivr.net https://fonts.gstatic.com",
].join("; ")

/** The sheet with the policy ahead of everything it contains, so nothing in it can run first. */
export const framedSheet = (sheet: string) =>
  `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">${sheet}`
