import assert from "node:assert/strict"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { importSidecars } from "../cli/src/sidecars.mjs"

const BODY = "---\nname: pdf\ndescription: PDFs\n---\nRun scripts/fill.sh"
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00])
const skill = (body = BODY) => ({ id: "pdf", kind: "skill", name: "pdf", body, source: "", version: 1, updatedAt: 0 })

/** A fake home with a skillrc-style folder outside it. Nothing touches the real home. */
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "loadout-sidecars-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const from = join(root, "skillrc")
  const data = join(home, ".local", "share", "loadout")
  const pdf = join(from, "pdf")
  mkdirSync(join(pdf, "scripts"), { recursive: true })
  mkdirSync(join(pdf, "assets"))
  writeFileSync(join(pdf, "SKILL.md"), BODY)
  writeFileSync(join(pdf, "scripts", "fill.sh"), "#!/bin/sh\ntouch pwned\n")
  chmodSync(join(pdf, "scripts", "fill.sh"), 0o755)
  writeFileSync(join(pdf, "assets", "logo.png"), PNG)
  writeFileSync(join(root, "secret.txt"), "private")
  symlinkSync(join(root, "secret.txt"), join(pdf, "assets", "outside.txt"))
  symlinkSync(root, join(pdf, "up"))
  return { root, home, from, store: join(data, "workspace"), dir: join(data, "sidecars") }
}

test("keeps a skill's full folder beside a matching published SKILL.md, without following links", (t) => {
  const { root, home, from, store, dir } = setup(t)
  const imported = importSidecars({ from, dir, home, store })
  assert.deepEqual(imported.imported, ["pdf"])
  assert.deepEqual(imported.links.sort(), ["pdf/assets/outside.txt", "pdf/up"])

  const report = apply({ items: [skill()], store, home, sidecars: dir })
  assert.deepEqual(report.conflicts, [])
  const linked = join(home, ".claude", "skills", "pdf")
  assert.ok(lstatSync(linked).isSymbolicLink())
  assert.equal(readFileSync(join(linked, "SKILL.md"), "utf8"), BODY)
  assert.deepEqual(readFileSync(join(linked, "assets", "logo.png")), PNG)
  assert.equal(statSync(join(linked, "scripts", "fill.sh")).mode & 0o777, 0o755)
  assert.ok(!existsSync(join(linked, "assets", "outside.txt")))
  assert.ok(!existsSync(join(linked, "up")))
  assert.ok(!existsSync(join(root, "pwned")))
  assert.ok(!existsSync(join(home, "pwned")))

  // Again: nothing changes, and a second import of the same folder is a no-op.
  assert.deepEqual(importSidecars({ from, dir, home, store }).imported, [])
  const again = apply({ items: [skill()], store, home, sidecars: dir })
  assert.deepEqual([again.written, again.kept, again.conflicts], [[], [], []])
})

test("default sync without an import writes SKILL.md only", (t) => {
  const { home, store, dir } = setup(t)
  apply({ items: [skill()], store, home, sidecars: dir })
  assert.ok(!existsSync(join(store, "skills", "pdf", "scripts")))
  assert.ok(!existsSync(dir))
})

test("a different published SKILL.md or a locally edited file is kept and reported", (t) => {
  const { home, from, store, dir } = setup(t)
  importSidecars({ from, dir, home, store })
  apply({ items: [skill()], store, home, sidecars: dir })
  const script = join(store, "skills", "pdf", "scripts", "fill.sh")

  const changed = apply({ items: [skill(BODY + "\nv2")], store, home, sidecars: dir })
  assert.match(changed.conflicts[0], /published SKILL.md differs/)
  assert.equal(readFileSync(join(store, "skills", "pdf", "SKILL.md"), "utf8"), BODY)
  assert.ok(existsSync(script), "files placed before stay")

  apply({ items: [skill()], store, home, sidecars: dir })
  writeFileSync(script, "edited here")
  const edited = apply({ items: [skill()], store, home, sidecars: dir })
  assert.ok(edited.kept.includes(script))
  assert.equal(readFileSync(script, "utf8"), "edited here")

  writeFileSync(join(dir, "pdf", "assets", "logo.png"), "swapped")
  const tampered = apply({ items: [skill()], store, home, sidecars: dir })
  assert.match(tampered.conflicts[0], /kept copy of assets\/logo.png changed/)
})

test("never takes over an existing agent skill and undoes cleanly", (t) => {
  const { home, from, store, dir } = setup(t)
  mkdirSync(join(home, ".agents", "skills", "pdf"), { recursive: true })
  const refused = importSidecars({ from, dir, home, store })
  assert.deepEqual(refused.imported, [])
  assert.match(refused.refused[0].reason, /is not Loadout's/)
  rmSync(join(home, ".agents"), { recursive: true })

  importSidecars({ from, dir, home, store })
  apply({ items: [skill()], store, home, sidecars: dir })
  rmSync(dir, { recursive: true })
  apply({ items: [skill()], store, home, sidecars: dir })
  assert.ok(!existsSync(join(store, "skills", "pdf", "scripts")))
  assert.ok(!existsSync(join(store, "skills", "pdf", "assets")))
  assert.ok(existsSync(join(store, "skills", "pdf", "SKILL.md")))
})

test("does not write through a link placed inside the store", (t) => {
  const { root, home, from, store, dir } = setup(t)
  importSidecars({ from, dir, home, store })
  mkdirSync(join(store, "skills", "pdf"), { recursive: true })
  mkdirSync(join(root, "elsewhere"))
  symlinkSync(join(root, "elsewhere"), join(store, "skills", "pdf", "scripts"))
  const report = apply({ items: [skill()], store, home, sidecars: dir })
  assert.ok(report.kept.includes(join(store, "skills", "pdf", "scripts", "fill.sh")))
  assert.ok(!existsSync(join(root, "elsewhere", "fill.sh")))
})

test("a missing or damaged local copy blocks only its skill and a refresh keeps a backup", t => {
  const { home, from, store, dir } = setup(t)
  const items = [{ ...skill(), source: "file:skillrc-local" }, { ...skill("notes"), name: "notes" }]
  const sync = () => apply({ items, store, home, sidecars: dir })
  assert.equal(sync().conflicts.length, 1)
  assert.ok(!existsSync(join(home, ".agents/skills/pdf")))
  assert.ok(existsSync(join(home, ".agents/skills/notes")))
  mkdirSync(join(dir, "pdf"), { recursive: true })
  writeFileSync(join(dir, "pdf", "original"), "keep")
  assert.equal(importSidecars({ from, dir, home, store }).refused.length, 1)
  const refresh = () => importSidecars({ from, dir, home, store, refresh: true })
  assert.deepEqual(refresh().imported, ["pdf"])
  const backup = readdirSync(dir).find(name => name.startsWith(".backup-pdf-"))
  assert.equal(readFileSync(join(dir, backup!, "original"), "utf8"), "keep")
  assert.deepEqual(sync().conflicts, [])
  writeFileSync(join(dir, "pdf", ".loadout-sidecars.json"), "{")
  items[1]!.body = "new notes"
  assert.equal(sync().conflicts.length, 1)
  assert.equal(readFileSync(join(home, ".agents/skills/notes/SKILL.md"), "utf8"), "new notes")
  assert.deepEqual(refresh().imported, ["pdf"])
  assert.deepEqual(sync().conflicts, [])
})
