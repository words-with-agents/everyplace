import assert from "node:assert/strict"
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply, checkInstallation, detach } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { createFile, unfinishedWrites } from "../cli/src/files.mjs"
// @ts-expect-error plain JavaScript package
import { importSidecars } from "../cli/src/sidecars.mjs"
// @ts-expect-error plain JavaScript package
import { teleproxyService } from "../cli/src/teleproxy-service.mjs"
import { diskFull } from "./disk-full.ts"

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-writes-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("a full disk leaves no half of the service settings for the next install to keep", (t) => {
  const home = folder(t)
  const install = () => teleproxyService("install", { poolDir: join(home, "accounts") }, {
    where: { home }, env: { PATH: "/usr/bin" }, log() {}, platform: "linux", execPath: "/n/node", run: () => ({ status: 0, stdout: "", stderr: "" }),
  })
  const settings = join(home, ".config", "everyplace", "teleproxy-pool.env")
  const restore = diskFull(t)
  assert.throws(install, { code: "ENOSPC" })
  assert.equal(existsSync(settings), false)
  restore()
  install()
  assert.match(readFileSync(settings, "utf8"), /TELEPROXY_CLIENT_TOKEN=[a-f0-9]{64}\n/)
  assert.equal(statSync(settings).mode & 0o777, 0o600)
})

test("creating a file never replaces one that appeared first", (t) => {
  const dir = folder(t)
  const file = join(dir, "notes.txt")
  writeFileSync(file, "mine")
  assert.throws(() => createFile(file, "theirs"), { code: "EEXIST" })
  assert.equal(readFileSync(file, "utf8"), "mine")
  assert.deepEqual(readdirSync(dir), ["notes.txt"])
})

const LEFTOVER = ".everyplace-3f2a9c1e-7b4d-4e8a-9c15-0d6e2f8a1b47"

/** A computer with Claude Code and one synced skill, as a power cut left it: a temporary file in the skill and in Claude's folder. */
function afterPowerCut(t: TestContext) {
  const home = folder(t)
  mkdirSync(join(home, ".claude"))
  const data = join(home, "data")
  const store = join(data, "workspace")
  const sync = (body: string) => apply({ home, store, items: [{ kind: "skill", name: "backup", body }, { kind: "instruction", name: "AGENTS.md", body: "Run tests with fj." }] })
  sync("First version.")
  const skill = join(store, "skills", "backup")
  writeFileSync(join(skill, LEFTOVER), "Second ver")
  writeFileSync(join(home, ".claude", LEFTOVER), "half")
  return { home, data, skill, sync }
}

test("the sync after a power cut removes the half-written files", (t) => {
  const { home, data, skill, sync } = afterPowerCut(t)
  // A full disk cut the first line short.
  writeFileSync(unfinishedWrites(data), `"/gone/fol\n${JSON.stringify(join(skill, LEFTOVER))}\n\n${JSON.stringify(join(home, ".claude", LEFTOVER))}\n`)

  assert.deepEqual(sync("Second version.").conflicts, [])
  assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), "Second version.")
  assert.deepEqual(readdirSync(skill), ["SKILL.md"])
  assert.deepEqual(readdirSync(join(home, ".claude")).filter(name => name.startsWith(".everyplace-")), [])
  assert.equal(existsSync(unfinishedWrites(data)), false)
})

test("a file with a temporary name stays when no sync was cut short there", (t) => {
  const { home, data, skill, sync } = afterPowerCut(t)
  writeFileSync(unfinishedWrites(data), `${JSON.stringify(join(home, ".claude", LEFTOVER))}\n"${skill}`)

  const other = join(home, ".claude", LEFTOVER.replace("3f2a", "1234"))
  writeFileSync(other, "another writer")
  sync("Second version.")
  assert.equal(readFileSync(other, "utf8"), "another writer")
  assert.equal(readFileSync(join(skill, LEFTOVER), "utf8"), "Second ver")
  assert.equal(existsSync(join(home, ".claude", LEFTOVER)), false)
})

