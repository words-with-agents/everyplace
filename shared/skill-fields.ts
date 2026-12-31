export const FRONT = /^\uFEFF?---\r?\n([\s\S]*?\n)?---(?:\r?\n|$)/
export const OPEN_FRONT = /^\uFEFF?---\r?\n/
const MAX_FIELD_CACHE = 4096
const MAX_CACHED_HEADER = 4096

export type Field = "name" | "description"
export type ParsedFields = { name: string; description: string; editable: { name: boolean; description: boolean } }

const fieldCache = new Map<string, { header: string; fields: ParsedFields }>()
let textEncoder: TextEncoder | undefined
let textDecoder: TextDecoder | undefined

function detachString(value: string): string {
  if (!value) return ""
  if (typeof Buffer !== "undefined") return Buffer.from(value, "utf16le").toString("utf16le")
  textEncoder ??= new TextEncoder()
  textDecoder ??= new TextDecoder()
  return textDecoder.decode(textEncoder.encode(value))
}

const YAML_BOOL = /^(?:true|True|TRUE|false|False|FALSE)$/
const YAML_NULL = /^(?:null|Null|NULL|~)$/
const YAML_NUM = /^(?:[-+]?(?:[0-9]+|(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?)|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?(?:\.inf|\.Inf|\.INF)|\.nan|\.NaN|\.NAN)$/
const SIMPLE_ESCAPES: Record<string, string> = {
  "0": "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v",
  f: "\f", r: "\r", e: "\x1b", " ": " ", "\"": "\"", "/": "/", "\\": "\\",
  N: "\u0085", _: "\u00A0", L: "\u2028", P: "\u2029",
}

const NON_STRING_STD_TAG = /^(?:!!(?:int|float|bool|null|seq|map|binary|timestamp|omap|pairs|set)|!<tag:yaml\.org,2002:(?:int|float|bool|null|seq|map|binary|timestamp|omap|pairs|set)>)$/
const isStringTag = (tag?: string) => !tag || tag === "!!str" || tag === "!<tag:yaml.org,2002:str>"
const isBlank = (line: string) => /^[ \t]*$/.test(line)
const isBlankOrComment = (line: string) => /^[ \t]*(?:#.*)?$/.test(line)

function leadingSpaces(line: string): number {
  let n = 0
  while (n < line.length && line[n] === " ") n++
  return n
}

function hasTabIndent(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\t") return true
    if (line[i] !== " ") return false
  }
  return false
}

function checkTrailingComment(rest: string): boolean {
  let i = 0
  while (i < rest.length && (rest[i] === " " || rest[i] === "\t")) i++
  return i === rest.length || rest[i] === "#"
}

function stripInlineComment(text: string): string {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) {
      return text.slice(0, i).replace(/[ \t]+$/, "")
    }
  }
  return text.replace(/[ \t]+$/, "")
}

function resolvePlain(raw: string, tag?: string): unknown {
  if (tag && NON_STRING_STD_TAG.test(tag)) return null
  if (tag) return raw
  if (raw === "" || YAML_NULL.test(raw)) return null
  if (YAML_BOOL.test(raw)) return raw[0] === "t" || raw[0] === "T"
  if (YAML_NUM.test(raw)) return Number(raw)
  return raw
}

function applyTag(value: unknown, tag?: string): unknown {
  if (tag && NON_STRING_STD_TAG.test(tag)) return null
  return value
}

// Trim only the current segment so folding a newline never rescans earlier lines.
function trimQuotedSegment(value: string): string {
  let end = value.length
  while (end > 0 && (value[end - 1] === " " || value[end - 1] === "\t")) end--
  return value.slice(0, end)
}

