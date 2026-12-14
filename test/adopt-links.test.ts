import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply, describe, detach, restoreAdopted, skillCounts } from "../cli/src/apply.mjs"

const item = (name: string, extra = {}) => ({ id: name, kind: "skill", name, body: name, source: "", version: 1, updatedAt: 0, ...extra })
const temp = (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return { home, store: join(home, "store"), adoptedFile: join(home, "data", "adopted-links.json") }
}

test("adopt replaces a link into the named folder only, then unpair restores it", (t) => {
  const { home, store, adoptedFile } = temp(t)
  const managed = join(home, "managed")
  const elsewhere = join(home, "elsewhere")
  for (const dir of ["managed/a", "managed/c", "elsewhere/b"]) mkdirSync(join(home, dir), { recursive: true })
  const skills = join(home, ".claude", "skills")
  mkdirSync(join(skills, "d"), { recursive: true })
  writeFileSync(join(skills, "synced"), "")
  for (const dir of [join(elsewhere, "b"), join(skills, "d")]) writeFileSync(join(dir, "SKILL.md"), "local")
  symlinkSync(join(managed, "a"), join(skills, "a"))
  symlinkSync(join(elsewhere, "b"), join(skills, "b"))
  symlinkSync("../../managed/c", join(skills, "c"))
  const items = ["a", "b", "c", "d"].map(name => item(name))
  const report = apply({ items, store, home, adopt: [managed], adoptedFile })
  assert.equal(readlinkSync(join(skills, "a")), join(store, "skills", "a"))
  assert.equal(readlinkSync(join(skills, "c")), join(store, "skills", "c"))
  assert.equal(readlinkSync(join(skills, "b")), join(elsewhere, "b"))
  assert.ok(lstatSync(join(skills, "d")).isDirectory())
  assert.ok(report.kept.includes(join(skills, "b")) && report.kept.includes(join(skills, "d")))
  assert.deepEqual(report.adopted, [[join(skills, "a"), join(managed, "a")], [join(skills, "c"), "../../managed/c"]])
  assert.match(describe(report, store, home).join("\n"), /adopted ~\/\.claude\/skills\/a \(was .*managed\/a\)/)
  assert.deepEqual(skillCounts(store, home).find((row: { agent: string }) => row.agent === "claude"), { agent: "claude", dir: "~/.claude/skills", mine: 2, elsewhere: 2 })

  // A second sync keeps the record and changes nothing.
  assert.deepEqual(apply({ items, store, home, adopt: [managed], adoptedFile }).adopted, [])

  rmSync(join(skills, "a"))
  rmSync(join(skills, "c"))
  writeFileSync(join(skills, "a"), "taken since")
  assert.equal(skillCounts(store, home).find((row: { agent: string }) => row.agent === "claude").mine, 0)
  restoreAdopted(adoptedFile, () => {})
  assert.equal(readlinkSync(join(skills, "c")), "../../managed/c")
  assert.ok(lstatSync(join(skills, "a")).isFile())
  assert.ok(!existsSync(adoptedFile))
})

test("without adopt-links-from a foreign link is kept", (t) => {
  const { home, store, adoptedFile } = temp(t)
  mkdirSync(join(home, "managed", "a"), { recursive: true })
  mkdirSync(join(home, ".claude", "skills"), { recursive: true })
  symlinkSync(join(home, "managed", "a"), join(home, ".claude", "skills", "a"))
  const report = apply({ items: [item("a")], store, home, adoptedFile })
  assert.deepEqual(report.kept, [join(home, ".claude", "skills", "a")])
  assert.ok(!existsSync(adoptedFile))
})

test("antigravity is linked only where ~/.gemini exists and follows the codex setting", (t) => {
  const { home, store } = temp(t)
  apply({ items: [item("notes")], store, home })
  assert.ok(!existsSync(join(home, ".gemini")))
  mkdirSync(join(home, ".gemini"))
  const link = join(home, ".gemini", "config", "skills", "notes")
  apply({ items: [item("notes", { disabledAgents: ["claude"] })], store, home })
  assert.ok(lstatSync(link).isSymbolicLink())
  apply({ items: [item("notes", { disabledAgents: ["codex"] })], store, home })
  assert.ok(!existsSync(link))
})

test("adopting links on the real home keeps user text, leaves a symlinked global file alone and unpair undoes both", (t) => {
  const { home, store, adoptedFile } = temp(t)
  const managed = join(home, "managed")
  mkdirSync(join(managed, "a"), { recursive: true })
  mkdirSync(join(home, ".claude", "skills"), { recursive: true })
  mkdirSync(join(home, ".codex"), { recursive: true })
  mkdirSync(join(home, ".gemini", "config"), { recursive: true })
  symlinkSync(join(managed, "a"), join(home, ".claude", "skills", "a"))
  const claude = join(home, ".claude", "CLAUDE.md")
  const codex = join(home, ".codex", "AGENTS.md")
  const gemini = join(home, ".gemini", "GEMINI.md")
  writeFileSync(claude, "my own rules\n")
  writeFileSync(join(home, "dotfiles-agents.md"), "from dotfiles\n")
  symlinkSync(join(home, "dotfiles-agents.md"), codex)
  const items = [item("a"), { id: "i", kind: "instruction", name: "i", body: "be brief", source: "", version: 1, updatedAt: 0 }]
  const report = apply({ items, store, home, adopt: [managed], adoptedFile })

  assert.match(readFileSync(claude, "utf8"), /^my own rules\n\n<!-- everyplace:begin[^\n]*-->\nbe brief\n<!-- everyplace:end -->\n$/)
  assert.ok(lstatSync(codex).isSymbolicLink())
  assert.equal(readFileSync(join(home, "dotfiles-agents.md"), "utf8"), "from dotfiles\n")
  assert.deepEqual(report.held.map((entry: { path: string }) => entry.path), [codex])
  assert.match(readFileSync(gemini, "utf8"), /be brief/)
  // Antigravity's skills and instructions share ~/.gemini but not a file.
  assert.ok(existsSync(join(home, ".gemini", "config", "skills", "a")))
  assert.equal(readlinkSync(join(home, ".claude", "skills", "a")), join(store, "skills", "a"))
  const rows = skillCounts(store, home)
  assert.deepEqual(rows.map((row: { agent: string, mine: number, elsewhere: number }) => [row.agent, row.mine, row.elsewhere]), [["claude", 1, 0], ["codex", 1, 0], ["antigravity", 1, 0]])

  detach(store, home)
  restoreAdopted(adoptedFile, () => {})
  assert.equal(readFileSync(claude, "utf8"), "my own rules\n")
  assert.ok(lstatSync(codex).isSymbolicLink())
  assert.ok(!existsSync(gemini))
  assert.equal(readlinkSync(join(home, ".claude", "skills", "a")), join(managed, "a"))
  assert.ok(!existsSync(join(home, ".gemini", "config", "skills", "a")))
})
