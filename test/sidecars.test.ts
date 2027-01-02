import assert from "node:assert/strict"
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply, checkInstallation } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { attachmentDigest, importSidecars, localSkills } from "../cli/src/sidecars.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { sendPrivateFiles } from "../cli/src/private-files.mjs"
// @ts-expect-error plain JavaScript package
import { hash } from "../cli/src/files.mjs"
// @ts-expect-error plain JavaScript package
import { pairingOrigin } from "../cli/src/origin.mjs"
import { PassThrough } from "node:stream"
import { inertSkill } from "../shared/inert-skill.ts"
import { diskFull } from "./disk-full.ts"

const BODY = "---\nname: pdf\ndescription: PDFs\n---\nRun scripts/fill.sh"
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00])
const skill = (body = BODY) => ({ id: "pdf", kind: "skill", name: "pdf", body, source: "", version: 1, updatedAt: 0 })
const required = (paths = ["assets/logo.png", "scripts/fill.sh"]) => `file:skillrc-local:${attachmentDigest(paths)}`

/** A fake home with a skillrc-style folder outside it. Nothing touches the real home. */
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-sidecars-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const from = join(root, "skillrc")
  const data = join(home, ".local", "share", "everyplace")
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

test("sync removes an installed skill link while SKILL.md is blocked", t => {
  const { home, from, store, dir } = setup(t)
  importSidecars({ from, dir, home, store })
  const options = { items: [skill()], store, home, sidecars: dir }
  const link = join(home, ".claude/skills/pdf")
  const path = join(store, "skills/pdf/SKILL.md")
  apply(options)
  assert.ok(lstatSync(link).isSymbolicLink())

  rmSync(path)
  mkdirSync(path)
  writeFileSync(join(path, "local"), "keep")
  assert.ok(apply(options).kept.includes(join(path, "local")))
  assert.ok(lstatSync(path).isDirectory())
  assert.ok(!existsSync(link))

  rmSync(path, { recursive: true })
  apply(options)
  assert.equal(readFileSync(join(link, "SKILL.md"), "utf8"), BODY)
})

function olderInstall(t: TestContext, withDependencies = false) {
  const paths = setup(t)
  const { home, from, store, dir } = paths
  if (withDependencies) writeFileSync(join(from, "pdf/scripts/package.json"), "{}")
  importSidecars(paths)
  apply({ items: [skill()], store, home, sidecars: dir })
  // Older versions recorded only file hashes and links, even for skills with required attachments.
  const manifest = join(store, ".everyplace-manifest.json")
  const { files, links } = JSON.parse(readFileSync(manifest, "utf8"))
  const index = join(dir, "pdf/.everyplace-sidecars.json")
  if (withDependencies) {
    const dependency = "scripts/node_modules/dep.json"
    const kept = JSON.parse(readFileSync(index, "utf8"))
    for (const tree of [join(from, "pdf"), join(dir, "pdf"), join(store, "skills/pdf")]) {
      mkdirSync(join(tree, "scripts/node_modules"))
      writeFileSync(join(tree, dependency), "{}")
    }
    kept.files[dependency] = kept.files["scripts/package.json"]
    files[`skills/pdf/${dependency}`] = kept.files[dependency].hash
    writeFileSync(index, JSON.stringify(kept))
  }
  writeFileSync(manifest, JSON.stringify({ files, links }))
  const sync = (source: string) => apply({ items: [{ ...skill(), source }], store, home, sidecars: dir })
  return { paths, sync, manifest }
}

test("the filtered digest keeps working older Node skill links until refresh", t => {
  const { paths, sync, manifest } = olderInstall(t, true)
  const source = required(["assets/logo.png", "scripts/fill.sh", "scripts/package.json"])
  const links = [".agents", ".claude"].map(agent => join(paths.home, agent, "skills/pdf"))
  const dependency = "scripts/node_modules/dep.json"
  assert.deepEqual(sync("file:skillrc-local").removed, [])
  for (let attempt = 0; attempt < 2; attempt++) {
    const report = sync(source)
    assert.match(report.conflicts[0], /refresh-sidecars/)
    assert.deepEqual([report.written, report.linked, report.removed], [[], [], []])
    for (const link of links) assert.equal(readFileSync(join(link, dependency), "utf8"), "{}")
  }

  assert.deepEqual(importSidecars({ ...paths, refresh: true }).imported, ["pdf"])
  const report = sync(source)
  assert.deepEqual([report.conflicts, report.linked, report.removed], [[], [], []])
  const updated = JSON.parse(readFileSync(manifest, "utf8"))
  assert.equal(updated.sidecarRequirements.pdf, source.split(":").at(-1))
  assert.ok(!Object.hasOwn(updated.files, `skills/pdf/${dependency}`))
  for (const link of links) assert.equal(readFileSync(join(link, dependency), "utf8"), "{}")
})

test("the filtered digest neither recreates missing links nor keeps incomplete Node skill links", t => {
  const { paths, sync } = olderInstall(t, true)
  const source = required(["assets/logo.png", "scripts/fill.sh", "scripts/package.json"])
  const missing = join(paths.home, ".claude/skills/pdf")
  const remaining = join(paths.home, ".agents/skills/pdf")
  rmSync(join(remaining, "scripts/node_modules/dep.json"))
  assert.deepEqual(sync(source).removed, [])
  rmSync(missing)
  assert.deepEqual(sync(source).linked, [])
  rmSync(join(remaining, "scripts/fill.sh"))
  assert.deepEqual(sync(source).removed, [remaining])
  assert.ok(!existsSync(missing))
  assert.ok(!existsSync(remaining))
})

test("a local edit keeps older Node links after refresh without installed dependencies", t => {
  const { paths, sync } = olderInstall(t, true)
  const folder = join(paths.store, "skills/pdf/scripts")
  rmSync(join(folder, "node_modules/dep.json"))
  writeFileSync(join(folder, "fill.sh"), "edited here")
  importSidecars({ ...paths, refresh: true })
  const source = required(["assets/logo.png", "scripts/fill.sh", "scripts/package.json"])
  const report = sync(source)
  assert.match(report.conflicts[0], /local changes/)
  assert.deepEqual(report.removed, [])
})

test("a blocked update keeps links through an equivalent data folder", t => {
  const { paths } = olderInstall(t)
  const alias = join(paths.root, "alias")
  symlinkSync(join(paths.store, ".."), alias, "dir")
  writeFileSync(join(paths.store, "skills/pdf/scripts/fill.sh"), "edited here")
  const source = required(["assets/logo.png", "scripts/fill.sh"])
  const report = apply({ items: [{ ...skill(), source }], store: join(alias, "workspace"), home: paths.home, sidecars: paths.dir })
  assert.match(report.conflicts[0], /local changes/)
  assert.deepEqual([report.linked, report.removed], [[], []])
})

test("a pending older re-export preserves both existing links across retries", t => {
  const { paths, sync } = olderInstall(t)
  for (let attempt = 0; attempt < 2; attempt++) {
    const report = sync("file:skillrc-local")
    assert.match(report.conflicts[0], /re-export/)
    assert.deepEqual([report.written, report.linked, report.removed], [[], [], []])
    for (const agent of [".agents", ".claude"]) {
      const link = join(paths.home, agent, "skills/pdf")
      assert.ok(lstatSync(link).isSymbolicLink())
      assert.deepEqual(readFileSync(join(link, "assets/logo.png")), PNG)
    }
  }
})