function parseQuoted(lines: string[], startLine: number, startCol: number): { value: string; line: number; col: number } | null {
  const quote = lines[startLine]![startCol]!
  let line = startLine
  let col = startCol + 1
  const parts: string[] = []
  let out = ""
  while (line < lines.length) {
    const text = lines[line]!
    if (col >= text.length) {
      parts.push(trimQuotedSegment(out))
      let empty = 0
      line++
      while (line < lines.length && isBlank(lines[line]!)) {
        empty++
        line++
      }
      if (line >= lines.length) return null
      out = empty > 0 ? "\n".repeat(empty) : " "
      col = 0
      while (col < lines[line]!.length && (lines[line]![col] === " " || lines[line]![col] === "\t")) col++
      continue
    }
    const ch = text[col]!
    if (ch === quote) {
      if (quote === "'" && text[col + 1] === "'") {
        out += "'"
        col += 2
        continue
      }
      return { value: parts.join("") + out, line, col: col + 1 }
    }
    if (quote === "\"" && ch === "\\") {
      col++
      if (col >= text.length) {
        line++
        if (line >= lines.length) return null
        col = 0
        while (col < lines[line]!.length && (lines[line]![col] === " " || lines[line]![col] === "\t")) col++
        continue
      }
      const esc = text[col]!
      if (esc in SIMPLE_ESCAPES) {
        out += SIMPLE_ESCAPES[esc]
        col++
      } else if (esc === "x" || esc === "u" || esc === "U") {
        const len = esc === "x" ? 2 : esc === "u" ? 4 : 8
        const hex = text.slice(col + 1, col + 1 + len)
        if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex)) return null
        const cp = Number.parseInt(hex, 16)
        if (cp > 0x10ffff) return null
        out += String.fromCodePoint(cp)
        col += 1 + len
      } else {
        return null
      }
      continue
    }
    out += ch
    col++
  }
  return null
}

function parseNodeProps(rest: string): { anchor?: string; tag?: string; rest: string } | null {
  let anchor: string | undefined
  let tag: string | undefined
  let s = rest.trimStart()
  while (s.startsWith("&") || s.startsWith("!")) {
    if (s.startsWith("&")) {
      if (anchor !== undefined) return null
      const m = s.match(/^&([^\s,[\]{}]+)(?:[ \t]+(.*)|$)/)
      if (!m) return null
      anchor = m[1]
      s = (m[2] ?? "").trimStart()
    } else if (s.startsWith("!<")) {
      if (tag !== undefined) return null
      const end = s.indexOf(">")
      if (end < 3) return null
      tag = s.slice(0, end + 1)
      const after = s.slice(end + 1)
      if (after && after[0] !== " " && after[0] !== "\t") return null
      s = after.trimStart()
    } else {
      if (tag !== undefined) return null
      const m = s.match(/^(!{1,2}[^\s,[\]{}]*)(?:[ \t]+(.*)|$)/)
      if (!m) return null
      tag = m[1]
      s = (m[2] ?? "").trimStart()
    }
  }
  return { anchor, tag, rest: s }
}

