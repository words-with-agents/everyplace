import { readFileSync } from "node:fs"

const TARGET_STYLESHEET_ID = /\/@vite-hub\/(kit|ui)\/dist\/styles\/(default|core)\.css$/
const VITEHUB_UI_ENTRY_ID = /(?:^|\/)\.nuxt\/vitehub\/ui\.css$/
const CSS_IMPORT_RE = /@import\s+(?:"([^"]+)"|'([^']+)')(?:\s+layer\(([^)]+)\))?\s*;/g

export const UNUSED_UI_SLOT_FAMILIES = [
  "workbench",
  "code-block",
  "pull-request-view",
  "device-frame",
  "ticket-view",
  "document-header",
  "document-editor",
  "editor-preview",
  "filter-search",
  "date-picker",
  "date-input",
  "date-range",
  "time-input",
  "color-picker",
  "color-area",
  "color-channel",
  "color-swatch",
  "color-wheel",
  "carousel",
  "calendar",
  "waterfall",
  "browser-frame",
  "file-input",
  "file-diff",
  "file-tree",
  "file-view",
  "multi-file-diff",
  "patch-diff",
  "unresolved-file",
  "image-cropper",
  "review-diff",
  "activity-timeline",
  "tags-input",
  "number-input",
  "timeline",
  "token-input",
  "segmented-control",
  "otp-input",
  "rating",
  "slider",
  "accordion",
  "pagination",
  "navigation-menu",
  "vh-skeleton",
  "vh-empty",
  "vh-alert",
  "vh-avatar-group",
  "vh-badge",
  "vh-card",
  "vh-chip",
  "tree",
  "resizable",
  "scroll-area",
  "switch",
  "avatar",
  "password-input",
  "combobox",
  "autocomplete",
  "popover",
  "hover-card",
  "menubar",
  "listbox",
  "radio",
  "alert-dialog",
  "collapsible",
  "meter",
  "separator",
  "dropdown-menu",
  "copy-button",
  "status",
  "code-view",
  "marker",
  "hold-to-delete",
  "comment",
  "sync-status",
  "connection-status",
  "drop-field",
  "sidebar",
  "prompt-input",
  "swap-icon-item",
  "select-content",
  "select-item",
  "select-group",
  "select-value",
  "select-viewport",
  "select-scroll",
  "select-separator",
  "select-label",
  "select-clear",
  "select-indicator",
  "select-icon",
  "select-select-all",
  "trigger-menu-input",
  "input-group",
  "input-clear",
  "relative-time",
  "markdown-image",
] as const

export const UNUSED_VH_CLASS_PREFIXES = [
  "vh-image-",
  "vh-rail-layout",
] as const

export const UNUSED_DATA_ATTRS = [
  "data-markdown-image",
] as const

const SLOT_ATTR_RE = /\[data-slot=(?:"([a-z0-9-]+)"|'([a-z0-9-]+)'|([a-z0-9-]+))\]/gi
const DATA_ATTR_RE = /\[(data-[a-z0-9-]+)(?:[=~|^$*][^\]]*)?\]/gi
const VH_CLASS_RE = /\.(vh-[a-z0-9_-]+)/gi
const UI_CUSTOM_ELEMENT_RE = /(?:^|[\s>+~,(])ui-[a-z0-9-]+(?![a-z0-9_-])/i
const WRAPPER_AT_RULE_RE = /^@(layer|media|supports|container)\b/i

function isBlockedSlot(slot: string): boolean {
  const lower = slot.toLowerCase()
  for (const family of UNUSED_UI_SLOT_FAMILIES) {
    if (lower === family || lower.startsWith(`${family}-`)) return true
  }
  return false
}

function isBlockedVhClass(className: string): boolean {
  const lower = className.toLowerCase()
  for (const prefix of UNUSED_VH_CLASS_PREFIXES) {
    if (lower === prefix || lower.startsWith(prefix)) return true
  }
  return false
}

function isBlockedDataAttr(attrName: string): boolean {
  const lower = attrName.toLowerCase()
  for (const attr of UNUSED_DATA_ATTRS) {
    if (lower === attr || lower.startsWith(`${attr}-`)) return true
  }
  return false
}

function extractTokens(fragment: string): { slots: string[]; vhClasses: string[]; dataAttrs: string[] } {
  const slots: string[] = []
  const vhClasses: string[] = []
  const dataAttrs: string[] = []
  for (const match of fragment.matchAll(SLOT_ATTR_RE)) {
    const value = match[1] ?? match[2] ?? match[3]
    if (value) slots.push(value)
  }
  for (const match of fragment.matchAll(VH_CLASS_RE)) {
    const value = match[1]
    if (value) vhClasses.push(value)
  }
  for (const match of fragment.matchAll(DATA_ATTR_RE)) {
    const value = match[1]
    if (value) dataAttrs.push(value)
  }
  return { slots, vhClasses, dataAttrs }
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = []
  let start = 0
  let parenDepth = 0
  let bracketDepth = 0
  let quote: string | null = null

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      if (ch === "\\") {
        i++
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === "(") {
      parenDepth++
    } else if (ch === ")") {
      if (parenDepth > 0) parenDepth--
    } else if (ch === "[") {
      bracketDepth++
    } else if (ch === "]") {
      if (bracketDepth > 0) bracketDepth--
    } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const part = input.slice(start, i).trim()
      if (part) parts.push(part)
      start = i + 1
    }
  }
  const tail = input.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

