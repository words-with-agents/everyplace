import assert from "node:assert/strict"
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test, type TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
// @ts-expect-error plain JavaScript package
import { apply, detach } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

const instruction = (body: string) => ({ kind: "instruction", name: "AGENTS.md", body })
const skill = (name: string, body: string) => ({ kind: "skill", name, body, files: { "notes.md": `Notes of ${body}` } })

/** A home with Claude Code, and a sync whose disk stops taking changes once `stop` says so for a file it is about to put in place. */
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "interrupted-sync-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, ".claude"))
  const store = join(home, ".everyplace")
  const claude = join(home, ".claude", "CLAUDE.md")
  const manifest = join(store, ".everyplace-manifest.json")
  const sync = (items: object[], project?: string) => apply({ home, store, items, project })
  const withDisk = (changes: Partial<typeof fs>, work: () => void) => {
    const real = Object.fromEntries(Object.keys(changes).map(name => [name, fs[name as keyof typeof fs]]))
    Object.assign(fs, changes)
    syncBuiltinESMExports()
    try { work() } finally { Object.assign(fs, real); syncBuiltinESMExports() }
  }
  const cut = (stop: (file: string) => boolean, items: object[], project?: string) => {
    const { renameSync, rmSync: remove, symlinkSync } = fs
    let dead = false
    const alive = () => { if (dead) throw new Error("cut") }
    withDisk({
      renameSync: (from, to) => { dead ||= stop(String(to)); alive(); renameSync(from, to) },
      rmSync: (...args) => { alive(); remove(...args) },
      symlinkSync: (...args) => { alive(); symlinkSync(...args) },
    }, () => assert.throws(() => sync(items, project), { message: "cut" }))
  }
  /** The manifest a run saves after its last change, not the one it saves before its first. */
  const lastSave = () => {
    let changing = false
    return (file: string) => {
      changing ||= !file.endsWith("manifest.json")
      return changing && file.endsWith("manifest.json")
    }
  }
  /** No new file fits, and what is there can still be removed. */
  const full = (work: () => void) => {
    const { openSync } = fs
    withDisk({ openSync: (path, flags, ...rest) => {
      if (flags === "wx") throw Object.assign(new Error("no space left"), { code: "ENOSPC" })
      return openSync(path, flags, ...rest)
    } }, work)
  }
  /** Runs `person` once, right after `work` has put one of `files` in place. */
  const meanwhile = (files: string[], person: () => void, work: () => void) => {
    const { renameSync } = fs
    let done = false
    withDisk({ renameSync: (from, to) => {
      renameSync(from, to)
      if (done || !files.includes(String(to))) return
      done = true
      person()
    } }, work)
    assert.ok(done)
  }
  const temporary = () => [store, join(home, ".claude")].flatMap(dir => readdirSync(dir, { recursive: true }).map(String)).filter(name => /^\.everyplace-([0-9a-f]{8}-|manifest$)/.test(basename(name)))
  const clean = (report: { kept: string[], conflicts: string[], held: object[] }) => {
    assert.deepEqual([report.kept, report.conflicts, report.held], [[], [], []])
    assert.deepEqual(temporary(), [])
    assert.equal(JSON.parse(readFileSync(manifest, "utf8")).pending, undefined)
  }
  return { home, store, claude, manifest, sync, cut, lastSave, full, meanwhile, temporary, clean }
}

test("a sync cut short before it ends leaves nothing that later looks like the user's", (t) => {
  const { home, store, claude, sync, cut, lastSave, temporary, clean } = setup(t)
  const link = join(home, ".claude", "skills", "pdf")
  writeFileSync(claude, "Mine.\n")
  cut(file => file === claude, [skill("pdf", "One."), instruction("One.")])
  assert.equal(readFileSync(claude, "utf8"), "Mine.\n")
  assert.ok(temporary().length)

  cut(lastSave(), [skill("pdf", "One."), instruction("One.")])
  assert.match(readFileSync(claude, "utf8"), /One\./)
  assert.ok(existsSync(link))

  clean(sync([skill("pdf", "Two."), instruction("Two.")]))
  assert.match(readFileSync(claude, "utf8"), /Two\./)

  cut(lastSave(), [])
  assert.equal(readFileSync(claude, "utf8"), "Mine.\n")
  clean(sync([instruction("Two.")]))
  assert.match(readFileSync(claude, "utf8"), /Two\./)

  cut(lastSave(), [skill("pdf", "Three."), instruction("Three.")])
  detach(store)
  assert.equal(readFileSync(claude, "utf8"), "Mine.\n")
  assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined)
  assert.deepEqual(temporary(), [])
})