test("a sync records each path before creating a temporary file, and forgets them when it ends", (t) => {
  const home = folder(t)
  mkdirSync(join(home, ".claude"))
  const data = join(home, "data")
  const open = fs.openSync
  const opened: string[] = []
  t.mock.method(fs, "openSync", (path: fs.PathLike, ...rest: [fs.OpenMode?, fs.Mode?]) => {
    if (typeof path === "string" && basename(path).startsWith(".everyplace-")) {
      opened.push(dirname(path))
      assert.ok(readFileSync(unfinishedWrites(data), "utf8").split("\n").includes(JSON.stringify(path)), `${dirname(path)} is not listed`)
    }
    return open(path, ...rest)
  })
  syncBuiltinESMExports()
  t.after(() => syncBuiltinESMExports())

  apply({ home, store: join(data, "workspace"), items: [{ kind: "skill", name: "backup", body: "First version." }, { kind: "instruction", name: "AGENTS.md", body: "Run tests with fj." }] })
  assert.ok(opened.includes(join(home, ".claude")) && opened.includes(join(data, "workspace", "skills", "backup")))
  assert.equal(existsSync(unfinishedWrites(data)), false)
})

type Step = { call: "flush" | "rename" | "remove" | "link", path: string }

/** Reports each step that has to survive a power cut before it happens. Flushes are not passed on: the tests only need to know when they run. */
function watchDisk(t: TestContext, before: (step: Step) => void) {
  const { openSync, renameSync, rmSync: remove, symlinkSync } = fs
  const opened = new Map<number, string>()
  const mocks = [
    t.mock.method(fs, "openSync", (path: fs.PathLike, ...rest: [fs.OpenMode?, fs.Mode?]) => {
      const fd = openSync(path, ...rest)
      opened.set(fd, resolve(String(path)))
      return fd
    }),
    t.mock.method(fs, "fsyncSync", (fd: number) => before({ call: "flush", path: opened.get(fd) ?? "" })),
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      before({ call: "rename", path: String(to) })
      renameSync(from, to)
    }),
    t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
      before({ call: "remove", path: String(path) })
      remove(path, options)
    }),
    t.mock.method(fs, "symlinkSync", (target: fs.PathLike, path: fs.PathLike, type?: fs.symlink.Type) => {
      before({ call: "link", path: String(path) })
      symlinkSync(target, path, type)
    }),
  ]
  syncBuiltinESMExports()
  const restore = () => {
    for (const mock of mocks) mock.mock.restore()
    syncBuiltinESMExports()
  }
  t.after(restore)
  return restore
}

const rules = (count: number, version: number) => Array.from({ length: count }, (_, i) => ({ id: `rule-${i}`, kind: "instruction", name: `rule-${i}.md`, body: `Rule ${i}, version ${version}${"!".repeat(version)}` }))

test("100 instructions share one checkpoint and one folder flush", (t) => {
  const home = folder(t)
  const store = join(home, "data", "workspace")
  const instructions = join(store, "instructions")
  const manifest = join(store, ".everyplace-manifest.json")
  const steps: Step[] = []
  const restore = watchDisk(t, step => steps.push(step))
  const sync = (items: ReturnType<typeof rules>) => {
    steps.length = 0
    assert.deepEqual(apply({ home, store, items }).kept, [])
    const at = (call: Step["call"], path: string) => steps.flatMap((step, i) => step.call === call && step.path === path ? [i] : [])
    const changed = steps.flatMap((step, i) => (step.call === "rename" || step.call === "remove") && dirname(step.path) === instructions && !basename(step.path).startsWith(".") ? [i] : [])
    return {
      changed,
      fileFlushes: steps.filter(step => step.call === "flush" && dirname(step.path) === instructions).length,
      folderFlushes: at("flush", instructions),
      checkpoints: at("rename", manifest).slice(0, -1),
      storeFlushes: at("flush", store),
      finished: at("rename", manifest).at(-1) ?? -1,
    }
  }

  for (const version of [1, 2]) {
    const { changed, fileFlushes, folderFlushes, checkpoints, storeFlushes, finished } = sync(rules(100, version))
    assert.deepEqual([changed.length, fileFlushes, folderFlushes.length, checkpoints.length], [100, 100, 1, 1])
    assert.ok(checkpoints[0]! < storeFlushes[0]! && storeFlushes[0]! < changed[0]!, "the checkpoint is on disk before the first instruction")
    assert.ok(folderFlushes[0]! > changed.at(-1)! && folderFlushes[0]! < finished, "the folder is flushed before the final manifest")
  }

  const unchanged = sync(rules(100, 2))
  assert.deepEqual([unchanged.changed.length, unchanged.folderFlushes.length], [0, 0])

  const removed = sync([])
  assert.deepEqual([removed.changed.length, removed.folderFlushes.length, removed.checkpoints.length], [100, 1, 0])
  assert.ok(removed.folderFlushes[0]! > removed.changed.at(-1)! && removed.folderFlushes[0]! < removed.finished)
  restore()
  assert.deepEqual(readdirSync(instructions), [])
})

