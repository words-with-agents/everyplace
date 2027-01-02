import { parseDocument } from "yaml"

/**
 * Random skill texts from a seed, with `hooks` and `allowed-tools` in the many forms YAML allows.
 * `tools` is the value given to `allowed-tools`.
 */
export const HOOKS = `{ PreToolUse: [{ matcher: "Read" }] }`

export function* skillCases(seed: number, count: number, tools = "5") {
  let state = seed >>> 0
  const random = () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!
  const chance = (p: number) => random() < p
  const hex = (char: string) => pick([`\\x${char.charCodeAt(0).toString(16)}`, `\\u00${char.charCodeAt(0).toString(16)}`, `\\U000000${char.charCodeAt(0).toString(16)}`])
  /** A key of more than one line, one or two levels deep. */
  const within = (key: string) => {
    const first = pick(["a: 1", "a: # c", "a: 1\r", "a:\t", "a: 1\n---", "a: 1\n...", "- a", "a: 'x", "'a'", "name: b"])
    return JSON.stringify(`${first}\n${chance(0.5) ? key : JSON.stringify(`b: 1\n${key}`)}`)
  }
  const spell = (key: string) => {
    const at = 1 + Math.floor(random() * (key.length - 1))
    return pick([
      () => key, () => key, () => key, () => `"${key}"`, () => `'${key}'`,
      () => `"${key.slice(0, at)}${hex(key[at]!)}${key.slice(at + 1)}"`,
      () => `"${key.slice(0, at)}\\\n${pick(["", " ", "  "])}${key.slice(at)}"`,
      () => `!!str ${key}`, () => `! ${key}`, () => `&k ${key}`, () => `? ${key}\n`, () => `? "${key}"\n`,
      () => `${key} `, () => `"${key}" # c\n`, () => ` ${key}`, () => `\t${key}`, () => `\uFEFF${key}`, () => `${key.slice(0, at)}\n${key.slice(at)}`, () => within(key),
    ])()
  }
  const other = () => pick([
    "description: hi", "description: Use hooks: fast", `description: "Use --- for hooks"`, "description: Use --- well", "description: it's # fine",
    "description: >-\n  Writes hooks\n  and allowed-tools: none", "description: |\n  a\n\n    b\n  c", "license: MIT", "metadata:\n  hooks: documented\n  tags: [a, b]",
    "metadata: {author: a, hooks: no}", "paths:\n- a\n- b", "paths:\n  - 'a'\n  - \"b\"", "# hooks: comment", "", "version: 1.10", "user-invocable: false",
    "argument-hint: [file]", `"a: 1\\nb": 2`, `"a # b": 1`, `"---": 1`, "when: &w x", "again: *w", "title: 'it''s'", "title: \"a\n  b\"", "name: helper",
  ])
  const local = () => {
    const [key, value] = pick([["hooks", HOOKS], ["hooks", "\n  PreToolUse:\n    - matcher: Read"], ["allowed-tools", tools], ["allowed-tools", tools]])
    const spelled = spell(key!)
    const pair = `${spelled}:${value!.startsWith("\n") ? value : pick([" ", "  ", "\t", "\n  "]) + value}`
    return pick([
      () => pair, () => pair, () => pair,
      () => `<<: { ${key}: ${value!.trim().startsWith("PreToolUse") ? HOOKS : value} }`,
      () => `base: &b { ${key}: ${value!.trim().startsWith("PreToolUse") ? HOOKS : value} }\n<<: *b`,
      () => `a: &a "${key}"\n*a : ${value!.trim().startsWith("PreToolUse") ? HOOKS : value}`,
      () => `description: |\n   text\n ${pair}`, () => `description: "x\n${pair}`, () => `description: 'x'\n ${pair}`, () => `metadata: {\n${pair}\n}`,
      () => `metadata: { a: b }, ${pair}`, () => `description: a${pick(["\r", "\u2028", "\u0085", "\v", "\f", "\0"])}${pair}`, () => `...\n${pair}`, () => `- a\n${pair}`,
      () => `a: [\n${pair}`, () => `${pair}\n${other()}\n${pair}`, () => `x: &a\n  y: *a\n${pair}`, () => `%TAG ! x\n${pair}`, () => `description: --- x\n${pair}`, () => `--- \n${pair}`,
    ])()
  }
  for (let i = 0; i < count; i++) {
    const lines = chance(0.9) ? ["name: helper"] : []
    for (let n = Math.floor(random() * 3); n > 0; n--) lines.push(other())
    const withLocal = chance(0.85)
    if (withLocal) lines.splice(Math.floor(random() * (lines.length + 1)), 0, local())
    let front = lines.join("\n")
    if (withLocal && chance(0.25)) {
      const key = pick(["hooks", "allowed-tools"])
      front = `{ name: helper, ${pick(["", "name: helper, ", "a: &a hooks, *a : 1, "])}description: hi, ${spell(key)}: ${key === "hooks" ? HOOKS : tools} }`
    }
    const open = chance(0.7) ? "---\n" : pick(["--- \n", "---\t\n", "\uFEFF---\n", "\n---\n", " ---\n", "---\n\n", "---\n---\n", "---\n# c\n---\n", "--- # c\n", "--- !!map\n", "----\n", "%YAML 1.1\n---\n"])
    const close = chance(0.7) ? "\n---\n" : pick(["\n--- \n", "\n---", "\n...\n", "", "---\n", "\n ---\n", "\n---x\n---\n", "\n----\n", "\n--- x\n---\n"])
    const text = `${open}${front}${close}\nText\n${chance(0.1) ? `---\n${local()}\n---\n` : ""}`
    yield { text: chance(0.1) ? text.replaceAll("\n", "\r\n") : text }
  }
}

