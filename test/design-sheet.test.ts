import { deepStrictEqual, equal, match } from "node:assert"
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

test("the frame's policy comes before anything in the sheet and allows no other host", () => {
  const framed = framedSheet("<script>run()</script>")
  match(framed, /^<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]*"><script>/)
  deepStrictEqual([...new Set(framed.match(/https:\/\/[^\s;"]+/g))], ["https://cdn.jsdelivr.net", "https://fonts.googleapis.com", "https://fonts.gstatic.com"])
})
