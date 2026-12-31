import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { createFile, unfinishedWrites } from "../cli/src/files.mjs"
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