/** A disk that forgets what was not flushed. After the cut, the process does nothing else. */
function fragileDisk(t: TestContext) {
  const unflushed = new Map<string, (Buffer | undefined)[]>()
  let cut: (step: Step, count: number) => boolean = () => false
  let count = 0
  let dead = false
  watchDisk(t, (step) => {
    dead ||= cut(step, count++)
    if (dead) throw new Error("power cut")
    if (step.call === "flush") {
      for (const path of unflushed.keys()) if (dirname(path) === step.path) unflushed.delete(path)
    } else if (step.call !== "link" && !statSync(step.path, { throwIfNoEntry: false })?.isDirectory()) {
      const states = unflushed.get(step.path) ?? []
      states.push(existsSync(step.path) ? readFileSync(step.path) : undefined)
      unflushed.set(step.path, states)
    }
  })
  return {
    /** Runs a sync until `when`, and says whether it was cut there. */
    run(when: typeof cut, sync: () => unknown) {
      cut = when
      count = 0
      dead = false
      try {
        sync()
      } catch (error) {
        if (!dead) throw error
      }
      const interrupted = dead
      cut = () => false
      dead = false
      return interrupted
    },
    /** Each file goes back to one of the states it had since its folder was last flushed. */
    lose(pick: (states: number) => number) {
      for (const [path, states] of unflushed) {
        const at = pick(states.length)
        if (at === states.length) continue
        const before = states[at]
        if (before) writeFileSync(path, before)
        else if (existsSync(path)) unlinkSync(path)
      }
      unflushed.clear()
    },
  }
}

test("a power cut at any step of an instruction sync loses no edit and invents no conflict", (t) => {
  const root = folder(t)
  const disk = fragileDisk(t)
  let seed = 1
  const random = (limit: number) => {
    seed = (seed * 48271) % 2147483647
    return seed % limit
  }
  const losses = { nothing: (states: number) => states, some: (states: number) => random(states + 1), everything: () => 0 }
  const starts = ["new", "synced", "stopped before the folder flush"]
  let cases = 0
  for (const start of starts) for (const [loss, pick] of Object.entries(losses)) for (const edited of [false, true]) {
    for (let at = 0; ; at++) {
      const label = `${start}, cut at step ${at}, lost ${loss}${edited ? ", then edited" : ""}`
      const home = join(root, String(cases++))
      const store = join(home, "data", "workspace")
      const project = join(home, "project")
      for (const dir of [".claude", ".codex", "project"]) mkdirSync(join(home, dir), { recursive: true })
      const sync = (version: number, count = 4) => apply({ home, store, project, items: rules(count, version) })
      // The first version has one more instruction, so the next sync also removes a file.
      if (start !== "new") sync(1, 5)
      if (start === starts[2]) assert.ok(disk.run(step => step.call === "flush" && step.path === join(store, "instructions"), () => sync(2)), label)

      const interrupted = disk.run((_, count) => count === at, () => sync(3))
      disk.lose(pick)
      const file = join(store, "instructions", "rule-2.md")
      const mine = edited && existsSync(file)
      if (mine) writeFileSync(file, "My rule")

      const report = sync(4)
      assert.deepEqual({ kept: report.kept, held: report.held, local: report.local, conflicts: report.conflicts }, { kept: mine ? [file] : [], held: [], local: [], conflicts: [] }, label)
      for (const { name, body } of rules(4, 4)) assert.equal(readFileSync(join(store, "instructions", name), "utf8"), mine && name === "rule-2.md" ? "My rule" : body, label)
      assert.match(readFileSync(join(project, "AGENTS.md"), "utf8"), /Rule 3, version 4/, label)
      disk.lose(states => states)
      if (!interrupted) {
        assert.ok(at > 20, `${label}: only ${at} steps`)
        break
      }
    }
  }
  t.diagnostic(`${cases} syncs`)
})