test("a re-export validates the older index and adopts its digest without reinstalling", t => {
  const { paths, sync, manifest } = olderInstall(t)
  for (let attempt = 0; attempt < 2; attempt++) {
    const report = sync(required())
    assert.deepEqual([report.conflicts, report.written, report.linked, report.removed], [[], [], [], []])
    assert.equal(JSON.parse(readFileSync(manifest, "utf8")).sidecarRequirements.pdf, required().split(":").at(-1))
    const again = importSidecars(paths)
    assert.deepEqual([again.refused, again.imported], [[], []])
  }
})

test("a conflict never recreates missing links or exposes an incomplete older installation", t => {
  const { paths, sync } = olderInstall(t)
  const removed = join(paths.home, ".claude/skills/pdf")
  const remaining = join(paths.home, ".agents/skills/pdf")
  rmSync(removed)
  renameSync(paths.dir, `${paths.dir}.unavailable`)
  const report = sync(required())
  assert.match(report.conflicts[0], /import local files/)
  assert.ok(!existsSync(removed))
  assert.ok(existsSync(remaining))
  rmSync(join(remaining, "scripts/fill.sh"))
  assert.deepEqual(sync("file:skillrc-local").removed, [remaining])
  assert.ok(!existsSync(remaining))
})

test("a newly required attachment that was never installed removes existing skill links", t => {
  const paths = setup(t)
  const { home, from, store, dir } = paths
  const logo = join(from, "pdf/assets/logo.png")
  const target = join(home, ".agents/skills/pdf")
  rmSync(logo)
  importSidecars(paths)
  assert.deepEqual(apply({ items: [skill()], store, home, sidecars: dir }).conflicts, [])
  assert.ok(lstatSync(target).isSymbolicLink())

  const sync = () => apply({ items: [{ ...skill(), source: required() }], store, home, sidecars: dir })
  const report = sync()
  assert.match(report.conflicts[0], /required file list/)
  assert.ok(!lstatSync(target, { throwIfNoEntry: false }))
  assert.ok(!lstatSync(join(home, ".claude/skills/pdf"), { throwIfNoEntry: false }))
  assert.deepEqual(report.written, [])
  assert.ok(existsSync(join(store, "skills/pdf/scripts/fill.sh")))

  writeFileSync(logo, PNG)
  importSidecars({ ...paths, refresh: true })
  assert.deepEqual(sync().conflicts, [])
  assert.deepEqual(readFileSync(join(target, "assets/logo.png")), PNG)
})

test("a blocked update retains links to the previously validated file list", t => {
  const { paths, sync } = olderInstall(t)
  assert.deepEqual(sync(required()).conflicts, [])
  const report = sync(required(["other.sh"]))
  assert.match(report.conflicts[0], /required file list/)
  assert.deepEqual(report.removed, [])
  assert.ok(lstatSync(join(paths.home, ".agents/skills/pdf")).isSymbolicLink())
})

test("an update blocked by a local edit keeps the links of an older installation whose file list changed", t => {
  const { paths, sync } = olderInstall(t)
  const edited = join(paths.store, "skills/pdf/scripts/fill.sh")
  const script = readFileSync(edited)
  const links = [".agents", ".claude"].map(agent => join(paths.home, agent, "skills/pdf"))
  writeFileSync(edited, "edited here")
  writeFileSync(join(paths.from, "pdf/scripts/new.sh"), "new")
  importSidecars({ ...paths, refresh: true })
  const source = required(["assets/logo.png", "scripts/fill.sh", "scripts/new.sh"])
  for (let attempt = 0; attempt < 2; attempt++) {
    const report = sync(source)
    assert.match(report.conflicts[0], /local changes/)
    assert.deepEqual([report.linked, report.removed], [[], []])
    for (const link of links) assert.equal(readFileSync(join(link, "scripts/fill.sh"), "utf8"), "edited here")
  }
  writeFileSync(edited, script)
  assert.deepEqual(sync(source).conflicts, [])
  for (const link of links) assert.equal(readFileSync(join(link, "scripts/new.sh"), "utf8"), "new")
})

test("a broken index is unreadable and an index link is not followed", t => {
  const { paths, sync } = olderInstall(t)
  const current = join(paths.dir, "pdf/.everyplace-sidecars.json")
  writeFileSync(current, "{")
  assert.match(sync(required()).conflicts[0], /unreadable/)
  rmSync(current)
  symlinkSync("elsewhere.json", current)
  assert.match(sync(required()).conflicts[0], /unreadable/)
  assert.equal(importSidecars(paths).refused.length, 1)
})

