import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply, detach } from "../cli/src/apply.mjs"

const instruction = (body: string) => ({ kind: "instruction", name: "AGENTS.md", body })
const skill = (name: string, body: string) => ({ kind: "skill", name, body, files: { "notes.md": `Notes of ${body}` } })

/** A home with Claude Code, and runs that end like a power cut right before the file or link `stop` names is put in place. */
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "save-progress-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, ".claude"))
  const store = join(home, ".everyplace")
  const sync = (items: object[]) => apply({ home, store, items })
  const cut = (stop: (path: string) => boolean, work: () => void) => {
    const real = { renameSync: fs.renameSync, rmSync: fs.rmSync, symlinkSync: fs.symlinkSync }
    let dead = false
    const alive = (path?: unknown) => {
      dead ||= path !== undefined && stop(String(path))
      if (dead) throw new Error("cut")
    }
    Object.assign(fs, {
      renameSync: (from: string, to: string) => { alive(to); real.renameSync(from, to) },
      rmSync: (...args: Parameters<typeof rmSync>) => { alive(); real.rmSync(...args) },
      symlinkSync: (target: string, link: string, type: "dir") => { alive(link); real.symlinkSync(target, link, type) },
    })
    syncBuiltinESMExports()
    try { assert.throws(work, /cut/) } finally { Object.assign(fs, real); syncBuiltinESMExports() }
  }
  return { home, store, sync, cut, claude: join(home, ".claude", "CLAUDE.md"), links: join(home, ".claude", "skills"), manifest: join(store, ".everyplace-manifest.json") }
}

test("the next sync updates what a sync wrote before it was cut short", (t) => {
  const { store, sync, cut, claude, links } = setup(t)
  sync([skill("pdf", "One."), instruction("One.")])
  cut(path => path === join(links, "web"), () => sync([skill("pdf", "Two."), skill("web", "Two."), instruction("Two.")]))
  const report = sync([skill("pdf", "Three."), instruction("Three.")])
  assert.deepEqual([report.kept, report.conflicts, report.held], [[], [], []])
  assert.equal(readFileSync(join(store, "skills/pdf/SKILL.md"), "utf8"), "Three.")
  assert.match(readFileSync(claude, "utf8"), /Three\./)
  assert.equal(existsSync(join(store, "skills/web")), false)
})

test("unpair takes out what a first sync left when it was cut short", (t) => {
  const { store, sync, cut, claude, links } = setup(t)
  writeFileSync(claude, "Mine.\n")
  cut(path => path === join(links, "web"), () => sync([skill("pdf", "One."), skill("web", "One."), instruction("One.")]))
  detach(store)
  assert.equal(readFileSync(claude, "utf8"), "Mine.\n")
  assert.deepEqual(readdirSync(links), [])
})

test("a sync after an unpair cut short puts back what it took out, and not what the user did", (t) => {
  const { home, store, sync, cut, claude } = setup(t)
  const [codex, gemini] = [join(home, ".codex", "AGENTS.md"), join(home, ".gemini", "GEMINI.md")]
  mkdirSync(join(home, ".codex"))
  mkdirSync(join(home, ".gemini"))
  for (const file of [claude, codex, gemini]) writeFileSync(file, "Mine.\n")
  sync([instruction("One.")])
  writeFileSync(claude, "Mine.\n")
  cut(path => path === gemini, () => detach(store))
  assert.equal(readFileSync(codex, "utf8"), "Mine.\n")
  sync([instruction("Two.")])
  assert.match(readFileSync(codex, "utf8"), /Two\./)
  assert.match(readFileSync(gemini, "utf8"), /Two\./)
  assert.equal(readFileSync(claude, "utf8"), "Mine.\n")
})
