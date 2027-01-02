import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply, describe, detach, restoreAdopted, skillCounts } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { attachmentDigest, importSidecars } from "../cli/src/sidecars.mjs"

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
  writeFileSync(join(elsewhere, "b", "SKILL.md"), "external skill")
  writeFileSync(join(skills, "d", "SKILL.md"), "local skill")
  mkdirSync(skills, { recursive: true })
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
  restoreAdopted(adoptedFile, () => {})
  assert.equal(readlinkSync(join(skills, "c")), "../../managed/c")
  assert.ok(lstatSync(join(skills, "a")).isFile())
  assert.ok(!existsSync(adoptedFile))
})

test("a sync that reaches the store through a linked folder keeps the skill links", (t) => {
  const { home } = temp(t)
  mkdirSync(join(home, "real"))
  symlinkSync("real", join(home, "linked"))
  const store = join(home, "real", "store")
  const link = join(home, ".claude", "skills", "a")
  const items = [item("a")]
  apply({ items, store, home })
  assert.equal(readlinkSync(link), join(store, "skills", "a"))

  const report = apply({ items, store: join(home, "linked", "store"), home })
  assert.deepEqual([report.removed, report.kept], [[], []])
  assert.equal(readlinkSync(link), join(store, "skills", "a"))
  assert.deepEqual(apply({ items, store, home }).linked, [])

  // A link to some other folder is still not Everyplace's.
  rmSync(link)
  mkdirSync(join(home, "other"))
  symlinkSync(join(home, "other"), link)
  assert.deepEqual(apply({ items, store: join(home, "linked", "store"), home }).kept, [link])
  assert.equal(readlinkSync(link), join(home, "other"))
})

test("a looping link leaves other skills in local and shared counts", (t) => {
  const { home, store } = temp(t)
  apply({ items: [item("synced")], store, home })
  const skills = join(home, ".claude", "skills")
  mkdirSync(join(skills, "local"))
  writeFileSync(join(skills, "local", "SKILL.md"), "local skill")
  symlinkSync("loop", join(skills, "loop"))
  for (const installedOnly of [false, true]) {
    const rows = skillCounts(store, home, { installedOnly })
    assert.deepEqual(rows.find((row: { agent: string }) => row.agent === "claude"),
      { agent: "claude", dir: "~/.claude/skills", mine: 1, elsewhere: 1 })
  }
})

test("a skill folder that cannot be opened leaves the other skills in the counts", { skip: process.getuid?.() === 0 && "root reads every file" }, (t) => {
  const { home, store } = temp(t)
  apply({ items: [item("synced")], store, home })
  const locked = join(home, ".claude", "skills", "locked")
  mkdirSync(locked)
  chmodSync(locked, 0o000)
  const rows = skillCounts(store, home)
  chmodSync(locked, 0o700)
  const { mine, skipped } = rows.find((row: { agent: string }) => row.agent === "claude")
  assert.deepEqual({ mine, skipped }, { mine: 1, skipped: 1 })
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

test("sync imports required local files and adopts the opted-in links together", async (t) => {
  const { home } = temp(t)
  const data = join(home, "data")
  const from = join(home, "source")
  const skills = join(home, ".agents/skills")
  const names = ["notes", "unrelated", "local", "stale"]
  const items = names.map(name => item(name, { source: `file:skillrc-local:${attachmentDigest(["notes.txt"])}` }))
  for (const name of names) {
    mkdirSync(join(from, name), { recursive: true })
    writeFileSync(join(from, name, "SKILL.md"), name)
    writeFileSync(join(from, name, "notes.txt"), "local only")
  }
  mkdirSync(data)
  writeFileSync(join(data, "config.json"), JSON.stringify({ server: "https://example.test", token: "token" }))
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/device/unpair") return Response.json({ ok: true })
    assert.equal(url.pathname, "/api/device/sync")
    const body = JSON.parse(String(init.body))
    return Response.json({ revision: 1, items: body.since === -1 ? items : undefined })
  })
  mkdirSync(join(skills, "local"), { recursive: true })
  symlinkSync("../../source/notes", join(skills, "notes"))
  symlinkSync("../../source/missing", join(skills, "stale"))
  symlinkSync("../../elsewhere/unrelated", join(skills, "unrelated"))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data, PATH: "" }
  const run = (...args: string[]) => main(args, { env, log: () => {} })
  const sync = () => run("sync", "--sidecars-from", from, "--adopt-links-from", from)
  await run("sync", "--sidecars-from", from)
  assert.equal(readlinkSync(join(skills, "notes")), "../../source/notes")
  assert.ok(!existsSync(join(data, "sidecars/notes")))
  await sync()
  for (const name of ["notes", "stale"]) {
    assert.equal(readlinkSync(join(skills, name)), join(data, "workspace/skills", name))
    assert.equal(readFileSync(join(skills, name, "notes.txt"), "utf8"), "local only")
  }
  assert.equal(readlinkSync(join(skills, "unrelated")), "../../elsewhere/unrelated")
  assert.ok(lstatSync(join(skills, "local")).isDirectory())
  assert.ok(!existsSync(join(data, "sidecars/unrelated")))
  assert.ok(!existsSync(join(data, "sidecars/local")))
  assert.equal(await run("unpair"), 0)
  assert.equal(readlinkSync(join(skills, "notes")), "../../source/notes")
  assert.equal(readlinkSync(join(skills, "stale")), "../../source/missing")
})