test("a source skill cannot supply its own index", t => {
  const paths = setup(t)
  writeFileSync(join(paths.from, "pdf/.everyplace-sidecars.json"), "{}")
  assert.match(importSidecars(paths).refused[0].reason, /reserved/)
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
  assert.match(refused.refused[0].reason, /is not Everyplace's/)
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
  assert.ok(report.kept.includes(join(store, "skills", "pdf", "scripts")))
  assert.ok(!existsSync(join(root, "elsewhere", "fill.sh")))
  assert.ok(!existsSync(join(home, ".agents", "skills", "pdf")))
})

test("a missing or damaged local copy blocks only its skill and a refresh keeps a backup", t => {
  const { home, from, store, dir } = setup(t)
  const items = [{ ...skill(), source: required() }, { ...skill("notes"), name: "notes" }]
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
  writeFileSync(join(dir, "pdf", ".everyplace-sidecars.json"), "{")
  items[1]!.body = "new notes"
  assert.equal(sync().conflicts.length, 1)
  assert.equal(readFileSync(join(home, ".agents/skills/notes/SKILL.md"), "utf8"), "new notes")
  assert.deepEqual(refresh().imported, ["pdf"])
  assert.deepEqual(sync().conflicts, [])
})

test("an inaccessible sidecar index refuses just that skill", { skip: process.platform === "win32" || process.getuid?.() === 0 }, t => {
  const paths = setup(t)
  mkdirSync(join(paths.from, "notes"))
  writeFileSync(join(paths.from, "notes", "SKILL.md"), "notes")
  const inaccessible = join(paths.dir, "notes")
  mkdirSync(inaccessible, { recursive: true })
  chmodSync(inaccessible, 0o600)
  try {
    const report = importSidecars(paths)
    assert.deepEqual(report.imported, ["pdf"])
    assert.equal(report.refused[0]?.name, "notes")
    assert.match(report.refused[0].reason, /EACCES/)
  } finally {
    chmodSync(inaccessible, 0o700)
  }
})

test("an imported text-only skill still takes published updates without a local refresh", t => {
  const { home, from, store, dir } = setup(t)
  const local = join(from, "notes")
  const original = "original notes"
  mkdirSync(local)
  writeFileSync(join(local, "SKILL.md"), original)
  assert.ok(importSidecars({ from, home, store, dir }).imported.includes("notes"))
  const notes = { ...skill(original), name: "notes" }
  const sync = () => apply({ items: [notes], store, home, sidecars: dir })
  const installed = join(home, ".agents/skills/notes/SKILL.md")
  assert.deepEqual(sync().conflicts, [])
  assert.equal(readFileSync(installed, "utf8"), original)
  notes.body = "published update"
  assert.deepEqual(sync().conflicts, [])
  assert.equal(readFileSync(installed, "utf8"), notes.body)
  const aside = readdirSync(dir).filter(name => name.startsWith(".backup-notes-"))
  assert.equal(aside.length, 1)
  assert.equal(readFileSync(join(dir, aside[0]!, "SKILL.md"), "utf8"), original)
})

test("matching text without the full attachment list never links a required skill", t => {
  const { home, from, store, dir } = setup(t)
  const target = join(home, ".agents/skills/pdf")
  apply({ items: [skill()], store, home, sidecars: dir })
  assert.ok(existsSync(target))
  const attachment = join(from, "pdf/assets/logo.png")
  rmSync(attachment)
  symlinkSync(join(from, "pdf/scripts/fill.sh"), attachment)
  importSidecars({ from, home, store, dir })
  const sync = (source = required()) => apply({ items: [{ ...skill(), source }], store, home, sidecars: dir })
  assert.match(sync("file:skillrc-local").conflicts[0], /re-export/)
  assert.match(sync().conflicts[0], /required file list/)
  assert.ok(!existsSync(target))
  rmSync(attachment)
  writeFileSync(attachment, PNG)
  importSidecars({ from, home, store, dir, refresh: true })
  assert.deepEqual(sync().conflicts, [])
  assert.deepEqual(readFileSync(join(target, "assets/logo.png")), PNG)
})

test("refresh holds the complete previous tree when either the body or a sidecar has local edits", t => {
  const { home, from, store, dir } = setup(t)
  const source = join(from, "pdf")
  const target = join(home, ".agents/skills/pdf")
  const sync = (body: string) => apply({ items: [
    { ...skill(body), source: required() }, { ...skill(body), name: "notes" },
  ], store, home, sidecars: dir })
  importSidecars({ from, home, store, dir })
  sync(BODY)
  const script = readFileSync(join(target, "scripts/fill.sh"))
  writeFileSync(join(target, "SKILL.md"), "edited body")
  writeFileSync(join(source, "SKILL.md"), "version two")
  writeFileSync(join(source, "scripts/fill.sh"), "new script")
  importSidecars({ from, home, store, dir, refresh: true })
  assert.equal(sync("version two").conflicts.length, 1)
  assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), "edited body")
  assert.deepEqual(readFileSync(join(target, "scripts/fill.sh")), script)
  assert.equal(readFileSync(join(home, ".agents/skills/notes/SKILL.md"), "utf8"), "version two")
  writeFileSync(join(target, "SKILL.md"), BODY)
  writeFileSync(join(target, "scripts/fill.sh"), "edited script")
  assert.equal(sync("version two").conflicts.length, 1)
  assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), BODY)
  writeFileSync(join(target, "scripts/fill.sh"), script)
  assert.deepEqual(sync("version two").conflicts, [])
  assert.equal(readFileSync(join(target, "scripts/fill.sh"), "utf8"), "new script")
})

test("refresh handles file/directory changes and applies a mode-only update", t => {
  const { home, from, store, dir } = setup(t)
  const source = join(from, "pdf/scripts/fill.sh")
  const installed = join(home, ".agents/skills/pdf/scripts/fill.sh")
  const sync = (path: string) => apply({ items: [{ ...skill(), source: required(["assets/logo.png", path]) }], store, home, sidecars: dir })
  const refresh = () => importSidecars({ from, home, store, dir, refresh: true })
  chmodSync(source, 0o644)
  refresh()
  sync("scripts/fill.sh")
  chmodSync(source, 0o755)
  refresh()
  assert.deepEqual(sync("scripts/fill.sh").conflicts, [])
  assert.equal(statSync(installed).mode & 0o777, 0o755)
  rmSync(source)
  mkdirSync(source)
  writeFileSync(join(source, "helper"), "new child")
  refresh()
  assert.deepEqual(sync("scripts/fill.sh/helper").conflicts, [])
  assert.equal(readFileSync(join(installed, "helper"), "utf8"), "new child")
  rmSync(source, { recursive: true })
  writeFileSync(source, "new file")
  refresh()
  assert.deepEqual(sync("scripts/fill.sh").conflicts, [])
  assert.equal(readFileSync(installed, "utf8"), "new file")
})

test("Python cache files do not change which attachments a paired computer needs", t => {
  const { home, from, store, dir } = setup(t)
  const cache = join(from, "pdf", "scripts", "__pycache__")
  mkdirSync(cache)
  writeFileSync(join(cache, "fill.cpython-314.pyc"), PNG)
  importSidecars({ from, dir, home, store })
  const items = [{ ...skill(), source: required() }]
  assert.deepEqual(apply({ items, store, home, sidecars: dir }).conflicts, [])
  assert.ok(!existsSync(join(dir, "pdf", "scripts", "__pycache__")))
  assert.ok(existsSync(join(cache, "fill.cpython-314.pyc")))
})

test("sync skips installed dependencies and preserves a computer's own copy across refresh", t => {
  const { home, from, store, dir } = setup(t)
  const scripts = join(from, "pdf/scripts")
  const modules = join(scripts, "node_modules")
  writeFileSync(join(scripts, "package.json"), "{}")
  writeFileSync(join(scripts, "package-lock.json"), "{}")
  mkdirSync(modules)
  writeFileSync(join(modules, "dep.js"), "source only")
  symlinkSync("dep.js", join(modules, "bin"))
  const refresh = () => importSidecars({ from, home, store, dir, refresh: true })
  const source = required(["assets/logo.png", "scripts/fill.sh", "scripts/package.json", "scripts/package-lock.json"])
  const sync = () => apply({ items: [{ ...skill(), source }], store, home, sidecars: dir })
  assert.deepEqual(refresh().links.sort(), ["pdf/assets/outside.txt", "pdf/up"])
  assert.ok(!existsSync(join(dir, "pdf/scripts/node_modules")))
  assert.deepEqual(sync().conflicts, [])
  const installed = join(home, ".agents/skills/pdf/scripts")
  assert.ok(!existsSync(join(installed, "node_modules")))
  mkdirSync(join(installed, "node_modules"))
  writeFileSync(join(installed, "node_modules/dep.js"), "this computer")
  symlinkSync("dep.js", join(installed, "node_modules/bin"))
  writeFileSync(join(scripts, "fill.sh"), "updated")
  refresh()
  assert.deepEqual(sync().conflicts, [])
  assert.equal(readFileSync(join(installed, "fill.sh"), "utf8"), "updated")
  assert.deepEqual(sync().written, [])
  assert.equal(readFileSync(join(installed, "node_modules/dep.js"), "utf8"), "this computer")
  assert.ok(lstatSync(join(installed, "node_modules/bin")).isSymbolicLink())
  assert.equal(readFileSync(join(modules, "dep.js"), "utf8"), "source only")
})