test("the next sync replaces interrupted store writes and keeps subsequent edits", (t) => {
  const root = folder(t)
  for (const firstInstall of [true, false]) for (const edit of [true, false]) {
    const home = join(root, `${firstInstall}-${edit}`)
    const store = join(home, "workspace")
    const manifest = join(store, ".everyplace-manifest.json")
    const connection = join(store, "connections.json")
    const reference = join(store, "skills", "backup", "reference.md")
    const extra = join(store, "skills", "backup", "intermediate.md")
    const script = join(store, "scripts", "intermediate")
    const from = join(home, "import")
    const sidecars = join(home, "sidecars")
    const source = join(from, "local")
    const executable = join(store, "skills", "local", "run.sh")
    const localBody = "---\nname: local\ndescription: Local tools\n---\nRun the script."
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, "SKILL.md"), localBody)
    const sync = (version: number) => {
      writeFileSync(join(source, "run.sh"), `echo ${version}`, { mode: 0o755 })
      assert.deepEqual(importSidecars({ from, home, store, dir: sidecars, refresh: true }).imported, ["local"])
      return apply({ home, store, sidecars, items: [
        { kind: "connection", name: "sample", body: `https://test.invalid/${version}` },
        ...(version === 2 ? [{ kind: "script", name: "intermediate", body: "Version 2" }] : []),
        { kind: "skill", name: "backup", body: `Save a copy, version ${version}.`, files: {
          "reference.md": `Reference ${version}`,
          ...(version === 2 ? { "intermediate.md": "Only in version 2" } : {}),
        } },
        { kind: "skill", name: "local", body: localBody },
      ] })
    }
    if (!firstInstall) sync(1)
    let replaced = false
    const restore = watchDisk(t, ({ call, path }) => {
      if (call !== "rename") return
      if (path === connection) replaced = true
      if (path === manifest && replaced) throw new Error("interrupted install")
    })
    try {
      assert.throws(() => sync(2), /interrupted install/)
    } finally {
      restore()
    }
    assert.equal(readFileSync(reference, "utf8"), "Reference 2")
    assert.equal(existsSync(extra), true)
    assert.equal(statSync(executable).mode & 0o777, 0o755)
    if (edit) for (const path of [reference, script]) writeFileSync(path, "My changes")
    if (edit) chmodSync(executable, 0o644)

    const report = sync(3)
    assert.equal(JSON.parse(readFileSync(connection, "utf8"))[0].url, "https://test.invalid/3")
    assert.deepEqual(report.kept, edit ? [reference, executable, script] : [])
    assert.equal(readFileSync(reference, "utf8"), edit ? "My changes" : "Reference 3")
    assert.equal(readFileSync(executable, "utf8"), edit ? "echo 2" : "echo 3")
    assert.equal(statSync(executable).mode & 0o777, edit ? 0o644 : 0o755)
    assert.equal(existsSync(extra), edit)
    if (edit) assert.equal(readFileSync(script, "utf8"), "My changes")
    else assert.equal(existsSync(script), false)
  }
})