test("a failed adoption receipt write leaves the original link in place", (t) => {
  const { home, store, adoptedFile } = temp(t)
  const managed = join(home, "managed")
  const link = join(home, ".claude/skills/a")
  mkdirSync(join(home, ".claude/skills"), { recursive: true })
  const old = "../../managed/a"
  symlinkSync(old, link)
  mkdirSync(adoptedFile, { recursive: true })
  const sync = () => apply({ items: [item("a")], home, store, adopt: [managed], adoptedFile })
  assert.throws(sync, { code: "EISDIR" })
  assert.equal(readlinkSync(link), old)
  rmSync(adoptedFile, { recursive: true })
  sync()
  detach(store)
  restoreAdopted(adoptedFile, () => {})
  assert.equal(readlinkSync(link), old)
})

test("status counts locally replaced links and folders as elsewhere", (t) => {
  const { home, store } = temp(t)
  apply({ items: [item("a"), item("b"), item("c")], home, store })
  const skills = join(home, ".claude/skills")
  rmSync(join(skills, "a"))
  symlinkSync("../../other/a", join(skills, "a"))
  rmSync(join(skills, "b"))
  mkdirSync(join(skills, "b"))
  assert.deepEqual(skillCounts(store, home).find((row: { agent: string }) => row.agent === "claude"),
    { agent: "claude", dir: "~/.claude/skills", mine: 1, elsewhere: 2 })
})

test("status and unpair continue when an adopted skills directory becomes a file", async (t) => {
  const { home, adoptedFile } = temp(t)
  const data = join(home, "data")
  const store = join(data, "workspace")
  const config = join(data, "config.json")
  const from = join(home, "source")
  const claude = join(home, ".claude/skills")
  const codex = join(home, ".agents/skills")
  for (const dir of [claude, codex]) {
    mkdirSync(dir, { recursive: true })
    symlinkSync("../../source/a", join(dir, "a"))
  }
  apply({ items: [item("a"), item("b")], store, home, adopt: [from], adoptedFile })
  writeFileSync(config, JSON.stringify({ server: "https://example.test", token: "token" }))
  rmSync(claude, { recursive: true })
  writeFileSync(claude, "my local file")

  assert.deepEqual(skillCounts(store, home), [{ agent: "codex", dir: "~/.agents/skills", mine: 2, elsewhere: 0 }])
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.pathname, "/api/device/unpair")
    return Response.json({ ok: true })
  })
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data, PATH: "" }
  assert.equal(await main(["unpair"], { env, log: () => {} }), 0)
  assert.equal(readFileSync(claude, "utf8"), "my local file")
  assert.equal(readlinkSync(join(codex, "a")), "../../source/a")
  assert.equal(lstatSync(codex).isDirectory(), true)
  assert.equal(existsSync(join(codex, "b")), false)
  for (const file of [config, adoptedFile, store]) assert.equal(existsSync(file), false)
})