test("turning both destinations off and Codex back on preserves installed dependencies", t => {
  const { home, from, store, dir } = setup(t)
  writeFileSync(join(from, "pdf/scripts/package.json"), "{}")
  importSidecars({ from, home, store, dir })
  const codex = join(home, ".agents/skills/pdf")
  const claude = join(home, ".claude/skills/pdf")
  const installed = join(store, "skills/pdf/scripts")
  const modules = join(installed, "node_modules")
  const sync = (disabledAgents: string[]) => apply({ items: [{ ...skill(), disabledAgents }], store, home, sidecars: dir })

  assert.deepEqual(sync([]).conflicts, [])
  assert.ok(existsSync(codex) && existsSync(claude))
  mkdirSync(modules)
  writeFileSync(join(modules, "dep.js"), "local dependency")

  assert.deepEqual(sync(["codex", "claude"]).conflicts, [])
  assert.ok(!existsSync(codex) && !existsSync(claude))
  assert.equal(readFileSync(join(installed, "package.json"), "utf8"), "{}")

  assert.deepEqual(sync(["claude"]).conflicts, [])
  assert.equal(readFileSync(join(codex, "scripts/node_modules/dep.js"), "utf8"), "local dependency")
  assert.ok(!existsSync(claude))
})

test("an older local index containing installed dependencies needs a fresh import", t => {
  const { home, from, store, dir } = setup(t)
  const scripts = join(from, "pdf/scripts")
  writeFileSync(join(scripts, "package.json"), "{}")
  importSidecars({ from, home, store, dir })
  const folder = join(dir, "pdf")
  const index = join(folder, readdirSync(folder).find(name => name.endsWith("-sidecars.json"))!)
  const kept = JSON.parse(readFileSync(index, "utf8"))
  mkdirSync(join(folder, "scripts/node_modules"))
  writeFileSync(join(folder, "scripts/node_modules/dep.json"), "{}")
  kept.files["scripts/node_modules/dep.json"] = kept.files["scripts/package.json"]
  writeFileSync(index, JSON.stringify(kept))
  const source = required(Object.keys(kept.files))
  const report = apply({ items: [{ ...skill(), source }], store, home, sidecars: dir })
  assert.match(report.conflicts[0], /refresh-sidecars/)
  assert.ok(!existsSync(join(store, "skills/pdf/scripts/node_modules")))
})

test("refresh cannot replace a folder containing installed dependencies with a file", t => {
  const { home, from, store, dir } = setup(t)
  const scripts = join(from, "pdf/scripts")
  writeFileSync(join(scripts, "package.json"), "{}")
  importSidecars({ from, home, store, dir })
  apply({ items: [skill()], store, home, sidecars: dir })
  const modules = join(store, "skills/pdf/scripts/node_modules")
  mkdirSync(modules)
  writeFileSync(join(modules, "local"), "keep")
  rmSync(scripts, { recursive: true })
  writeFileSync(scripts, "replacement")
  importSidecars({ from, home, store, dir, refresh: true })
  const report = apply({ items: [skill()], store, home, sidecars: dir })
  assert.equal(report.conflicts.length, 1)
  assert.deepEqual(report.removed, [])
  assert.equal(readFileSync(join(modules, "local"), "utf8"), "keep")
  assert.ok(existsSync(join(store, "skills/pdf/scripts/package.json")))
})

test("refresh cannot remove the manifest beside installed dependencies", t => {
  const { home, from, store, dir } = setup(t)
  const scripts = join(from, "pdf/scripts")
  writeFileSync(join(scripts, "package.json"), "{}")
  const refresh = () => importSidecars({ from, home, store, dir, refresh: true })
  const sync = (paths: string[]) => apply({ items: [{ ...skill(), source: required(paths) }], store, home, sidecars: dir })
  const paths = ["assets/logo.png", "scripts/fill.sh"]
  refresh()
  assert.deepEqual(sync([...paths, "scripts/package.json"]).conflicts, [])
  const installed = join(home, ".agents/skills/pdf/scripts")
  const modules = join(installed, "node_modules")
  mkdirSync(modules)
  writeFileSync(join(modules, "dep.js"), "keep")
  symlinkSync("dep.js", join(modules, "bin"))

  rmSync(join(scripts, "package.json"))
  writeFileSync(join(scripts, "fill.sh"), "updated")
  refresh()
  const blocked = sync(paths)
  assert.equal(blocked.conflicts.length, 1, "the first refresh must leave the previous version intact")
  assert.deepEqual(blocked.written, [])
  assert.deepEqual(blocked.removed, [])
  assert.equal(readFileSync(join(installed, "package.json"), "utf8"), "{}")
  assert.equal(readFileSync(join(modules, "bin"), "utf8"), "keep")

  rmSync(modules, { recursive: true })
  assert.deepEqual(sync(paths).conflicts, [])
  assert.ok(!existsSync(join(installed, "package.json")))
  assert.equal(readFileSync(join(installed, "fill.sh"), "utf8"), "updated")
  assert.deepEqual(sync(paths).conflicts, [])
})

test("the first sync reports a required import to Doctor and sidecars check", async t => {
  const { home, from, store, dir } = setup(t)
  const data = join(store, "..")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, "config.json"), JSON.stringify({ server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }))
  let doctorSkills: unknown
  let items = [{ ...skill(), source: "file:skillrc-local" }]
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    const report = JSON.parse(String(init?.body))
    if (!report.doctorFiles) return Response.json({ items, revision: 1, doctorId: "doctor" })
    doctorSkills = report.doctorFiles.skills
    return Response.json({ revision: 1 })
  })
  const logs: string[] = []
  const run = (...args: string[]) => main(args, { env, log: (line: string) => logs.push(line), diskCheck: async () => undefined })
  assert.equal(await run("sync"), 2)
  assert.ok(logs.some(line => line.includes("re-export")))
  assert.deepEqual(doctorSkills, { required: 1, protected: 0, issues: 1 })
  assert.equal(await run("sidecars", "check"), 2)
  assert.deepEqual(JSON.parse(logs.at(-1)!), doctorSkills)
  items = [{ ...skill(), source: required() }]
  assert.equal(await run("sync"), 2)
  assert.deepEqual(doctorSkills, { required: 1, protected: 0, issues: 1 })
  assert.equal(await run("sidecars", "check"), 2)
  assert.deepEqual(JSON.parse(logs.at(-1)!), doctorSkills)
  importSidecars({ from, home, store, dir })
  assert.equal(await run("sync"), 0)
  assert.deepEqual(doctorSkills, { required: 1, protected: 0, issues: 0 })
  assert.equal(await run("sidecars", "check"), 0)
  assert.equal(await run("sidecars", "protect"), 0)
  items = [{ ...skill(), source: required(["scripts/fill.sh"]) }]
  assert.equal(await run("sync"), 2)
  assert.deepEqual(doctorSkills, { required: 1, protected: 1, issues: 1 })
})

