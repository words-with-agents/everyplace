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

test("a sheet is out of date when a file it was drawn from changed or is gone", () => {
  const sheet = `<body>${source("SKILL.md", "\nUse it\n")}${source("DESIGN.md", "Blue")}${source("theme.css", ":root { --a: \"$&\" }")}</body>`
  const files = new Map([["SKILL.md", "Use it"], ["DESIGN.md", "Blue"], ["theme.css", ":root { --a: \"$&\" }"], ["assets/logo.svg", "<svg/>"]])
  deepStrictEqual(changedSinceDrawn(sheet, files), [])
  files.set("DESIGN.md", "Red")
  files.delete("theme.css")
  deepStrictEqual(changedSinceDrawn(sheet, files), ["DESIGN.md", "theme.css"])
})

test("the frame's policy comes before anything in the sheet and allows no other host", () => {
  const framed = framedSheet("<script>run()</script>")
  match(framed, /^<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]*"><script>/)
  deepStrictEqual([...new Set(framed.match(/https:\/\/[^\s;"]+/g))], ["https://cdn.jsdelivr.net", "https://fonts.googleapis.com", "https://fonts.gstatic.com"])
})