test("unpair preserves the original instruction file's exact trailing whitespace", (t) => {
  for (const before of ["rules", "rules\n", "rules\n\n", "rules\n \n\n", "rules\r\n\r\n", "\n", ""]) {
    const { home, store } = temp(t)
    const file = join(home, ".claude/CLAUDE.md")
    mkdirSync(join(home, ".claude"))
    const sync = (body: string) => apply({ items: [{ ...item("i"), kind: "instruction", body }], home, store })
    writeFileSync(file, before)
    sync("First")
    sync("Second")
    assert.match(readFileSync(file, "utf8"), /Second/)
    detach(store)
    assert.equal(readFileSync(file, "utf8"), before)
  }
})

test("unpair separates user instruction lines on either side of the managed block", (t) => {
  const { home, store } = temp(t)
  const file = join(home, ".claude/CLAUDE.md")
  mkdirSync(join(home, ".claude"))
  writeFileSync(file, "- first")
  apply({ items: [{ ...item("i"), kind: "instruction", body: "Managed" }], home, store })
  writeFileSync(file, readFileSync(file, "utf8") + "- second\n")
  detach(store)
  assert.equal(readFileSync(file, "utf8"), "- first\n- second\n")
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

  detach(store)
  restoreAdopted(adoptedFile, () => {})
  assert.equal(readFileSync(claude, "utf8"), "my own rules\n")
  assert.ok(lstatSync(codex).isSymbolicLink())
  assert.ok(!existsSync(gemini))
  assert.equal(readlinkSync(join(home, ".claude", "skills", "a")), join(managed, "a"))
  assert.ok(!existsSync(join(home, ".gemini", "config", "skills", "a")))
})

test("skillCounts avoids per-skill realpathSync and redundant manifest reads across agents while preserving edge cases", async (t) => {
  const { home, store } = temp(t)
  mkdirSync(join(home, ".claude"), { recursive: true })
  mkdirSync(join(home, ".codex", "skills"), { recursive: true })
  mkdirSync(join(home, ".gemini", "config"), { recursive: true })

  const items = Array.from({ length: 20 }, (_, i) => item(`skill-${i}`))
  apply({ items, store, home })
  // Add an alias in ~/.codex/skills pointing to a managed skill (should be deduped as mine, not elsewhere).
  symlinkSync(join(home, ".agents", "skills", "skill-0"), join(home, ".codex", "skills", "alias-0"), "dir")
  // Add one unmanaged local skill in ~/.codex/skills and one broken link.
  mkdirSync(join(home, ".codex", "skills", "local-only"), { recursive: true })
  writeFileSync(join(home, ".codex", "skills", "local-only", "SKILL.md"), "local")
  symlinkSync("missing-target", join(home, ".codex", "skills", "broken"), "dir")
  // Replace one managed skill's SKILL.md with a symlink to a real file to verify symlinked SKILL.md fallback.
  const realMd = join(home, "real-skill.md")
  writeFileSync(realMd, "real")
  rmSync(join(store, "skills", "skill-1", "SKILL.md"))
  symlinkSync(realMd, join(store, "skills", "skill-1", "SKILL.md"))

  await sleep(30)
  const opts = { installedOnly: true, claudeHome: join(home, ".claude"), codexSkillDirs: [join(home, ".codex", "skills")] }
  // Prime settled manifest cache.
  const first = skillCounts(store, home, opts)
  assert.deepEqual(first.map((r: { agent: string; mine: number; elsewhere: number }) => [r.agent, r.mine, r.elsewhere]), [
    ["claude", 20, 0],
    ["codex", 20, 1],
    ["antigravity", 20, 0],
  ])

  const counts = { realpathSync: 0, readFileSync: 0, lstatSync: 0, statSync: 0 }
  const orig = {
    realpathSync: fs.realpathSync,
    readFileSync: fs.readFileSync,
    lstatSync: fs.lstatSync,
    statSync: fs.statSync,
  }
  for (const op of Object.keys(counts) as Array<keyof typeof counts>) {
    ;(fs as unknown as Record<string, unknown>)[op] = function (...args: never[]) {
      counts[op]++
      return (orig[op] as (...a: never[]) => unknown).apply(this, args)
    }
  }
  syncBuiltinESMExports()
  let second
  try {
    second = skillCounts(store, home, opts)
  } finally {
    for (const op of Object.keys(orig) as Array<keyof typeof orig>) (fs as unknown as Record<string, unknown>)[op] = orig[op]
    syncBuiltinESMExports()
  }

  assert.deepEqual(second, first)
  assert.equal(counts.readFileSync, 0, "settled manifest must be served from cache")
  // Only store/skills + 2 codex roots + alias + local-only + broken + 1 symlinked SKILL.md (< 12, vs 40+ before).
  assert.ok(counts.realpathSync < 12, `expected <12 realpathSync calls for 20 skills, got ${counts.realpathSync}`)
  // SKILL.md stats are deduped across all 3 agents (20 skills, not 60!).
  assert.ok(counts.lstatSync + counts.statSync < 35, `expected deduped SKILL.md stats (<35), got lstat=${counts.lstatSync} stat=${counts.statSync}`)

  // Deleting a skill's SKILL.md in store must immediately drop it from all 3 agents' installedOnly counts.
  rmSync(join(store, "skills", "skill-2", "SKILL.md"))
  const afterDelete = skillCounts(store, home, opts)
  assert.deepEqual(afterDelete.map((r: { agent: string; mine: number; elsewhere: number }) => [r.agent, r.mine, r.elsewhere]), [
    ["claude", 19, 0],
    ["codex", 19, 1],
    ["antigravity", 19, 0],
  ])
})