test("protected local skill files recover missing bytes and modes, never local edits or links", async t => {
  const { root, home, from, store, dir } = setup(t)
  const where = { store, home, sidecars: dir, data: join(store, "..") }
  const config = { server: "https://example.com", workspaceId: "ws_one", machineId: "mc_one", token: "pair" }
  const items = [{ ...skill(), source: required() }]
  importSidecars({ from, dir, home, store })
  apply({ ...where, items })
  const logo = join(dir, "pdf/assets/logo.png")
  const run = join(dir, "pdf/scripts/fill.sh")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: where.data }
  const logs: string[] = []
  const commands = (...args: string[]) => main(["sidecars", ...args], { env, log: (line: string) => logs.push(line) })
  writeFileSync(join(where.data, "config.json"), JSON.stringify(config))
  assert.equal(await commands("protect"), 0)
  assert.equal(await commands("check"), 0)
  const out = join(root, "export")
  assert.equal(await commands("export", out), 0)
  const target = join(root, "target")
  assert.deepEqual(importSidecars({ from: out, dir: target, home, store }).imported, ["pdf"])
  assert.deepEqual(readFileSync(join(target, "pdf/assets/logo.png")), PNG)
  assert.equal(statSync(join(target, "pdf/scripts/fill.sh")).mode & 0o777, 0o755)
  const installed = join(store, "skills/pdf/scripts/fill.sh")
  chmodSync(installed, 0o600)
  assert.equal(checkInstallation(store), 1)
  chmodSync(installed, 0o755)
  rmSync(join(dir, "pdf"), { recursive: true })
  assert.equal(await commands("check"), 2)
  assert.deepEqual(JSON.parse(logs.at(-1)!), { required: 1, protected: 1, issues: 1 })
  t.mock.method(globalThis, "fetch", async () => Response.json({ items, revision: 1 }))
  const sync = () => main(["sync"], { env, log() {} })
  writeFileSync(join(where.data, "config.json"), JSON.stringify({ ...config, token: "other" }))
  assert.equal(await sync(), 2)
  assert.equal(existsSync(logo), false)
  writeFileSync(join(where.data, "config.json"), JSON.stringify(config))
  rmSync(join(store, "skills/pdf"), { recursive: true })
  const restore = diskFull(t, { matching: PNG })
  assert.equal(await sync(), 2)
  assert.equal(existsSync(logo), false)
  restore()
  assert.equal(await sync(), 0)
  assert.deepEqual(readFileSync(logo), PNG)
  assert.equal(statSync(run).mode & 0o777, 0o755)
  writeFileSync(run, "local edit")
  rmSync(logo)
  assert.equal(await sync(), 2)
  assert.equal(readFileSync(run, "utf8"), "local edit")
  assert.equal(existsSync(logo), false)
  rmSync(join(dir, "pdf"), { recursive: true })
  symlinkSync(root, join(dir, "pdf"))
  assert.equal(await sync(), 2)
  assert.equal(existsSync(join(root, "assets")), false)
})

function useSsh(t: TestContext, ssh: string) {
  const previous = process.env.EVERYPLACE_SSH
  t.after(() => {
    if (previous === undefined) delete process.env.EVERYPLACE_SSH
    else process.env.EVERYPLACE_SSH = previous
  })
  process.env.EVERYPLACE_SSH = ssh
}

test("pair fetches only missing private attachments from a trusted SSH source in the same workspace", async t => {
  const { root, home, from, store, dir } = setup(t)
  const data = join(store, "..")
  const config = { server: "https://everyplace.dev", workspaceId: "ws_test", machineId: "mc_source", token: "source-token" }
  const items = [{ ...skill(), source: required() }]
  importSidecars({ from, dir, home, store })
  apply({ items, home, store, sidecars: dir })
  writeFileSync(join(data, "config.json"), JSON.stringify(config))
  const target = join(root, "new")
  const env = { EVERYPLACE_TEST_HOME: target, EVERYPLACE_HOME: join(target, "data") }
  const ssh = join(root, "ssh.mjs")
  const entry = new URL("../cli/bin/everyplace.mjs", import.meta.url).href
  const args = join(root, "ssh-args")
  writeFileSync(ssh, `
    import { writeFileSync } from "node:fs"
    writeFileSync(${JSON.stringify(args)}, JSON.stringify(process.argv.slice(2)))
    process.env.EVERYPLACE_HOME = ${JSON.stringify(data)}
    process.env.EVERYPLACE_TEST_HOME = ${JSON.stringify(home)}
    process.argv = [process.execPath, "everyplace", ...process.argv.at(-1).split("everyplace ")[1].split(" ")]
    await import(${JSON.stringify(entry)})
  `)
  useSsh(t, ssh)
  const seen: string[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    seen.push(String(init.body))
    if (url.pathname === "/api/auth/device/code")
      return Response.json({ device_code: "device-secret-1", user_code: "ABCD2345", verification_uri_complete: "https://everyplace.dev/device?user_code=ABCD2345", expires_in: 600, interval: 0 })
    return Response.json(url.pathname === "/api/device/pair"
      ? { workspaceId: "ws_test", machineId: "mc_new", token: "new-token", workspaceName: "Personal" }
      : { revision: 1, items })
  })
  const logs: string[] = []
  const log = (line: string) => logs.push(line)
  const run = (...argv: string[]) => main(argv, { env, log })
  assert.equal(await run("pair", "--server", "https://everyplace.dev", "--private-from", "desk"), 0)
  const installed = join(target, ".agents/skills/pdf")
  assert.deepEqual(readFileSync(join(installed, "assets/logo.png")), PNG)
  assert.equal(statSync(join(installed, "scripts/fill.sh")).mode & 0o777, 0o755)
  const command = readFileSync(args, "utf8")
  assert.match(command, /StrictHostKeyChecking=yes/)
  assert.doesNotMatch(command + seen.join(" "), /logo.png|fill.sh/)
  const exposed = command + seen.join(" ") + logs.join(" ")
  assert.doesNotMatch(exposed, /source-token|new-token|touch pwned/)
  assert.ok(!exposed.includes(PNG.toString("base64")))
  rmSync(args)
  const kept = join(env.EVERYPLACE_HOME, "sidecars/pdf")
  writeFileSync(join(kept, "scripts/fill.sh"), "mine")
  assert.equal(await run("sync"), 2)
  assert.equal(existsSync(args), false)
  assert.equal(readFileSync(join(kept, "scripts/fill.sh"), "utf8"), "mine")
  rmSync(kept, { recursive: true })
  writeFileSync(join(data, "config.json"), JSON.stringify({ ...config, workspaceId: "ws_other" }))
  assert.equal(await run("sync"), 2)
  assert.equal(existsSync(kept), false)
  writeFileSync(join(data, "config.json"), JSON.stringify({ ...config, server: "https://self-hosted.example" }))
  assert.equal(await run("sync"), 2)
  assert.equal(existsSync(kept), false)
  writeFileSync(join(data, "config.json"), JSON.stringify(config))
  writeFileSync(join(dir, "pdf/assets/logo.png"), "unverified change")
  assert.equal(await run("sync"), 2)
  assert.equal(existsSync(kept), false)
  writeFileSync(join(dir, "pdf/assets/logo.png"), PNG)
  assert.equal(await run("sync"), 0)
  assert.equal(existsSync(join(kept, "assets/logo.png")), true)
})