test("200 skills cut after the 120th note what they write once", (t) => {
  const { store, manifest, sync, cut, clean } = setup(t)
  const items = (body: string) => Array.from({ length: 200 }, (_, i) => skill(`skill-${i}`, `${body} ${i}`))
  const notes: string[] = []
  cut((file) => {
    if (file !== manifest) notes.push(readFileSync(manifest, "utf8"))
    return file.includes("/skill-120/")
  }, items("One"))
  assert.equal(new Set(notes).size, 1)
  const { size } = statSync(manifest)
  assert.equal(readdirSync(join(store, "skills")).length, 121)

  clean(sync(items("Two")))
  assert.equal(readFileSync(join(store, "skills/skill-7/notes.md"), "utf8"), "Notes of Two 7")
  assert.ok(size < statSync(manifest).size * 1.1)
})

test("a second cut keeps what the first one had written", (t) => {
  const { store, claude, sync, cut, clean } = setup(t)
  cut(file => file.includes("/b/"), [skill("a", "One."), skill("b", "One."), instruction("One.")])
  cut(file => file.includes("/c/"), [skill("c", "Two."), skill("a", "One.")])
  cut(file => file.endsWith("connections.json"), [instruction("Three.")])
  clean(sync([skill("a", "Four."), instruction("Four.")]))
  assert.equal(readFileSync(join(store, "skills/a/SKILL.md"), "utf8"), "Four.")
  assert.match(readFileSync(claude, "utf8"), /Four\./)
})

test("the links of a project outlive a cut", (t) => {
  const { home, sync, cut, lastSave, clean } = setup(t)
  const project = join(home, "project")
  mkdirSync(project)
  cut(lastSave(), [instruction("One.")], project)
  assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "One.")
  clean(sync([], project))
  assert.deepEqual(readdirSync(project), [])
})

test("what the person links elsewhere after a cut is theirs", (t) => {
  const { home, store, sync, cut, lastSave, clean } = setup(t)
  const project = join(home, "project")
  mkdirSync(project)
  const items = [{ kind: "script", name: "backup", body: "One." }, instruction("One.")]
  cut(lastSave(), items, project)
  renameSync(join(store, "scripts"), join(home, "scripts"))
  symlinkSync(join(home, "scripts"), join(store, "scripts"))
  rmSync(join(project, "AGENTS.md"))
  symlinkSync(join(home, "mine.md"), join(project, "AGENTS.md"))
  const report = sync(items.slice(1), project)
  clean(report)
  assert.deepEqual(report.local, [join(project, "AGENTS.md")])
})

test("an agent whose file can't be read doesn't stop the others", (t) => {
  const { home, claude, sync } = setup(t)
  writeFileSync(join(home, ".codex"), "Not a folder.")
  assert.equal(sync([instruction("One.")]).held.length, 1)
  assert.match(readFileSync(claude, "utf8"), /One\./)
})

test("a skill is installed whole when the person edits one of its files meanwhile", (t) => {
  const { store, claude, sync, meanwhile } = setup(t)
  const items = (body: string) => [{ ...skill("pdf", body), files: { "notes.md": `Notes of ${body}`, "tool.sh": `echo ${body}` } }, instruction(body)]
  const at = (name: string) => join(store, "skills/pdf", name)
  sync(items("One."))
  meanwhile([claude], () => writeFileSync(at("notes.md"), "Mine."), () => sync(items("Two.")))
  assert.equal(readFileSync(at("SKILL.md"), "utf8"), "Two.")
  assert.equal(readFileSync(at("tool.sh"), "utf8"), "echo Two.")
  assert.equal(readFileSync(at("notes.md"), "utf8"), "Mine.")
})

test("a skill the person brings while a sync saves its notes stays theirs", (t) => {
  const { home, store, manifest, sync, meanwhile } = setup(t)
  const skills = join(home, ".claude", "skills")
  const elsewhere = join(home, "elsewhere")
  mkdirSync(join(elsewhere, "pdf"), { recursive: true })
  sync([skill("pdf", "One.")])
  rmSync(join(skills, "pdf"))
  meanwhile([manifest, join(store, ".everyplace-intent.json")], () => {
    rmSync(skills, { recursive: true })
    symlinkSync(elsewhere, skills)
  }, () => assert.deepEqual(sync([skill("pdf", "One.")]).kept, [join(skills, "pdf")]))
  assert.ok(lstatSync(join(elsewhere, "pdf")).isDirectory())
})