test("inventory follows ownership changes in a symlinked manifest", async t => {
  const { home, store } = temp(t)
  apply({ items: [item("demo")], store, home })
  const manifest = join(store, ".everyplace-manifest.json")
  const target = join(home, "manifest.json")
  fs.renameSync(manifest, target)
  symlinkSync(target, manifest)
  await sleep(40)
  const counts = () => skillCounts(store, home).map(({ mine }: { mine: number }) => mine)
  assert.deepEqual(counts(), [1, 1])
  writeFileSync(target, JSON.stringify({ links: {}, files: {} }))
  assert.deepEqual(counts(), [0, 0])
})

test("500-skill mixed workspace hits fastMatchedDirs and itemBodyCache across fresh JSON copies while detecting edits and deletions", async t => {
  const { home, store } = temp(t)
  const from = join(home, "skillrc")
  const sidecars = join(home, "data", "sidecars")

  const items: Array<Record<string, unknown>> = []
  for (let i = 0; i < 470; i++) {
    items.push(item(`plain-${i}`, { body: `# Plain skill ${i}\nBody content for plain skill ${i}\n` }))
  }
  for (let i = 0; i < 20; i++) {
    items.push(item(`pub-${i}`, {
      body: `# Published skill ${i}\n`,
      files: { "scripts/run.sh": `#!/bin/sh\necho ${i}\n`, "notes.txt": `published-${i}\n` },
    }))
  }
  for (let i = 0; i < 10; i++) {
    const name = `side-${i}`
    const body = `# Sidecar skill ${i}\n`
    const srcDir = join(from, name)
    mkdirSync(join(srcDir, "assets"), { recursive: true })
    writeFileSync(join(srcDir, "SKILL.md"), body)
    writeFileSync(join(srcDir, "assets", "info.txt"), `sidecar-asset-${i}`)
    items.push(item(name, { body, source: `file:skillrc-local:${attachmentDigest(["assets/info.txt"])}` }))
  }
  // Include a script sharing a skill's name to confirm kind+name cache key isolation.
  items.push({ id: "script-plain-0", kind: "script", name: "plain-0", body: "echo script body\n", source: "", version: 1, updatedAt: 0 })

  const imported = importSidecars({ from, dir: sidecars, home, store })
  assert.equal(imported.imported.length, 10)

  const freshItems = () => JSON.parse(JSON.stringify(items))
  const first = apply({ items: freshItems(), store, home, sidecars })
  assert.deepEqual(first.conflicts, [])
  assert.equal(first.linked.length, 1000)

  // Wait for directory and manifest timestamps to settle past RACY_MS, then prime caches.
  await sleep(35)
  const prime = apply({ items: freshItems(), store, home, sidecars })
  assert.deepEqual([prime.written, prime.removed, prime.linked, prime.kept, prime.conflicts], [[], [], [], [], []])

  const manifestPath = join(store, ".everyplace-manifest.json")
  const manifestBefore = statSync(manifestPath, { bigint: true })

  let readlinkCalls = 0
  let renameCalls = 0
  let hashCalls = 0
  const origReadlink = fs.readlinkSync
  const origRename = fs.renameSync
  const origCreateHash = crypto.createHash
  fs.readlinkSync = function (...args: Parameters<typeof fs.readlinkSync>) {
    readlinkCalls++
    return origReadlink.apply(this, args)
  } as typeof fs.readlinkSync
  fs.renameSync = function (...args: Parameters<typeof fs.renameSync>) {
    renameCalls++
    return origRename.apply(this, args)
  } as typeof fs.renameSync
  crypto.createHash = function (...args: Parameters<typeof crypto.createHash>) {
    hashCalls++
    return origCreateHash.apply(this, args)
  } as typeof crypto.createHash
  syncBuiltinESMExports()
  let warm
  try {
    warm = apply({ items: freshItems(), store, home, sidecars })
  } finally {
    fs.readlinkSync = origReadlink
    fs.renameSync = origRename
    crypto.createHash = origCreateHash
    syncBuiltinESMExports()
  }

  assert.deepEqual([warm.written, warm.removed, warm.linked, warm.kept, warm.conflicts], [[], [], [], [], []])
  assert.equal(readlinkCalls, 0, "mixed workspace must take fastMatchedDirs without per-link readlinkSync")
  assert.equal(renameCalls, 0, "unchanged mixed workspace must not rewrite the manifest")
  const manifestAfter = statSync(manifestPath, { bigint: true })
  assert.equal(manifestAfter.ino, manifestBefore.ino)
  assert.equal(manifestAfter.mtimeNs, manifestBefore.mtimeNs)
  // Only connections.json hashes on apply; all 501 fresh JSON-parsed items hit itemBodyCache.
  assert.ok(hashCalls <= 2, `expected <=2 createHash calls across 501 fresh JSON-parsed items, got ${hashCalls}`)

  // Changing item.body invalidates itemBodyCache and writes the updated file without colliding with script plain-0.
  const updatedItems = freshItems()
  updatedItems[0].body = "# Plain skill 0 v2\n"
  const afterBodyEdit = apply({ items: updatedItems, store, home, sidecars })
  assert.deepEqual(afterBodyEdit.written, [join(store, "skills", "plain-0", "SKILL.md")])
  assert.equal(readFileSync(join(store, "skills", "plain-0", "SKILL.md"), "utf8"), "# Plain skill 0 v2\n")
  assert.equal(readFileSync(join(store, "scripts", "plain-0"), "utf8"), "echo script body\n")
  items[0]!.body = "# Plain skill 0 v2\n"

  // Modifying a sidecar file in the store is detected as a local change conflict.
  const sideAsset0 = join(store, "skills", "side-0", "assets", "info.txt")
  writeFileSync(sideAsset0, "tampered-locally")
  const afterTamper = apply({ items: freshItems(), store, home, sidecars })
  assert.ok(afterTamper.kept.includes(sideAsset0))
  assert.equal(afterTamper.conflicts.length, 1)
  writeFileSync(sideAsset0, "sidecar-asset-0")
  assert.deepEqual(apply({ items: freshItems(), store, home, sidecars }).conflicts, [])

  // Deleting a sidecar file in the store is detected and repaired.
  const sideAsset1 = join(store, "skills", "side-1", "assets", "info.txt")
  rmSync(sideAsset1)
  const afterDelete = apply({ items: freshItems(), store, home, sidecars })
  assert.ok(afterDelete.written.includes(sideAsset1))
  assert.equal(readFileSync(sideAsset1, "utf8"), "sidecar-asset-1")

  // Deleting or replacing an agent skill symlink is detected immediately.
  const claudePub0 = join(home, ".claude", "skills", "pub-0")
  const codexSide2 = join(home, ".agents", "skills", "side-2")
  rmSync(claudePub0)
  rmSync(codexSide2)
  symlinkSync(join(home, "elsewhere"), codexSide2)
  const afterLinkTamper = apply({ items: freshItems(), store, home, sidecars })
  assert.deepEqual(afterLinkTamper.linked, [claudePub0])
  assert.deepEqual(afterLinkTamper.kept, [codexSide2])
})