test("a computer passes on the private files it received, for a skill that had tools of its own", async t => {
  const { root, home, from, store, dir } = setup(t)
  const own = BODY.replace("---\nRun", "allowed-tools: Read\n---\nRun")
  writeFileSync(join(from, "pdf/SKILL.md"), own)
  const items = [{ ...skill(inertSkill(own)), original: hash(own), source: required() }]
  importSidecars({ from, dir, home, store })
  apply({ items, home, store, sidecars: dir })
  const config = { server: "https://example.com", workspaceId: "ws_test", token: "pair" }
  writeFileSync(join(store, "../config.json"), JSON.stringify(config))
  t.mock.method(globalThis, "fetch", async () => Response.json({ revision: 1, items }))
  const ssh = join(root, "ssh.mjs")
  useSsh(t, ssh)
  let source = { EVERYPLACE_HOME: join(store, ".."), EVERYPLACE_TEST_HOME: home }
  for (const name of ["second", "third"]) {
    writeFileSync(ssh, `
      Object.assign(process.env, ${JSON.stringify(source)})
      process.argv = [process.execPath, "everyplace", ...process.argv.at(-1).split("everyplace ")[1].split(" ")]
      await import(${JSON.stringify(new URL("../cli/bin/everyplace.mjs", import.meta.url).href)})
    `)
    const env = { EVERYPLACE_HOME: join(root, name, "data"), EVERYPLACE_TEST_HOME: join(root, name) }
    mkdirSync(env.EVERYPLACE_HOME, { recursive: true })
    writeFileSync(join(env.EVERYPLACE_HOME, "config.json"), JSON.stringify(config))
    assert.equal(await main(["sync", "--private-from", "desk"], { env, log() {} }), 0, name)
    const installed = join(root, name, ".agents/skills/pdf")
    assert.deepEqual(readFileSync(join(installed, "assets/logo.png")), PNG)
    assert.equal(readFileSync(join(installed, "SKILL.md"), "utf8"), items[0]!.body)
    source = env
  }
})

test("one-off private sync rejects unsafe transfers and still installs unrelated skills", async t => {
  const { root, home, store } = setup(t)
  const data = join(store, "..")
  mkdirSync(data, { recursive: true })
  const config = { server: "https://example.com", workspaceId: "ws_test", token: "pair" }
  writeFileSync(join(data, "config.json"), JSON.stringify(config))
  const ssh = join(root, "bad-peer.mjs")
  useSsh(t, ssh)
  const file = join(root, "requested")
  writeFileSync(ssh, `
    import { readFileSync, writeFileSync } from "node:fs"
    const { workspace, skills } = JSON.parse(readFileSync(0, "utf8"))
    writeFileSync(${JSON.stringify(file)}, JSON.stringify(skills.map(s => s.name)))
    const { name, body } = skills[0]
    const path = readFileSync(${JSON.stringify(join(root, "path"))}, "utf8")
    console.log(JSON.stringify({ workspace, folders: [{ name, body, files: [[path, "YWJj", 384]] }] }))
  `)
  let path: string
  t.mock.method(globalThis, "fetch", async () => Response.json({
    revision: 1,
    items: [
      { ...skill(), source: required([path]) },
      { ...skill(), name: "off", source: required(), disabledAgents: ["claude", "codex"] },
      { ...skill("plain"), name: "plain" },
    ],
  }))
  const env = { EVERYPLACE_HOME: data, EVERYPLACE_TEST_HOME: home }
  const logs: string[] = []
  const sync = (...args: string[]) => main(["sync", ...args], { env, log: (line: string) => logs.push(line) })
  for (path of ["../../escaped", "references/.env", "skill.md", ".git/config"]) {
    writeFileSync(join(root, "path"), path)
    assert.equal(await sync("--private-from", "desk"), 2)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), ["pdf"])
    assert.ok(logs.some(line => line.includes("Could not verify")))
    logs.length = 0
    assert.ok(!existsSync(join(data, "sidecars/pdf")))
    assert.ok(!existsSync(join(data, "escaped")))
    assert.ok(!readdirSync(data).some(name => name.startsWith(".incoming-")))
    assert.equal(readFileSync(join(home, ".agents/skills/plain/SKILL.md"), "utf8"), "plain")
  }
  rmSync(file)
  assert.equal(await sync(), 2)
  assert.ok(!existsSync(file))
})

test("an incompatible private folder does not block other private folders", async t => {
  const { root, home, store, dir } = setup(t)
  const data = join(store, "..")
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, "config.json"), JSON.stringify({ server: "https://example.com", workspaceId: "ws_test", token: "pair" }))
  const ssh = join(root, "ssh.mjs")
  useSsh(t, ssh)
  const paths = { pdf: ["Notes.txt", "notes.txt"], other: ["attachment.txt"] }
  writeFileSync(ssh, `
    import { readFileSync } from "node:fs"
    const { workspace, skills } = JSON.parse(readFileSync(0, "utf8"))
    const paths = ${JSON.stringify(paths)}
    const folders = skills.map(({ name, body }) => ({ name, body, files: paths[name].map(path => [path, "YWJj", 384]) }))
    console.log(JSON.stringify({ workspace, folders }))
  `)
  t.mock.method(globalThis, "fetch", async () => Response.json({
    revision: 1,
    items: Object.entries(paths).map(([name, files]) => ({ ...skill(), id: name, name, source: required(files) })),
  }))
  const env = { EVERYPLACE_HOME: data, EVERYPLACE_TEST_HOME: home }
  assert.equal(await main(["sync", "--private-from", "desk"], { env, log() {} }), 2)
  assert.ok(!existsSync(join(dir, "pdf")))
  assert.equal(readFileSync(join(home, ".agents/skills/other/attachment.txt"), "utf8"), "abc")
})

test("steady-state apply skips rewriting an identical manifest and preserves sidecar hashes", t => {
  const { home, from, store, dir } = setup(t)
  importSidecars({ from, dir, home, store })
  const first = apply({ items: [skill()], store, home, sidecars: dir })
  assert.deepEqual(first.conflicts, [])
  const manifestPath = join(store, ".everyplace-manifest.json")
  const before = statSync(manifestPath)
  const second = apply({ items: [skill()], store, home, sidecars: dir })
  assert.deepEqual([second.written, second.removed, second.conflicts], [[], [], []])
  const after = statSync(manifestPath)
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeMs, before.mtimeMs)
  assert.equal(checkInstallation(store), 0)
})

test("cached ancestor checks still reject leaf symlinks and detect same-size and different-size edits", t => {
  const { root, home, from, store, dir } = setup(t)
  importSidecars({ from, dir, home, store })
  const alpha = { ...skill("alpha body"), id: "alpha", name: "alpha" }
  const beta = { ...skill("beta body!"), id: "beta", name: "beta" }
  const gamma = { ...skill("gamma body"), id: "gamma", name: "gamma" }
  const items = [skill(), alpha, beta, gamma]
  assert.deepEqual(apply({ items, store, home, sidecars: dir }).conflicts, [])

  // Replace beta's leaf SKILL.md with a symlink while alpha already cached `skills/`.
  const target = join(root, "outside.md")
  writeFileSync(target, "outside")
  rmSync(join(store, "skills/beta/SKILL.md"))
  symlinkSync(target, join(store, "skills/beta/SKILL.md"))
  // Replace a sidecar attachment leaf with a symlink while sibling attachments cached parent dirs.
  const logo = join(dir, "pdf/assets/logo.png")
  rmSync(logo)
  symlinkSync(target, logo)
  // Same-size edit on alpha and different-size edit on gamma must both be kept, not overwritten.
  writeFileSync(join(store, "skills/alpha/SKILL.md"), "ALPHA BODY")
  writeFileSync(join(store, "skills/gamma/SKILL.md"), "short")

  const report = apply({ items: [skill(), { ...alpha, body: "alpha v2!!" }, beta, { ...gamma, body: "gamma v2" }], store, home, sidecars: dir })
  assert.equal(report.conflicts.length, 1)
  assert.match(report.conflicts[0], /kept copy of assets\/logo\.png changed/)
  assert.ok(report.kept.includes(join(store, "skills/beta/SKILL.md")))
  assert.ok(report.kept.includes(join(store, "skills/alpha/SKILL.md")))
  assert.ok(report.kept.includes(join(store, "skills/gamma/SKILL.md")))
  assert.equal(readFileSync(target, "utf8"), "outside")
  assert.equal(readFileSync(join(store, "skills/alpha/SKILL.md"), "utf8"), "ALPHA BODY")
  assert.equal(readFileSync(join(store, "skills/gamma/SKILL.md"), "utf8"), "short")
})