test("an interrupted install recovers when the filesystem does not track POSIX modes", (t) => {
  const home = folder(t)
  const store = join(home, "workspace")
  const manifest = join(store, ".everyplace-manifest.json")
  const connection = join(store, "connections.json")
  const attachment = join(store, "skills", "backup", "reference.md")
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  t.after(() => { Object.defineProperty(process, "platform", platform) })
  const lstat = fs.lstatSync
  const stat = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstat>) => {
    const result = lstat(...args)
    if (result?.isFile()) Object.assign(result, { mode: typeof result.mode === "bigint" ? 0o100666n : 0o100666 })
    return result
  })
  syncBuiltinESMExports()
  t.after(() => { stat.mock.restore(); syncBuiltinESMExports() })
  const sync = (version: number) => apply({ home, store, items: [
    { kind: "connection", name: "sample", body: `https://test.invalid/${version}` },
    { kind: "skill", name: "backup", body: "Save a copy.", files: { "reference.md": `Reference ${version}` } },
  ] })

  sync(1)
  let written = false
  const restore = watchDisk(t, ({ call, path }) => {
    if (call !== "rename") return
    if (path === connection) written = true
    if (path === manifest && written) throw new Error("interrupted install")
  })
  try { assert.throws(() => sync(2), /interrupted install/) } finally { restore() }

  assert.deepEqual(sync(3).kept, [])
  assert.equal(checkInstallation(store), 0)
  assert.equal(readFileSync(attachment, "utf8"), "Reference 3")
  assert.equal(JSON.parse(readFileSync(connection, "utf8"))[0].url, "https://test.invalid/3")
})

test("sync accepts a timestamp change and keeps a concurrent edit without stopping other writes", (t) => {
  const home = folder(t)
  const store = join(home, "workspace")
  const script = (name: string) => join(store, "scripts", name)
  const sync = (version: number) => apply({ home, store, items: ["touched", "edited", "other"].map(name => ({ kind: "script", name, body: `Version ${version}` })) })
  sync(1)
  const manifest = join(store, ".everyplace-manifest.json")
  let touched = false
  const restore = watchDisk(t, ({ call, path }) => {
    if (call !== "rename" || path !== manifest || touched) return
    touched = true
    utimesSync(script("touched"), 0, 0)
    writeFileSync(script("edited"), "My change")
  })
  try { assert.deepEqual(sync(2).kept, [script("edited")]) } finally { restore() }
  assert.equal(readFileSync(script("touched"), "utf8"), "Version 2")
  assert.equal(readFileSync(script("edited"), "utf8"), "My change")
  assert.equal(readFileSync(script("other"), "utf8"), "Version 2")
})

test("an interrupted checkpoint leaves the old skill and attachment available", (t) => {
  const home = folder(t)
  const store = join(home, "workspace")
  const manifest = join(store, ".everyplace-manifest.json")
  const oldSkill = join(store, "skills", "old", "SKILL.md")
  const oldFile = join(store, "skills", "backup", "old.md")
  const sync = (name: string) => apply({ home, store, items: [
    { kind: "skill", name, body: "Save a copy." },
    { kind: "skill", name: "backup", body: "Save another copy.", files: { [`${name}.md`]: name } },
  ] })
  sync("old")
  const restore = watchDisk(t, ({ call, path }) => {
    if (call === "rename" && path === manifest) throw new Error("interrupted checkpoint")
  })
  try { assert.throws(() => sync("new"), /interrupted checkpoint/) } finally { restore() }
  assert.ok(existsSync(oldSkill))
  assert.ok(existsSync(oldFile))
  assert.deepEqual(sync("new").kept, [])
  assert.equal(existsSync(oldSkill), false)
  assert.equal(existsSync(oldFile), false)
})