function findMatchingParen(input: string, openIndex: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = openIndex; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      if (ch === "\\") {
        i++
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === "(") {
      depth++
    } else if (ch === ")") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function pruneSelector(selector: string): string | null {
  const trimmed = selector.trim()
  if (!trimmed) return null

  let outer = ""
  let tagScan = ""
  let rebuilt = ""
  let quote: string | null = null
  let bracketDepth = 0

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (quote) {
      outer += ch
      rebuilt += ch
      if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[++i]!
        outer += next
        rebuilt += next
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      outer += ch
      rebuilt += ch
      continue
    }
    if (ch === "[") {
      bracketDepth++
      outer += ch
      rebuilt += ch
      if (bracketDepth === 1) tagScan += "["
      continue
    }
    if (ch === "]") {
      outer += ch
      rebuilt += ch
      if (bracketDepth === 1) tagScan += "]"
      if (bracketDepth > 0) bracketDepth--
      continue
    }
    if (ch === "(" && bracketDepth === 0) {
      const closeIndex = findMatchingParen(trimmed, i)
      if (closeIndex < 0) return trimmed
      const fnMatch = /:([a-z-]+)$/i.exec(outer)
      const fnName = fnMatch?.[1]?.toLowerCase()
      if (fnName === "is" || fnName === "where" || fnName === "has") {
        const inner = trimmed.slice(i + 1, closeIndex)
        const branches = splitTopLevelCommas(inner)
        if (branches.length > 0) {
          const kept: string[] = []
          let changed = false
          for (const branch of branches) {
            const pruned = pruneSelector(branch)
            if (pruned === null) {
              changed = true
            } else {
              if (pruned !== branch) changed = true
              kept.push(pruned)
            }
          }
          if (kept.length === 0) return null
          rebuilt += changed ? `(${kept.join(",")})` : trimmed.slice(i, closeIndex + 1)
        } else {
          rebuilt += trimmed.slice(i, closeIndex + 1)
        }
      } else {
        // Never mutate :not(...) or other pseudo-function internals.
        rebuilt += trimmed.slice(i, closeIndex + 1)
      }
      outer += "()"
      tagScan += "()"
      i = closeIndex
      continue
    }
    outer += ch
    rebuilt += ch
    if (bracketDepth === 0) tagScan += ch
  }

  if (UI_CUSTOM_ELEMENT_RE.test(tagScan)) return null

  const outerTokens = extractTokens(outer)
  if (
    outerTokens.slots.some(isBlockedSlot)
    || outerTokens.vhClasses.some(isBlockedVhClass)
    || outerTokens.dataAttrs.some(isBlockedDataAttr)
  ) {
    return null
  }
  return rebuilt
}

function hasCssContent(css: string): boolean {
  let i = 0
  while (i < css.length) {
    const ch = css[i]!
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i++
      continue
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2)
      if (end < 0) return false
      i = end + 2
      continue
    }
    return true
  }
  return false
}