function countFsCalls<T>(ops: Array<"readFileSync" | "readlinkSync">, fn: () => T) {
  const counts = Object.fromEntries(ops.map(op => [op, 0])) as Record<string, number>
  const originals = new Map<string, (...args: never[]) => unknown>()
  for (const op of ops) {
    const orig = fs[op]
    originals.set(op, orig)
    ;(fs as unknown as Record<string, unknown>)[op] = function (...args: never[]) {
      counts[op]++
      return (orig as (...a: never[]) => unknown).apply(this, args)
    }
  }
  syncBuiltinESMExports()
  try {
    return { result: fn(), counts }
  } finally {
    for (const [op, orig] of originals) (fs as unknown as Record<string, unknown>)[op] = orig
    syncBuiltinESMExports()
  }
}

test("settled caches skip unchanged reads and link stats while catching every local edit, symlink change and repair", async t => {
  const { root, home, from, store, dir } = setup(t)
  const data = join(store, "..")
  mkdirSync(join(home, ".gemini", "config"), { recursive: true })
  importSidecars({ from, dir, home, store })

  const pubFiles: Record<string, string> = { "scripts/a.mjs": "export const a = 1\n", "scripts/b.mjs": "export const b = 2\n" }
  const plain = Array.from({ length: 25 }, (_, i) => ({
    id: `pl-${i}`, kind: "skill", name: `plain-${i}`, body: `body for plain-${i} v1`, source: "", version: 1, updatedAt: 0,
  }))
  const pub = { id: "pub-0", kind: "skill", name: "pub-skill", body: "published body v1", files: pubFiles, source: "", version: 1, updatedAt: 0 }
  const sc = { ...skill(), source: required() }
  const items: Array<Record<string, unknown>> = [sc, pub, ...plain]
  const config = { server: "https://example.com", workspaceId: "ws_cache", machineId: "mc_cache", token: "tok" }

  assert.deepEqual(apply({ items, store, home, sidecars: dir }).conflicts, [])
  assert.equal(localSkills({ store, data, sidecars: dir }, config, "protect")?.issues, 0)

  await sleep(30)
  // Populate settled caches.
  assert.deepEqual(apply({ items, store, home, sidecars: dir }).conflicts, [])
  assert.equal(localSkills({ store, data, sidecars: dir }, config, "repair")?.issues, 0)

  // 1-skill edit must not re-read the other 24 plain skills, published attachments, sidecar files, or all 81 agent symlinks.
  items[2] = { ...plain[0], body: "body for plain-0 v2!" }
  const editRun = countFsCalls(["readFileSync", "readlinkSync"], () => apply({ items, store, home, sidecars: dir }))
  assert.deepEqual(editRun.result.written, [join(store, "skills/plain-0/SKILL.md")])
  assert.deepEqual(editRun.result.conflicts, [])
  assert.ok(editRun.counts.readFileSync <= 4, `expected <=4 reads on 1-skill edit, got ${editRun.counts.readFileSync}`)
  assert.equal(editRun.counts.readlinkSync, 0, "unchanged agent skill dirs must not re-readlink all symlinks")

  // localSkills("repair") when nothing is missing must read zero snapshot or sidecar files.
  await sleep(30)
  localSkills({ store, data, sidecars: dir }, config, "repair")
  const repairNoop = countFsCalls(["readFileSync"], () => localSkills({ store, data, sidecars: dir }, config, "repair"))
  assert.equal(repairNoop.result?.issues, 0)
  assert.equal(repairNoop.counts.readFileSync, 0)

  // Re-warm after edit so all conflict tests run against warm settled caches.
  apply({ items, store, home, sidecars: dir })

  // 1) Locally edited SKILL.md in store (same-size and different-size) must be kept and not overwritten.
  const plain1File = join(store, "skills/plain-1/SKILL.md")
  writeFileSync(plain1File, "BODY FOR PLAIN-1 V1")
  const plain2File = join(store, "skills/plain-2/SKILL.md")
  writeFileSync(plain2File, "short")
  items[3] = { ...plain[1], body: "body for plain-1 v2" }
  items[4] = { ...plain[2], body: "body for plain-2 v2" }
  const storeEdit = apply({ items, store, home, sidecars: dir })
  assert.ok(storeEdit.kept.includes(plain1File))
  assert.ok(storeEdit.kept.includes(plain2File))
  assert.equal(readFileSync(plain1File, "utf8"), "BODY FOR PLAIN-1 V1")
  assert.equal(readFileSync(plain2File, "utf8"), "short")

  // 2) Locally edited published attachment in store (same-size) must be detected as a conflict.
  const pubFile = join(store, "skills/pub-skill/scripts/a.mjs")
  writeFileSync(pubFile, "export const a = 9\n")
  const pubConflict = apply({ items, store, home, sidecars: dir })
  assert.ok(pubConflict.conflicts.some((c: string) => c.includes("pub-skill")))
  assert.equal(readFileSync(pubFile, "utf8"), "export const a = 9\n")
  writeFileSync(pubFile, "export const a = 1\n")

  // 3) In-place mutation of item.files must still re-validate secrets and not return stale cached entries.
  pubFiles["scripts/a.mjs"] = "export const token = 'ghp_" + "a".repeat(36) + "'\n"
  assert.throws(() => apply({ items, store, home, sidecars: dir }), /private content/)
  pubFiles["scripts/a.mjs"] = "export const a = 1\n"

  // 4) Deleted and repointed symlinks in an agent folder must be detected despite warm linkDirCache.
  const deletedLink = join(home, ".claude/skills/plain-3")
  const repointedLink = join(home, ".claude/skills/plain-4")
  const foreign = join(root, "foreign-skill")
  mkdirSync(foreign, { recursive: true })
  rmSync(deletedLink)
  rmSync(repointedLink)
  symlinkSync(foreign, repointedLink)
  const linkReport = apply({ items, store, home, sidecars: dir })
  assert.ok(linkReport.linked.includes(deletedLink))
  assert.ok(linkReport.kept.includes(repointedLink))
  assert.equal(lstatSync(deletedLink).isSymbolicLink(), true)

  // 5) Modified sidecar file (same-size) must be detected as a conflict.
  const sidecarScript = join(dir, "pdf/scripts/fill.sh")
  const originalScript = readFileSync(sidecarScript)
  writeFileSync(sidecarScript, Buffer.from(originalScript.toString("utf8").replace("pwned", "owned")))
  assert.ok(apply({ items, store, home, sidecars: dir }).conflicts.some((c: string) => c.includes("scripts/fill.sh")))
  writeFileSync(sidecarScript, originalScript)

  // 6) Deleted sidecar file must be repaired by localSkills("repair"), while a local edit blocks repair.
  const sidecarLogo = join(dir, "pdf/assets/logo.png")
  rmSync(sidecarLogo)
  assert.equal(localSkills({ store, data, sidecars: dir }, config, "repair")?.issues, 0)
  assert.deepEqual(readFileSync(sidecarLogo), PNG)
  writeFileSync(sidecarScript, "local edit")
  rmSync(sidecarLogo)
  assert.equal(localSkills({ store, data, sidecars: dir }, config, "repair")?.issues, 1)
  assert.equal(existsSync(sidecarLogo), false)
  writeFileSync(sidecarScript, originalScript)
  assert.equal(localSkills({ store, data, sidecars: dir }, config, "repair")?.issues, 0)
  assert.deepEqual(readFileSync(sidecarLogo), PNG)

  // 7) Adding a new skill, removing a skill, and toggling disabledAgents must update links and manifest cleanly.
  const added = { id: "pl-new", kind: "skill", name: "plain-new", body: "new skill", source: "", version: 1, updatedAt: 0 }
  const toggled = { ...plain[5], disabledAgents: ["claude"] }
  const nextItems = [sc, pub, ...plain.slice(0, 5), toggled, ...plain.slice(6, 24), added]
  const toggleReport = apply({ items: nextItems, store, home, sidecars: dir })
  assert.ok(toggleReport.linked.includes(join(home, ".claude/skills/plain-new")))
  assert.ok(!existsSync(join(home, ".claude/skills/plain-24")))
  assert.ok(!existsSync(join(home, ".claude/skills/plain-5")))
  assert.ok(existsSync(join(home, ".agents/skills/plain-5")))
  const manifest = JSON.parse(readFileSync(join(store, ".everyplace-manifest.json"), "utf8"))
  assert.ok(manifest.files && manifest.links && manifest.modes && manifest.sidecarRequirements && Array.isArray(manifest.pendingSidecars) && manifest.global)
  // Re-enable plain-5 on claude.
  nextItems[7] = plain[5]
  assert.ok(apply({ items: nextItems, store, home, sidecars: dir }).linked.includes(join(home, ".claude/skills/plain-5")))
})