function parseBlockScalar(lines: string[], headerLine: number, rest: string, parentIndent: number): { value: string; nextLine: number } | null {
  const m = rest.match(/^([|>])([+-]?[1-9]?|[1-9]?[+-]?)(?:[ \t]+(?:#.*)?|[ \t]*)$/)
  if (!m) return null
  const style = m[1]!
  const mod = m[2] ?? ""
  const chomp = mod.includes("-") ? "-" : mod.includes("+") ? "+" : ""
  const digit = mod.match(/[1-9]/)?.[0]
  let contentIndent = digit ? parentIndent + Number(digit) : -1

  const collected: string[] = []
  let maxLeadingBlank = 0
  let i = headerLine + 1
  while (i < lines.length) {
    const line = lines[i]!
    if (/^ *$/.test(line)) {
      if (contentIndent < 0 && line.length > maxLeadingBlank) maxLeadingBlank = line.length
      collected.push(line)
      i++
      continue
    }
    const sp = leadingSpaces(line)
    if (contentIndent < 0) {
      if (sp <= parentIndent) break
      if (maxLeadingBlank > sp) return null
      contentIndent = sp
    } else if (sp < contentIndent) {
      break
    }
    collected.push(line)
    i++
  }

  // Strip trailing lines that belong to comments at <= parentIndent only when they weren't blank.
  let trailingEmpty = 0
  while (collected.length > 0 && /^ *$/.test(collected[collected.length - 1]!) && (contentIndent < 0 || collected[collected.length - 1]!.length <= contentIndent)) {
    collected.pop()
    trailingEmpty++
  }

  if (collected.length === 0) {
    const value = chomp === "+" ? "\n".repeat(trailingEmpty) : ""
    return { value, nextLine: i }
  }

  const stripped = collected.map(line => (line.length <= contentIndent && /^ *$/.test(line) ? "" : line.slice(contentIndent)))
  let out: string
  if (style === "|") {
    out = stripped.join("\n")
  } else {
    const isMore = (s: string) => s.length > 0 && (s[0] === " " || s[0] === "\t")
    out = ""
    let idx = 0
    let prevMore = false
    while (idx < stripped.length) {
      const line = stripped[idx]!
      if (line === "") {
        let emptyRun = 0
        while (idx < stripped.length && stripped[idx] === "") {
          emptyRun++
          idx++
        }
        const nextMore = idx < stripped.length && isMore(stripped[idx]!)
        out += "\n".repeat(prevMore || nextMore ? emptyRun + 1 : emptyRun)
        continue
      }
      const more = isMore(line)
      if (idx > 0 && stripped[idx - 1] !== "") {
        out += prevMore || more ? "\n" : " "
      }
      out += line
      prevMore = more
      idx++
    }
  }

  if (chomp === "") out += "\n"
  else if (chomp === "+") out += "\n" + "\n".repeat(trailingEmpty)
  return { value: out, nextLine: i }
}

function parsePlainScalar(lines: string[], startLine: number, firstText: string, parentIndent: number): { value: string; nextLine: number } | null {
  const first = stripInlineComment(firstText)
  if (/:(?:[ \t]|$)/.test(first)) return null
  let out = first
  let i = startLine + 1
  while (i < lines.length) {
    let empty = 0
    let j = i
    while (j < lines.length && isBlank(lines[j]!)) {
      empty++
      j++
    }
    if (j >= lines.length) break
    const line = lines[j]!
    if (hasTabIndent(line)) return null
    const sp = leadingSpaces(line)
    if (sp <= parentIndent) break
    const trimmed = line.slice(sp)
    if (trimmed.startsWith("#")) break
    const clean = stripInlineComment(trimmed)
    if (/:(?:[ \t]|$)/.test(clean)) return null
    out += (empty > 0 ? "\n".repeat(empty) : " ") + clean
    i = j + 1
  }
  return { value: out, nextLine: i }
}

function scanFlow(lines: string[], startLine: number, startCol: number): { endLine: number; endCol: number } | null {
  const stack: string[] = []
  let expectingEntry = true
  let line = startLine
  let col = startCol
  while (line < lines.length) {
    const text = lines[line]!
    if (col >= text.length) {
      line++
      col = 0
      continue
    }
    const ch = text[col]!
    if (ch === "\"" || ch === "'") {
      const q = parseQuoted(lines, line, col)
      if (!q) return null
      expectingEntry = false
      line = q.line
      col = q.col
      continue
    }
    if (ch === "#" && (col === 0 || text[col - 1] === " " || text[col - 1] === "\t")) {
      line++
      col = 0
      continue
    }
    if (ch === "," && expectingEntry) return null
    if (!/\s/.test(ch)) expectingEntry = ch === "," || ch === "[" || ch === "{"
    if (ch === "[" || ch === "{") {
      stack.push(ch === "[" ? "]" : "}")
    } else if (ch === "]" || ch === "}") {
      if (stack.pop() !== ch) return null
      if (stack.length === 0) return { endLine: line, endCol: col + 1 }
    }
    col++
  }
  return null
}

const FLOW_ANCHOR_Y = /&([^\s,[\]{}]+)/y
const FLOW_TAG_Y = /(!{1,2}[^\s,[\]{}]*)/y
const FLOW_ALIAS_Y = /\*([^\s,[\]{}]+)/y
const HEX_ONLY = /^[0-9a-fA-F]+$/

function parseQuotedInSrc(src: string, start: number): { value: string; next: number } | null {
  const quote = src[start]!
  let pos = start + 1
  const parts: string[] = []
  let out = ""
  while (pos < src.length) {
    const ch = src[pos]!
    if (ch === "\n") {
      parts.push(trimQuotedSegment(out))
      let empty = 0
      pos++
      let found = false
      while (pos < src.length) {
        let scan = pos
        while (scan < src.length && (src[scan] === " " || src[scan] === "\t")) scan++
        if (scan >= src.length) return null
        if (src[scan] === "\n") {
          empty++
          pos = scan + 1
          continue
        }
        out = empty > 0 ? "\n".repeat(empty) : " "
        pos = scan
        found = true
        break
      }
      if (!found) return null
      continue
    }
    if (ch === quote) {
      if (quote === "'" && src[pos + 1] === "'") {
        out += "'"
        pos += 2
        continue
      }
      return { value: parts.join("") + out, next: pos + 1 }
    }
    if (quote === "\"" && ch === "\\") {
      pos++
      if (pos >= src.length) return null
      if (src[pos] === "\n") {
        pos++
        if (pos >= src.length) return null
        while (pos < src.length && (src[pos] === " " || src[pos] === "\t")) pos++
        continue
      }
      const esc = src[pos]!
      if (esc in SIMPLE_ESCAPES) {
        out += SIMPLE_ESCAPES[esc]
        pos++
      } else if (esc === "x" || esc === "u" || esc === "U") {
        const len = esc === "x" ? 2 : esc === "u" ? 4 : 8
        const hex = src.slice(pos + 1, pos + 1 + len)
        if (hex.length !== len || !HEX_ONLY.test(hex)) return null
        const cp = Number.parseInt(hex, 16)
        if (cp > 0x10ffff) return null
        out += String.fromCodePoint(cp)
        pos += 1 + len
      } else {
        return null
      }
      continue
    }
    const runStart = pos
    pos++
    while (pos < src.length) {
      const c = src[pos]!
      if (c === quote || c === "\n" || (quote === "\"" && c === "\\")) break
      pos++
    }
    out += src.slice(runStart, pos)
  }
  return null
}

function scanFlowInSrc(src: string, start: number): number | null {
  const stack: string[] = []
  let expectingEntry = true
  let pos = start
  while (pos < src.length) {
    const ch = src[pos]!
    if (ch === "\"" || ch === "'") {
      const q = parseQuotedInSrc(src, pos)
      if (!q) return null
      expectingEntry = false
      pos = q.next
      continue
    }
    if (ch === "#" && (pos === start || src[pos - 1] === " " || src[pos - 1] === "\t" || src[pos - 1] === "\n")) {
      const nl = src.indexOf("\n", pos)
      if (nl < 0) return null
      pos = nl + 1
      continue
    }
    if (ch === "," && expectingEntry) return null
    if (ch !== " " && ch !== "\t" && ch !== "\n" && !/\s/.test(ch)) {
      expectingEntry = ch === "," || ch === "[" || ch === "{"
    }
    if (ch === "[" || ch === "{") {
      stack.push(ch === "[" ? "]" : "}")
    } else if (ch === "]" || ch === "}") {
      if (stack.pop() !== ch) return null
      if (stack.length === 0) return pos + 1
    }
    pos++
  }
  return null
}

function parseTopFlowMap(lines: string[], startLine: number, startCol: number): ParsedFields | null {
  const end = scanFlow(lines, startLine, startCol)
  if (!end) return null
  if (!checkTrailingComment(lines[end.endLine]!.slice(end.endCol))) return null
  for (let k = end.endLine + 1; k < lines.length; k++) {
    const l = lines[k]!
    if (l === "..." || /^\.\.\.[ \t]*(?:#.*)?$/.test(l)) {
      for (let m = k + 1; m < lines.length; m++) if (!isBlankOrComment(lines[m]!)) return null
      break
    }
    if (!isBlankOrComment(l)) return null
  }
  const flat = lines.slice(startLine, end.endLine + 1)
  flat[flat.length - 1] = flat[flat.length - 1]!.slice(0, end.endCol)
  flat[0] = flat[0]!.slice(startCol)
  const src = flat.join("\n")
  let i = 1
  const skipWs = () => {
    while (i < src.length) {
      if (src[i] === " " || src[i] === "\t" || src[i] === "\n") { i++; continue }
      if (src[i] === "#" && (i === 0 || src[i - 1] === " " || src[i - 1] === "\t" || src[i - 1] === "\n")) {
        while (i < src.length && src[i] !== "\n") i++
        continue
      }
      break
    }
  }
  const anchors = new Map<string, unknown>()
  const seen = new Set<string>()
  const editable = { name: true, description: true }
  let name = ""
  let description = ""

  const readFlowAtom = (): { value: unknown; anchor?: string; tag?: string } | null => {
    skipWs()
    let anchor: string | undefined
    let tag: string | undefined
    while (src[i] === "&" || src[i] === "!") {
      if (src[i] === "&") {
        FLOW_ANCHOR_Y.lastIndex = i
        const m = FLOW_ANCHOR_Y.exec(src)
        if (!m || anchor) return null
        anchor = m[1]
        i = FLOW_ANCHOR_Y.lastIndex
      } else if (src.startsWith("!<", i)) {
        const close = src.indexOf(">", i)
        if (close < i + 3 || tag) return null
        tag = src.slice(i, close + 1)
        i = close + 1
      } else {
        FLOW_TAG_Y.lastIndex = i
        const m = FLOW_TAG_Y.exec(src)
        if (!m || tag) return null
        tag = m[1]
        i = FLOW_TAG_Y.lastIndex
      }
      skipWs()
    }
    const ch = src[i]
    if (ch === "*") {
      FLOW_ALIAS_Y.lastIndex = i
      const m = FLOW_ALIAS_Y.exec(src)
      if (!m) return null
      i = FLOW_ALIAS_Y.lastIndex
      return { value: anchors.get(m[1]!), anchor, tag }
    }
    if (ch === "\"" || ch === "'") {
      const q = parseQuotedInSrc(src, i)
      if (!q) return null
      i = q.next
      const value = applyTag(q.value, tag)
      if (anchor) anchors.set(anchor, value)
      return { value, anchor, tag }
    }
    if (ch === "[" || ch === "{") {
      const next = scanFlowInSrc(src, i)
      if (next === null) return null
      i = next
      if (anchor) anchors.set(anchor, null)
      return { value: null, anchor, tag }
    }
    const start = i
    while (i < src.length) {
      const c = src[i]!
      if (c === ":" || c === "," || c === "[" || c === "]" || c === "{" || c === "}" || c === "\n") break
      if (c === "#" && (i === start || src[i - 1] === " " || src[i - 1] === "\t")) break
      i++
    }
    const raw = src.slice(start, i).trim()
    const value = resolvePlain(raw, tag)
    if (anchor) anchors.set(anchor, value)
    return { value, anchor, tag }
  }

  skipWs()
  while (i < src.length && src[i] !== "}") {
    const keyStart = i
    let key: string
    if (src[i] === "\"" || src[i] === "'") {
      const k = readFlowAtom()
      if (!k || typeof k.value !== "string") return null
      key = k.value
    } else {
      while (i < src.length && src[i] !== ":" && src[i] !== "," && src[i] !== "}" && src[i] !== "\n") i++
      key = src.slice(keyStart, i).trim()
    }
    skipWs()
    if (src[i] !== ":") return null
    i++
    if (seen.has(key)) return null
    seen.add(key)
    const val = readFlowAtom()
    if (!val) return null
    if (key === "name" || key === "description") {
      editable[key] = !val.anchor && isStringTag(val.tag)
      if (typeof val.value === "string") {
        if (key === "name") name = val.value
        else description = val.value
      }
    }
    skipWs()
    if (src[i] === ",") { i++; skipWs() }
    else if (src[i] !== "}") return null
  }
  return { name, description, editable }
}

function splitMapKey(line: string, indent: number): { key: string; rest: string } | null {
  const s = line.slice(indent)
  if (!s || s.startsWith("- ") || s === "-" || s.startsWith("? ") || s === "?") return null
  if (s[0] === "\"" || s[0] === "'") {
    const q = parseQuoted([s], 0, 0)
    if (!q) return null
    let j = q.col
    while (j < s.length && (s[j] === " " || s[j] === "\t")) j++
    if (s[j] !== ":") return null
    const after = s.slice(j + 1)
    if (after && after[0] !== " " && after[0] !== "\t") return null
    return { key: q.value, rest: after.trimStart() }
  }
  for (let j = 0; j < s.length; j++) {
    const ch = s[j]!
    if (ch === "#" && (j === 0 || s[j - 1] === " " || s[j - 1] === "\t")) return null
    if (ch === ":" && (j + 1 === s.length || s[j + 1] === " " || s[j + 1] === "\t")) {
      const key = s.slice(0, j).trimEnd()
      if (!key) return null
      return { key, rest: s.slice(j + 1).trimStart() }
    }
  }
  return null
}

function parseBlockSeq(lines: string[], startLine: number, seqIndent: number, anchors: Map<string, unknown>): number | null {
  let i = startLine
  while (i < lines.length) {
    const line = lines[i]!
    if (isBlankOrComment(line)) { i++; continue }
    if (hasTabIndent(line)) return null
    const sp = leadingSpaces(line)
    if (sp < seqIndent) break
    if (sp > seqIndent) return null
    const s = line.slice(sp)
    if (s !== "-" && !s.startsWith("- ") && !s.startsWith("-\t")) break
    const afterDash = s.slice(1).trimStart()
    const itemCol = line.length - afterDash.length
    if (afterDash && splitMapKey(line, itemCol)) {
      const entry = splitMapKey(line, itemCol)!
      const first = parseValue(lines, i, entry.rest, itemCol, anchors, true)
      if (!first) return null
      const rest = parseBlockMap(lines, first.nextLine, itemCol, anchors, false)
      if (!rest) return null
      i = rest.nextLine
      continue
    }
    const parsed = parseValue(lines, i, afterDash, seqIndent, anchors, false)
    if (!parsed) return null
    i = parsed.nextLine
  }
  return i
}

function parseValue(
  lines: string[],
  lineIdx: number,
  rawRest: string,
  parentIndent: number,
  anchors: Map<string, unknown>,
  allowNestedAtSameIndent: boolean,
): { value: unknown; anchor?: string; tag?: string; nextLine: number; alias?: string } | null {
  const props = parseNodeProps(rawRest)
  if (!props) return null
  const { anchor, tag } = props
  const rest = props.rest

  if (rest.startsWith("#") || rest === "") {
    let j = lineIdx + 1
    while (j < lines.length && isBlankOrComment(lines[j]!)) j++
    if (j >= lines.length) {
      const value = applyTag(null, tag)
      if (anchor) anchors.set(anchor, value)
      return { value, anchor, tag, nextLine: j }
    }
    const next = lines[j]!
    if (hasTabIndent(next)) return null
    const sp = leadingSpaces(next)
    const trimmed = next.slice(sp)
    if (allowNestedAtSameIndent && sp === parentIndent && (trimmed === "-" || trimmed.startsWith("- ") || trimmed.startsWith("-\t"))) {
      const end = parseBlockSeq(lines, j, sp, anchors)
      if (end === null) return null
      if (anchor) anchors.set(anchor, null)
      return { value: null, anchor, tag, nextLine: end }
    }
    if (sp <= parentIndent) {
      const value = applyTag(null, tag)
      if (anchor) anchors.set(anchor, value)
      return { value, anchor, tag, nextLine: lineIdx + 1 }
    }
    if (trimmed === "-" || trimmed.startsWith("- ") || trimmed.startsWith("-\t")) {
      const end = parseBlockSeq(lines, j, sp, anchors)
      if (end === null) return null
      if (anchor) anchors.set(anchor, null)
      return { value: null, anchor, tag, nextLine: end }
    }
    if (trimmed[0] === "[" || trimmed[0] === "{") {
      const end = scanFlow(lines, j, sp)
      if (!end || !checkTrailingComment(lines[end.endLine]!.slice(end.endCol))) return null
      if (anchor) anchors.set(anchor, null)
      return { value: null, anchor, tag, nextLine: end.endLine + 1 }
    }
    if (splitMapKey(next, sp)) {
      const nested = parseBlockMap(lines, j, sp, anchors, false)
      if (!nested) return null
      if (anchor) anchors.set(anchor, null)
      return { value: null, anchor, tag, nextLine: nested.nextLine }
    }
    if (trimmed[0] === "\"" || trimmed[0] === "'") {
      const q = parseQuoted(lines, j, sp)
      if (!q || !checkTrailingComment(lines[q.line]!.slice(q.col))) return null
      const value = applyTag(q.value, tag)
      if (anchor) anchors.set(anchor, value)
      return { value, anchor, tag, nextLine: q.line + 1 }
    }
    if (trimmed[0] === "|" || trimmed[0] === ">") {
      const b = parseBlockScalar(lines, j, trimmed, parentIndent)
      if (!b) return null
      const value = applyTag(b.value, tag)
      if (anchor) anchors.set(anchor, value)
      return { value, anchor, tag, nextLine: b.nextLine }
    }
    const p = parsePlainScalar(lines, j, trimmed, parentIndent)
    if (!p) return null
    const value = resolvePlain(p.value, tag)
    if (anchor) anchors.set(anchor, value)
    return { value, anchor, tag, nextLine: p.nextLine }
  }

  if (rest[0] === "*") {
    if (anchor || tag) return null
    const m = rest.match(/^\*([^\s,[\]{}]+)(.*)$/)
    if (!m || !checkTrailingComment(m[2]!)) return null
    return { value: anchors.get(m[1]!), alias: m[1], nextLine: lineIdx + 1 }
  }
  if (rest[0] === "\"" || rest[0] === "'") {
    const col = lines[lineIdx]!.length - rest.length
    const q = parseQuoted(lines, lineIdx, col)
    if (!q || !checkTrailingComment(lines[q.line]!.slice(q.col))) return null
    const value = applyTag(q.value, tag)
    if (anchor) anchors.set(anchor, value)
    return { value, anchor, tag, nextLine: q.line + 1 }
  }
  if (rest[0] === "|" || rest[0] === ">") {
    const b = parseBlockScalar(lines, lineIdx, rest, parentIndent)
    if (!b) return null
    const value = applyTag(b.value, tag)
    if (anchor) anchors.set(anchor, value)
    return { value, anchor, tag, nextLine: b.nextLine }
  }
  if (rest[0] === "[" || rest[0] === "{") {
    const col = lines[lineIdx]!.length - rest.length
    const end = scanFlow(lines, lineIdx, col)
    if (!end || !checkTrailingComment(lines[end.endLine]!.slice(end.endCol))) return null
    if (anchor) anchors.set(anchor, null)
    return { value: null, anchor, tag, nextLine: end.endLine + 1 }
  }
  const p = parsePlainScalar(lines, lineIdx, rest, parentIndent)
  if (!p) return null
  const value = resolvePlain(p.value, tag)
  if (anchor) anchors.set(anchor, value)
  return { value, anchor, tag, nextLine: p.nextLine }
}

function parseBlockMap(
  lines: string[],
  startLine: number,
  baseIndent: number,
  anchors: Map<string, unknown>,
  topLevel: boolean,
): { fields?: ParsedFields; nextLine: number } | null {
  const seen = new Set<string>()
  const editable = { name: true, description: true }
  let name = ""
  let description = ""
  let i = startLine
  while (i < lines.length) {
    const line = lines[i]!
    if (isBlankOrComment(line)) { i++; continue }
    if (topLevel && (line === "..." || /^\.\.\.[ \t]*(?:#.*)?$/.test(line))) {
      for (let k = i + 1; k < lines.length; k++) if (!isBlankOrComment(lines[k]!)) return null
      i = lines.length
      break
    }
    if (hasTabIndent(line)) return null
    const sp = leadingSpaces(line)
    if (sp < baseIndent) {
      if (topLevel) return null
      break
    }
    if (sp > baseIndent) return null
    const entry = splitMapKey(line, sp)
    if (!entry) return null
    if (seen.has(entry.key)) return null
    seen.add(entry.key)
    const parsed = parseValue(lines, i, entry.rest, baseIndent, anchors, true)
    if (!parsed) return null
    if (topLevel && (entry.key === "name" || entry.key === "description")) {
      editable[entry.key] = !parsed.anchor && isStringTag(parsed.tag)
      if (typeof parsed.value === "string") {
        if (entry.key === "name") name = parsed.value
        else description = parsed.value
      }
    }
    i = parsed.nextLine
  }
  return { fields: topLevel ? { name, description, editable } : undefined, nextLine: i }
}

function parseFrontmatter(header: string): ParsedFields {
  const cached = fieldCache.get(header)
  if (cached) {
    fieldCache.delete(header)
    fieldCache.set(cached.header, cached)
    return cached.fields
  }
  if (header.length <= MAX_CACHED_HEADER) header = detachString(header)

  const normalized = header.replace(/\r\n?/g, "\n")
  const lines = normalized.length === 0
    ? []
    : (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split("\n")

  let first = 0
  while (first < lines.length && isBlankOrComment(lines[first]!)) first++

  let result: ParsedFields
  if (first >= lines.length || lines[first] === "..." || /^\.\.\.[ \t]*(?:#.*)?$/.test(lines[first]!)) {
    const trailingBad = first < lines.length && lines.slice(first + 1).some(l => !isBlankOrComment(l))
    result = trailingBad
      ? { name: "", description: "", editable: { name: false, description: false } }
      : { name: "", description: "", editable: { name: true, description: true } }
  } else if (hasTabIndent(lines[first]!)) {
    result = { name: "", description: "", editable: { name: false, description: false } }
  } else {
    const sp = leadingSpaces(lines[first]!)
    if (lines[first]![sp] === "{") {
      result = parseTopFlowMap(lines, first, sp) ?? { name: "", description: "", editable: { name: false, description: false } }
    } else {
      const parsed = parseBlockMap(lines, first, sp, new Map(), true)
      result = parsed?.fields ?? { name: "", description: "", editable: { name: false, description: false } }
    }
  }

  if (header.length <= MAX_CACHED_HEADER) {
    if (fieldCache.size >= MAX_FIELD_CACHE) fieldCache.delete(fieldCache.keys().next().value!)
    fieldCache.set(header, { header, fields: result })
  }
  return result
}

export function skillFields(body: string): ParsedFields {
  if (!body.startsWith("---") && !body.startsWith("\uFEFF---")) {
    return { name: "", description: "", editable: { name: true, description: true } }
  }
  const front = body.match(FRONT)
  if (!front) {
    const blocked = OPEN_FRONT.test(body)
    return { name: "", description: "", editable: { name: !blocked, description: !blocked } }
  }
  const { name, description, editable } = parseFrontmatter(front[1] ?? "")
  return { name, description, editable: { name: editable.name, description: editable.description } }
}

export function skillDescription(body: string): string {
  if (!body.startsWith("---") && !body.startsWith("\uFEFF---")) return ""
  const front = body.match(FRONT)
  if (!front) return ""
  return parseFrontmatter(front[1] ?? "").description
}