export function pruneViteHubUICss(code: string): string {
  let out = ""
  let i = 0
  const len = code.length

  while (i < len) {
    const wsStart = i
    while (i < len && (code[i] === " " || code[i] === "\t" || code[i] === "\n" || code[i] === "\r" || code[i] === "\f")) {
      i++
    }
    if (i >= len) {
      out += code.slice(wsStart)
      break
    }
    if (code[i] === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2)
      const next = end < 0 ? len : end + 2
      out += code.slice(wsStart, next)
      i = next
      continue
    }

    const ruleStart = i
    let quote: string | null = null
    let depth = 0
    let braceStart = -1
    let handled = false

    while (i < len) {
      const ch = code[i]!
      if (quote) {
        if (ch === "\\") {
          i += 2
          continue
        }
        if (ch === quote) quote = null
        i++
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        i++
        continue
      }
      if (ch === "/" && code[i + 1] === "*") {
        const end = code.indexOf("*/", i + 2)
        i = end < 0 ? len : end + 2
        continue
      }
      if (ch === ";" && depth === 0) {
        i++
        out += code.slice(wsStart, i)
        handled = true
        break
      }
      if (ch === "{") {
        if (depth === 0) braceStart = i
        depth++
      } else if (ch === "}") {
        depth--
        if (depth === 0) {
          const prelude = code.slice(ruleStart, braceStart).trim()
          const body = code.slice(braceStart + 1, i)
          i++
          handled = true
          if (prelude.startsWith("@")) {
            const wrapperMatch = WRAPPER_AT_RULE_RE.exec(prelude)
            if (wrapperMatch) {
              const prunedBody = pruneViteHubUICss(body)
              if (wrapperMatch[1]!.toLowerCase() === "layer" || hasCssContent(prunedBody)) {
                out += code.slice(wsStart, braceStart + 1) + prunedBody + "}"
              }
            } else {
              out += code.slice(wsStart, i)
            }
          } else {
            const selectors = splitTopLevelCommas(prelude)
            const kept: string[] = []
            let changed = false
            for (const selector of selectors) {
              const pruned = pruneSelector(selector)
              if (pruned === null) {
                changed = true
              } else {
                if (pruned !== selector) changed = true
                kept.push(pruned)
              }
            }
            if (kept.length > 0) {
              const prunedBody = body.includes("{") ? pruneViteHubUICss(body) : body
              const bodyChanged = prunedBody !== body
              if (!changed && !bodyChanged) {
                out += code.slice(wsStart, i)
              } else if (hasCssContent(prunedBody)) {
                out += code.slice(wsStart, ruleStart) + kept.join(",") + "{" + prunedBody + "}"
              }
            }
          }
          break
        }
      }
      i++
    }

    if (!handled) {
      out += code.slice(wsStart)
      break
    }
  }

  return out
}

export function rewriteViteHubUIEntryCss(
  code: string,
  readStylesheet: (filePath: string) => string = filePath => readFileSync(filePath, "utf8"),
): string {
  return code.replace(CSS_IMPORT_RE, (full, doublePath: string | undefined, singlePath: string | undefined, layer: string | undefined) => {
    const rawPath = doublePath ?? singlePath ?? ""
    const normalized = rawPath.replaceAll("\\", "/")
    if (!TARGET_STYLESHEET_ID.test(normalized)) return full
    const pruned = pruneViteHubUICss(readStylesheet(rawPath))
    const layerName = layer?.trim()
    return layerName ? `@layer ${layerName} {\n${pruned}\n}` : pruned
  })
}

export function viteHubUIPruneCssPlugin() {
  return {
    name: "everyplace-vitehub-ui-prune-css",
    enforce: "pre" as const,
    transform(this: { addWatchFile?: (id: string) => void }, code: string, id: string) {
      const normalized = id.split("?", 1)[0]?.replaceAll("\\", "/") ?? ""
      if (TARGET_STYLESHEET_ID.test(normalized)) {
        const pruned = pruneViteHubUICss(code)
        return pruned === code ? null : { code: pruned, map: { mappings: "" } }
      }
      if (VITEHUB_UI_ENTRY_ID.test(normalized)) {
        const rewritten = rewriteViteHubUIEntryCss(code, filePath => {
          this.addWatchFile?.(filePath)
          return readFileSync(filePath, "utf8")
        })
        return rewritten === code ? null : { code: rewritten, map: { mappings: "" } }
      }
      return null
    },
  }
}
