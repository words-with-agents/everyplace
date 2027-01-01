import { deepStrictEqual, equal, match, ok } from "node:assert"
import { test } from "node:test"
import { changedSinceDrawn, framedSheet, isDesign } from "../app/utils/design-sheet.ts"

const source = (path: string, text: string) => `<script type="text/plain" class="source" data-file="${path}">${text}</script>`

test("a skill with a DESIGN.md or a sheet beside its SKILL.md is a design", () => {
  equal(isDesign({ "DESIGN.md": "" }), true)
  equal(isDesign({ "design.md": "" }), true)
  equal(isDesign({ "design-sheet.html": "" }), true)
  equal(isDesign({ "assets/DESIGN.md": "", "theme.css": "" }), false)
  equal(isDesign(null), false)
})

test("a sheet is out of date when a file was added, changed or removed since", () => {
  const sheet = `<body>${source("SKILL.md", "\nUse it\n")}${source("DESIGN.md", "Blue <\\/script> <\\!-- <script>")}<script data-file='a &amp; b.css' class="source">:root { --a: "$&" }</script></body>`
  const files = new Map([["SKILL.md", "Use it"], ["DESIGN.md", "Blue </script> <!-- <script>"], ["a & b.css", ":root { --a: \"$&\" }"], ["design-sheet.html", sheet]])
  deepStrictEqual(changedSinceDrawn(sheet, files), [])
  files.set("DESIGN.md", "Red")
  files.set("assets/logo.svg", "<svg/>")
  files.delete("a & b.css")
  deepStrictEqual(changedSinceDrawn(sheet, files), ["DESIGN.md", "assets/logo.svg", "a removed file"])
  deepStrictEqual(changedSinceDrawn(source("DESIGN.md", "Blue"), new Map([["SKILL.md", "Use it"], ["DESIGN.md", "Blue"]])), [])
})

const scriptElement = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
const drawnFrom = (sheet: string) => new Map([...sheet.matchAll(scriptElement)].flatMap(([, attributes, text]) => {
  const path = attributes!.match(/\bdata-file=(["'])(.*?)\1/)?.[2]
  return path ? [[path, text!] as const] : []
}))

test("the files of a sheet are read from closed script elements only", () => {
  const files = new Map([["a.md", "A"], ["b.md", "B"]])
  const both = source("a.md", "A") + source("b.md", "B")
  for (const [what, sheet, changed] of [
    ["mixed case", '<ScRiPt data-file="a.md">A</sCrIpT><SCRIPT data-file="b.md">B</SCRIPT>', []],
    ["a script without a file", `<script>run()</script>${both}<script src="x.js"></script>`, []],
    ["attributes over several lines", `<script\n  type="text/plain"\n  data-file="a.md"\n>A</script>${source("b.md", "B")}`, []],
    ["a longer tag name", `<scriptfoo data-file="a.md">A</script>${source("b.md", "B")}`, ["a.md"]],
    ["a longer tag name before the files", `<scriptfoo>${both}`, []],
    ["a hyphen after the name", '<script-x data-file="a.md">A</script>' + source("b.md", "B"), []],
    ["a comment around a file", `<!-- ${source("a.md", "A")} -->${source("b.md", "B")}`, []],
    ["an unclosed script after the files", `${both}<script data-file="a.md">other`, []],
    ["an unclosed tag after the files", `${both}<script data-file="a.md"`, []],
    ["an unclosed script before a file", `<script data-file="a.md">A${source("b.md", "B")}`, ["a.md", "b.md"]],
    ["a space in the closing tag", '<script data-file="a.md">A</script >' + source("b.md", "B"), ["a.md", "b.md"]],
    ["no script", "<p>Hello</p>", ["a.md", "b.md"]],
  ] as const) deepStrictEqual(changedSinceDrawn(sheet, files), changed, what)
})

test("every mix of script tags gives the files that a regular expression finds", () => {
  const parts = ["<script", "<ScRiPt", "<scriptfoo", "<script>", ">", "</script>", "</SCRIPT>", "</script", ' data-file="a"', " data-file='b'", ' data-file="c">', '<script data-file="c">', "<!--", "-->", "<", " ", "\n", "x", "\u017f"]
  let seed = 1
  const next = (below: number) => (seed = seed * 48271 % 2147483647) % below
  let found = 0
  for (let round = 0; round < 20_000; round++) {
    const sheet = Array.from({ length: 1 + next(14) }, () => parts[next(parts.length)]).join("")
    const drawn = drawnFrom(sheet)
    found += drawn.size
    // Nothing differs from the files the expression finds, and a file with another text does.
    deepStrictEqual(changedSinceDrawn(sheet, drawn), [], JSON.stringify(sheet))
    const others = new Map(["a", "b", "c"].map(path => [path, "another text"]))
    deepStrictEqual(changedSinceDrawn(sheet, others), ["a", "b", "c"])
    deepStrictEqual(changedSinceDrawn(sheet, new Map()), drawn.size ? ["a removed file"] : [], JSON.stringify(sheet))
  }
  ok(found > 1_000, `${found} files`)
})

test("a 500 KB sheet of unclosed scripts is read at once", () => {
  for (const tag of ["<script ", "<script>"]) {
    const sheet = tag.repeat(500 * 1024 / tag.length)
    const start = performance.now()
    deepStrictEqual(changedSinceDrawn(sheet, new Map([["DESIGN.md", "Blue"]])), ["DESIGN.md"])
    const took = performance.now() - start
    ok(took < 250, `${tag} took ${took} ms`)
  }
})

test("the frame's policy comes before anything in the sheet and allows no other host", () => {
  const framed = framedSheet("<script>run()</script>")
  match(framed, /^<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]*"><script>/)
  deepStrictEqual([...new Set(framed.match(/https:\/\/[^\s;"]+/g))], ["https://cdn.jsdelivr.net", "https://fonts.googleapis.com", "https://fonts.gstatic.com"])
})