test("a skill changed while the checkpoint is saved stays whole", async (t) => {
  const original = { "one.md": "One", "two.md": "Two" }
  const cases: Record<string, { files?: Record<string, string>, change: (skill: string, outside: string) => void, check: (skill: string, outside: string) => void, kept: boolean }> = {
    "an edited attachment": {
      change: skill => writeFileSync(join(skill, "two.md"), "My change"),
      check: skill => {
        assert.equal(readFileSync(join(skill, "one.md"), "utf8"), "One")
        assert.equal(readFileSync(join(skill, "two.md"), "utf8"), "My change")
        assert.match(readFileSync(join(skill, "SKILL.md"), "utf8"), /Version 1/)
      },
      kept: true,
    },
    "an edit to an attachment the update leaves alone": {
      files: { "one.md": "One, version 2", "two.md": "Two" },
      change: skill => writeFileSync(join(skill, "two.md"), "My change"),
      check: skill => {
        assert.equal(readFileSync(join(skill, "one.md"), "utf8"), "One")
        assert.equal(readFileSync(join(skill, "two.md"), "utf8"), "My change")
        assert.match(readFileSync(join(skill, "SKILL.md"), "utf8"), /Version 1/)
      },
      kept: true,
    },
    "a folder replaced with a link": {
      change: (skill, outside) => { fs.cpSync(skill, outside, { recursive: true }); fs.rmSync(skill, { recursive: true }); fs.symlinkSync(outside, skill) },
      check: (skill, outside) => {
        assert.ok(fs.lstatSync(skill).isSymbolicLink())
        for (const [name, text] of Object.entries(original)) assert.equal(readFileSync(join(outside, name), "utf8"), text)
        assert.match(readFileSync(join(outside, "SKILL.md"), "utf8"), /Version 1/)
      },
      kept: true,
    },
    "a folder replaced with a file": {
      change: skill => { fs.rmSync(skill, { recursive: true }); writeFileSync(skill, "My file") },
      check: skill => assert.equal(readFileSync(skill, "utf8"), "My file"),
      kept: true,
    },
    "a deleted attachment": {
      change: skill => fs.unlinkSync(join(skill, "two.md")),
      check: skill => assert.equal(readFileSync(join(skill, "two.md"), "utf8"), "Two, version 2"),
      kept: false,
    },
    "an attachment that becomes a folder": {
      files: { "one.md": "One, version 2", "two.md/page.md": "Page" },
      change: () => {},
      check: skill => assert.equal(readFileSync(join(skill, "two.md", "page.md"), "utf8"), "Page"),
      kept: false,
    },
  }
  for (const [name, { files, change, check, kept }] of Object.entries(cases)) await t.test(name, (t) => {
    const home = folder(t)
    const store = join(home, "workspace")
    const skill = join(store, "skills", "backup")
    const outside = join(home, "outside")
    const sync = (version: number, attachments: Record<string, string>) => apply({ home, store, items: [
      { kind: "skill", name: "backup", body: `Version ${version}`, files: attachments },
      { kind: "script", name: "other", body: `Version ${version}` },
    ] })
    const next = files ?? { "one.md": "One, version 2", "two.md": "Two, version 2" }
    sync(1, original)
    let changed = false
    const restore = watchDisk(t, ({ call, path }) => {
      if (call !== "rename" || path !== join(store, ".everyplace-manifest.json") || changed) return
      changed = true
      change(skill, outside)
    })
    let report
    try { report = sync(2, next) } finally { restore() }
    assert.ok(changed)
    assert.equal(report.kept.length + report.conflicts.length > 0, kept)
    assert.equal(readFileSync(join(store, "scripts", "other"), "utf8"), "Version 2")
    check(skill, outside)
    sync(2, next)
    check(skill, outside)
  })
})

test("renaming an attachment only by case works where names ignore case", (t) => {
  const home = folder(t)
  const store = join(home, "workspace")
  const skill = join(store, "skills", "backup")
  const sync = (name: string, text: string) => apply({ home, store, items: [{ kind: "skill", name: "backup", body: "Save a copy.", files: { [name]: text } }] })
  sync("guide.md", "Guide 1")
  // The old file answers to both names, as on macOS and Windows.
  const { lstatSync } = fs
  const stat = t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatSyncOptions) =>
    lstatSync(String(path) === join(skill, "Guide.md") && existsSync(join(skill, "guide.md")) ? join(skill, "guide.md") : path, options))
  syncBuiltinESMExports()
  t.after(() => { stat.mock.restore(); syncBuiltinESMExports() })

  const report = sync("Guide.md", "Guide 2")
  assert.deepEqual([report.kept, report.conflicts], [[], []])
  assert.deepEqual(fs.readdirSync(skill).sort(), ["Guide.md", "SKILL.md"])
  assert.equal(readFileSync(join(skill, "Guide.md"), "utf8"), "Guide 2")
})