/** One text for each form that YAML has for a field. */
export const SPELLINGS: Record<string, string> = Object.fromEntries(Object.entries({
  "a plain field": `name: helper\nhooks: ${HOOKS}`,
  "a quoted field": `name: helper\n"hooks": ${HOOKS}`,
  "a letter written as its code": `name: helper\n"\\x68ooks": ${HOOKS}`,
  "a line break inside the field": `{ name: helper, description: hi, "hoo\\\nks": ${HOOKS.replace("hooks", `"hoo\\\nks"`)} }`,
  "a line break inside the approved tools": `{ name: helper, description: hi, "allowed-\\\ntools": "Read" }`,
  "an alias for the field": `{ name: helper, a: &a "allowed-\\\ntools", *a : "Read" }`,
  "a comment before the colon": `{ name: helper, name: helper, description: hi, "hooks" # c\n: ${HOOKS.replace("hooks", `"hooks" # c\n`)} }`,
  "a comment before the colon of the approved tools": `{ name: helper, name: helper, "allowed-tools" # c\n: "Read" }`,
  "a question mark field": `name: helper\n? hooks\n: ${HOOKS}`,
  "a merged map": `name: helper\n<<: { hooks: ${HOOKS} }`,
  "a merged alias": `base: &b { hooks: ${HOOKS} }\n<<: *b\nname: helper`,
  "the field twice": `name: helper\nhooks: {}\nhooks: ${HOOKS}`,
  "a broken line after the field": `name: helper\nallowed-tools: "Read"\nnext: [`,
  "a circle": `name: helper\na: &a\n  b: *a\nhooks: ${HOOKS}`,
  "too many aliases": `name: helper\na: &a [x, x, x, x, x, x, x, x, x, x]\nb: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\nc: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\nd: [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]\nhooks: ${HOOKS}`,
}).map(([name, front]) => [name, `---\n${front}\n---\nText\n`]))

/** Whether some reader finds `hooks` or `allowed-tools`: YAML 1.1 or 1.2, or line by line, up to wherever a reader may stop. */
export function readsLocalFields(text: string) {
  const fronts = [
    /^---\s*\n([\s\S]*?)---\s*\n?/,
    /^\uFEFF?\s*---[ \t]*\r?\n([\s\S]*?)(?<=\n)---[ \t]*\r?(?:\n|$)/,
    /^\uFEFF?---\r?\n([\s\S]*?)(?<=\n)(?:---|\.\.\.)\s*(?:\n|$)/,
  ].flatMap(stop => stop.exec(text)?.[1] ?? [])
  if (!fronts.length && /^\s*---[^\S\n]*(?:[\n\r\v\f\x85\u2028\u2029]|$)/.test(text)) fronts.push(text.slice(text.indexOf("---") + 3))
  const isLocal = (key: string) => /^(?:hooks|allowed[-_]?tools)$/i.test(key.trim())
  return fronts.some(front => /^(?:hooks|allowed-tools):/m.test(front) || (["1.1", "1.2"] as const).some((version) => {
    try {
      const doc = parseDocument(front, { version, merge: version === "1.1", logLevel: "silent", uniqueKeys: false })
      const value: unknown = doc.errors.length ? undefined : doc.toJS({ maxAliasCount: 1e5 })
      return value !== null && typeof value === "object" && Object.keys(value).some(isLocal)
    } catch {
      return false
    }
  }))
}