test("sendPrivateFiles rejects RSA and PKCS8 private keys, transfers large binary/text intact, and enforces the 64 MiB limit", async t => {
  const { home, from, store, dir } = setup(t)
  const config = { server: "https://everyplace.dev", workspaceId: "ws_priv", machineId: "mc_src", token: "tok" }
  const workspace = hash(JSON.stringify([pairingOrigin(config.server), config.workspaceId]))

  const addSkill = (name: string, files: Record<string, Buffer | string>, body = `body for ${name}`) => {
    const root = join(from, name)
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, "SKILL.md"), body)
    const rels: string[] = []
    for (const [rel, content] of Object.entries(files)) {
      const target = join(root, rel)
      mkdirSync(join(target, ".."), { recursive: true })
      writeFileSync(target, content)
      rels.push(rel)
    }
    return { name, body, rels }
  }

  const rsa = addSkill("with-rsa", { "notes.txt": "prefix\n-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----\n" })
  const pkcs8 = addSkill("with-pkcs8", { "notes.txt": "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n" })
  const pubOnly = addSkill("pub-ok", {
    "pub.txt": "-----BEGIN PUBLIC KEY-----\nMIIBIjAN\n-----END PUBLIC KEY-----\n",
    "reversed.txt": "PRIVATE KEY----- then -----BEGIN \n",
  })
  const bigBin = Buffer.alloc(2 * 1024 * 1024)
  for (let i = 0; i < bigBin.length; i++) bigBin[i] = (i * 31 + 7) & 0xff
  const bigText = "line-of-text-café-🚀\n".repeat(100_000)
  const large = addSkill("large-mix", { "data.bin": bigBin, "corpus.txt": bigText })

  const all = [rsa, pkcs8, pubOnly, large]
  importSidecars({ from, dir, home, store })
  apply({
    items: all.map(s => ({ ...skill(s.body), id: s.name, name: s.name, source: required(s.rels) })),
    store,
    home,
    sidecars: dir,
  })

  const runSend = async (skills: Array<{ name: string, body: string, rels: string[] }>) => {
    const input = new PassThrough()
    const chunks: Buffer[] = []
    const output = new PassThrough()
    output.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    input.end(JSON.stringify({
      workspace,
      skills: skills.map(s => ({ name: s.name, body: hash(s.body), digest: attachmentDigest(s.rels) })),
    }))
    const code = await sendPrivateFiles({ store, sidecars: dir }, config, config.workspaceId, input, output)
    assert.equal(code, 0)
    return Buffer.concat(chunks).toString("utf8")
  }

  const raw = await runSend(all)
  const parsed = JSON.parse(raw)
  assert.equal(parsed.workspace, workspace)
  assert.deepEqual(parsed.folders.map((f: { name: string }) => f.name), ["pub-ok", "large-mix"])
  // Verify exact byte-for-byte JSON equivalence with standard JSON.stringify.
  assert.equal(raw, JSON.stringify(parsed))
  const largeFolder = parsed.folders[1]
  const byPath = new Map<string, string>(largeFolder.files.map(([p, d]: [string, string]) => [p, d]))
  assert.deepEqual(Buffer.from(byPath.get("data.bin") ?? "", "base64"), bigBin)
  assert.equal(Buffer.from(byPath.get("corpus.txt") ?? "", "base64").toString("utf8"), bigText)

  // Exact 64 MiB - 1024 byte limit enforcement across multiple folders.
  const limit = 64 * 1024 * 1024 - 1024
  const chunkA = Buffer.alloc(36 * 1024 * 1024, 0x41) // 48 MiB base64
  const fitA = addSkill("cap-a", { "a.bin": chunkA })
  const chunkB = Buffer.alloc(12 * 1024 * 1024, 0x42) // 16 MiB base64 -> pushes total just over 64 MiB - 1024
  const overB = addSkill("cap-over", { "b.bin": chunkB })
  const tiny = addSkill("cap-tiny", { "ok.txt": "fits-under-limit" })
  const capSkills = [fitA, overB, tiny]
  importSidecars({ from, dir, home, store })
  apply({
    items: capSkills.map(s => ({ ...skill(s.body), id: s.name, name: s.name, source: required(s.rels) })),
    store,
    home,
    sidecars: dir,
  })
  const capRaw = await runSend(capSkills)
  const capParsed = JSON.parse(capRaw)
  assert.deepEqual(capParsed.folders.map((f: { name: string }) => f.name), ["cap-a", "cap-tiny"])
  const totalSerializedFolders = capParsed.folders.reduce((sum: number, f: unknown) => sum + JSON.stringify(f).length + 1, 0)
  assert.ok(totalSerializedFolders <= limit, `expected folders (${totalSerializedFolders}) <= ${limit}`)
  assert.equal(capRaw, JSON.stringify(capParsed))
})
