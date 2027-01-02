import { parseDocument } from "yaml"

// Hooks and approved tools are set on each computer.
const LOCAL = new Set(["hooks", "allowedtools"])
const KEY = /^([A-Za-z_][\w.-]*):(?=[ \t]|$)/
// Three dashes alone on a line open front matter. Claude Code, which acts on these fields, takes more dashes, or text after them, for ordinary text.
const OPEN = /^[\s\x85]*---[^\S\n]*(?:[\n\r\v\f\x85\u2028\u2029]|$)/
// Characters that some YAML readers take for a line break, or ignore.
const ODD = /(?!\t|\r?\n)[\p{Cc}\u2028\u2029\uFEFF]/u
// A value that is an anchor, an alias or a tag.
const MARK = /^[\w.-]+:[ \t]+(?:[&!]\S*|\*[\w-]+)(?=[ \t]|$)/
const EMPTY = "# Everyplace could not read this front matter.\n"

const local = (key: string) => LOCAL.has(key.toLowerCase().replaceAll(/[._-]/g, ""))

/**
 * Whether every reader finds the same fields, or none, and each of them is a skill's to set: each line at the
 * margin is a plain `key:`, a list item, a comment or blank, and the lines under a key keep to its indent.
 */
function plain(front: string) {
  if (ODD.test(front)) return false
  let key = false
  let indent: number | undefined
  for (const line of front.split(/\r?\n/)) {
    const depth = /^[ \t]*/.exec(line)![0].length
    const text = line.slice(depth)
    if (!text || text[0] === "#") continue
    if (line.slice(0, depth).includes("\t")) return false
    if (depth) {
      indent ??= depth
      if (!key || depth < indent) return false
    } else if (!(key && /^-(?: |$)/.test(line))) {
      const name = KEY.exec(line)?.[1]
      if (!name || local(name) || MARK.test(line)) return false
      key = true
      indent = undefined
    }
  }
  return front !== ""
}

/** The fields of a mapping, or nothing when it is something else or can't be read. */
function read(front: string): [string, unknown][] | undefined {
  try {
    const doc = parseDocument(front, { logLevel: "silent", uniqueKeys: false })
    const value: unknown = doc.errors.length ? undefined : doc.toJS({ maxAliasCount: 0 })
    return value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : undefined
  } catch { /* An alias, or nesting too deep to follow. */ }
}

/** The name and description in front matter that can't be read, when each is plainly there on its own line. */
const nameAndDescription = (front: string) => ["name", "description"].flatMap((key): [string, unknown][] => {
  const line = new RegExp(`^${key}:[ \\t]+(\\S.*)$(?!\\s*\\n[ \\t]+\\S)`, "m").exec(front)
  if (!line) return []
  const value = read(line[0])?.[0]?.[1] ?? /^[\p{L}\p{N}].*?(?=[ \t]#|$)/u.exec(line[1]!.trimEnd())?.[0]
  return value && typeof value !== "object" ? [[key, value]] : []
})

/** One JSON value per line, each of them plain by the rule above, so the result reads the same and stays as it is. */
function write(fields: [string, unknown][]) {
  return fields.filter(([key]) => /^[A-Za-z_][\w.-]*$/.test(key))
    // Some readers stop at any `---`.
    .map(([key, value]) => `${key}: ${JSON.stringify(value).replace(/[\x7F-\x9F\u2028\u2029\uFEFF]|-(?=--)/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`)
    .filter(plain).join("") || EMPTY
}

/**
 * A skill as a computer gets it: its text, without the tools and hooks that are set on each computer.
 * Front matter in ordinary form without them stays byte for byte. Anything else is written again from what
 * was read, or from its name and description when it can't be read. What holds no fields stays as text.
 */
export function inertSkill(body: string) {
  const open = OPEN.exec(body)?.[0]
  if (!open) return body
  const rest = body.slice(open.length)
  const close = /^---[^\S\n]*(?:\n|$)/m.exec(rest)
  const front = close ? rest.slice(0, close.index) : rest
  const text = close ? rest.slice(close.index + close[0].length) : ""
  if (plain(front)) {
    if (/^\uFEFF?---[ \t]*\r?\n$/.test(open) && (!close || /^---\r?\n?$/.test(close[0]))) return body
    return `---\n${front.replace(/\n?$/, "\n")}---\n${text}`
  }
  const fields = read(front) ?? (close ? nameAndDescription(front) : [])
  return fields.length ? `---\n${write(fields)}---\n${text}` : `---\n${EMPTY}---\n${rest}`
}