test("a skill the sync left alone isn't in its notes", (t) => {
  const { store, sync, cut, lastSave } = setup(t)
  const mine = join(store, "skills/pdf")
  const pdf = skill("pdf", "Same.")
  mkdirSync(mine, { recursive: true })
  writeFileSync(join(mine, "SKILL.md"), "Same.")
  writeFileSync(join(mine, "private.md"), "Mine.")
  assert.equal(sync([pdf]).conflicts.length, 1)
  cut(lastSave(), [pdf, instruction("One.")])
  sync([instruction("One.")])
  assert.deepEqual(readdirSync(mine).sort(), ["SKILL.md", "private.md"])
})

test("a block with a note of the person in its first line isn't in the notes", (t) => {
  const { store, claude, sync, cut, lastSave } = setup(t)
  sync([instruction("One.")])
  const edited = readFileSync(claude, "utf8").replace("everyplace:begin", "everyplace:begin my own note")
  writeFileSync(claude, edited)
  assert.equal(sync([instruction("One.")]).held.length, 1)
  cut(lastSave(), [instruction("One."), skill("pdf", "One.")])
  detach(store)
  assert.equal(readFileSync(claude, "utf8"), edited)
})

test("a block the person took out stays out after an unpair that was cut short", (t) => {
  const { store, claude, sync } = setup(t)
  sync([instruction("One.")])
  writeFileSync(claude, "Mine.\n")
  sync([instruction("One.")])
  detach(store)
  sync([instruction("Two.")])
  assert.equal(readFileSync(claude, "utf8"), "Mine.\n")
})

test("a file of the person with a name like Everyplace's temporary ones stays", (t) => {
  const { store, sync } = setup(t)
  mkdirSync(store)
  const mine = join(store, ".everyplace-next")
  writeFileSync(mine, "Mine.")
  sync([skill("pdf", "One.")])
  sync([])
  assert.equal(readFileSync(mine, "utf8"), "Mine.")
})

test("a full disk doesn't stop a removal", (t) => {
  const { home, store, claude, sync, full, clean } = setup(t)
  const link = join(home, ".claude", "skills", "pdf")
  const all = [skill("pdf", "One."), instruction("One.")]
  sync(all)
  full(() => assert.throws(() => sync([]), { code: "ENOSPC" }))
  assert.equal(existsSync(join(store, "skills/pdf/SKILL.md")), false)
  assert.equal(existsSync(claude), false)
  clean(sync([]))

  sync(all)
  full(() => detach(store))
  assert.equal(existsSync(claude), false)
  assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined)
})

test("a sync that keeps failing keeps one note", (t) => {
  const { manifest, sync, cut, lastSave, clean } = setup(t)
  cut(lastSave(), [skill("pdf", "One."), instruction("One.")])
  const sizes = Array.from({ length: 20 }, () => {
    cut(file => file === manifest, [skill("pdf", "One."), instruction("One.")])
    return statSync(manifest).size
  })
  assert.equal(new Set(sizes).size, 1)
  clean(sync([skill("pdf", "Two."), instruction("Two.")]))
})

test("unpair waits for a sync that is still writing and then checks the pairing again", async (t) => {
  const { home } = setup(t)
  const data = join(home, "data")
  const config = join(data, "config.json")
  const store = join(data, "workspace")
  const claude = join(home, ".claude", "CLAUDE.md")
  const paired = (token: string) => writeFileSync(config, JSON.stringify({ server: "https://example.test", token }))
  let told = 0
  t.mock.method(globalThis, "fetch", async () => {
    told++
    return Response.json({})
  })
  const unpair = () => main(["unpair"], { env: { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data, PATH: "" }, log: () => {} })
  mkdirSync(data)
  apply({ home, store, items: [instruction("One.")] })
  /** Runs `unpair` against a sync that holds the lock until `meanwhile` is done. */
  const during = async (meanwhile: () => void) => {
    told = 0
    const db = new DatabaseSync(join(data, "sync-revision.db"))
    db.exec("BEGIN IMMEDIATE")
    try {
      const done = unpair().then(() => "done", (error: Error) => error.message)
      while (!told) await sleep(5)
      assert.equal(await Promise.race([done, sleep(300)]), undefined)
      assert.match(readFileSync(claude, "utf8"), /One\./)
      meanwhile()
      db.exec("COMMIT")
      return await done
    } finally {
      db.close()
    }
  }

  paired("first")
  assert.match(await during(() => paired("second")), /Pairing changed/)
  assert.match(readFileSync(claude, "utf8"), /One\./)
  assert.ok(existsSync(store))

  assert.equal(await during(() => {}), "done")
  for (const path of [claude, store, config]) assert.equal(existsSync(path), false)
})