test("an interrupted first install keeps edited skills whole and removes abandoned links", (t) => {
  const home = folder(t)
  const store = join(home, "workspace")
  const skill = join(store, "skills", "backup")
  const links: string[] = []
  const restore = watchDisk(t, ({ call, path }) => {
    if (call === "link") links.push(path)
    if (links.length && call === "rename" && path === join(store, ".everyplace-manifest.json")) throw new Error("interrupted install")
  })
  try {
    assert.throws(() => apply({ home, store, items: [
      { kind: "skill", name: "backup", body: "Version 1", files: { "guide.md": "Guide" } },
      { kind: "skill", name: "obsolete", body: "Old" },
    ] }), /interrupted install/)
  } finally { restore() }
  writeFileSync(join(skill, "guide.md"), "My edit")
  const retry = () => apply({ home, store, items: [{ kind: "skill", name: "backup", body: "Version 2" }] })
  assert.ok(retry().kept.includes(join(skill, "guide.md")))
  assert.ok(retry().kept.includes(join(skill, "guide.md")))
  assert.match(readFileSync(join(skill, "SKILL.md"), "utf8"), /Version 1/)
  const obsolete = links.filter(link => basename(link) === "obsolete")
  assert.ok(obsolete.length)
  for (const link of obsolete) assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined)
})

test("cleanup skips a scripts folder replaced by a link during the checkpoint", (t) => {
  const home = folder(t)
  const store = join(home, "workspace")
  const scripts = join(store, "scripts")
  const outside = join(home, "outside")
  const script = (name: string, body: string) => ({ kind: "script", name, body })
  apply({ home, store, items: [script("one", "Old"), script("two", "Keep")] })
  const restore = watchDisk(t, ({ call, path }) => {
    if (call !== "rename" || path !== join(store, ".everyplace-manifest.json") || existsSync(outside)) return
    fs.renameSync(scripts, outside)
    fs.symlinkSync(outside, scripts, "dir")
  })
  try { apply({ home, store, items: [script("one", "New")] }) } finally { restore() }
  assert.equal(readFileSync(join(outside, "two"), "utf8"), "Keep")
})

test("unpair keeps a link replaced while its target is being checked", (t) => {
  const home = folder(t)
  const store = join(home, "workspace")
  const [link] = apply({ home, store, items: [{ kind: "skill", name: "backup", body: "Save" }] }).linked
  const mine = join(home, "mine")
  mkdirSync(mine)
  const read = fs.readlinkSync
  let replaced = false
  const mock = t.mock.method(fs, "readlinkSync", (path: fs.PathLike) => {
    const target = read(path)
    if (path === link && !replaced) {
      replaced = true
      unlinkSync(link)
      fs.symlinkSync(mine, link, "dir")
    }
    return target
  })
  syncBuiltinESMExports()
  try { detach(store) } finally { mock.mock.restore(); syncBuiltinESMExports() }
  assert.ok(replaced)
  assert.equal(read(link), mine)
})

test("the final manifest never gets ahead of scripts and skill attachments", (t) => {
  const home = folder(t)
  const store = join(home, "workspace")
  const disk = fragileDisk(t)
  const sync = (body: string) => apply({ home, store, items: [
    { kind: "script", name: "notes", body },
    { kind: "skill", name: "backup", body, files: { "guide.md": body } },
  ] })
  sync("Old")
  disk.lose(states => states)
  sync("New")
  disk.lose(() => 0)
  assert.deepEqual(sync("Latest").kept, [])
  assert.equal(readFileSync(join(store, "scripts", "notes"), "utf8"), "Latest")
  assert.equal(readFileSync(join(store, "skills", "backup", "guide.md"), "utf8"), "Latest")
})
