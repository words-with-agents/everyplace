import assert from "node:assert/strict"
import { link, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { linkSharedHome } from "../shared/codex-shadow.ts"

test("linkSharedHome requires sessions to resolve to a directory before linking", async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-shadow-directory-"))
  t.after(() => rm(root, { force: true, recursive: true }))
  const home = join(root, "home")
  const shadow = join(root, "shadow")
  const sessions = join(home, "sessions")
  await mkdir(home)
  await writeFile(sessions, "file")
  await assert.rejects(linkSharedHome(home, shadow))
  await assert.rejects(lstat(join(shadow, "sessions")), { code: "ENOENT" })

  await rm(sessions)
  const destination = join(root, "storage")
  await symlink(destination, sessions, "dir")
  await assert.rejects(linkSharedHome(home, shadow))
  await mkdir(destination)
  await linkSharedHome(home, shadow)
  assert.equal(await realpath(join(shadow, "sessions")), await realpath(destination))
})

test("linkSharedHome rejects conflicting regular files, replaces stale symlinks, handles concurrent EEXIST races, and checks auth.json before linking", async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-shadow-edge-"))
  t.after(() => rm(root, { force: true, recursive: true }))

  // 1. Reject symlink and hardlink auth.json BEFORE touching other entries.
  const homeAuth = join(root, "home-auth")
  const shadowSymlinkAuth = join(root, "shadow-sym-auth")
  const shadowHardlinkAuth = join(root, "shadow-hard-auth")
  await Promise.all([mkdir(homeAuth), mkdir(shadowSymlinkAuth), mkdir(shadowHardlinkAuth)])
  await writeFile(join(homeAuth, "auth.json"), "secret")
  await writeFile(join(homeAuth, "config.toml"), "cfg")
  await symlink(join(homeAuth, "auth.json"), join(shadowSymlinkAuth, "auth.json"))
  await symlink(join(homeAuth, "models_cache.json"), join(shadowSymlinkAuth, "models_cache.json"))
  await assert.rejects(linkSharedHome(homeAuth, shadowSymlinkAuth), { message: "Codex shadow auth.json must be a private file" })
  await assert.rejects(lstat(join(shadowSymlinkAuth, "config.toml")), { code: "ENOENT" })
  assert.equal((await lstat(join(shadowSymlinkAuth, "models_cache.json"))).isSymbolicLink(), true)

  await link(join(homeAuth, "auth.json"), join(shadowHardlinkAuth, "auth.json"))
  await symlink(join(homeAuth, "auth.lock"), join(shadowHardlinkAuth, "auth.lock"))
  await assert.rejects(linkSharedHome(homeAuth, shadowHardlinkAuth), { message: "Codex shadow auth.json must be a private file" })
  await assert.rejects(lstat(join(shadowHardlinkAuth, "config.toml")), { code: "ENOENT" })
  assert.equal((await lstat(join(shadowHardlinkAuth, "auth.lock"))).isSymbolicLink(), true)

  // 2. Reject conflicting regular file without clobbering it or creating partial links.
  const homeConflict = join(root, "home-conflict")
  const shadowConflict = join(root, "shadow-conflict")
  await Promise.all([mkdir(homeConflict), mkdir(shadowConflict)])
  await writeFile(join(homeConflict, "alpha.toml"), "a")
  await writeFile(join(homeConflict, "config.toml"), "shared")
  await writeFile(join(shadowConflict, "config.toml"), "private")
  await symlink(join(homeConflict, "auth.lock"), join(shadowConflict, "auth.lock"))
  await assert.rejects(linkSharedHome(homeConflict, shadowConflict), { message: "Conflicting Codex shadow home entry: config.toml" })
  assert.equal((await lstat(join(shadowConflict, "auth.lock"))).isSymbolicLink(), true)
  assert.equal(await readFile(join(shadowConflict, "config.toml"), "utf8"), "private")
  await assert.rejects(lstat(join(shadowConflict, "alpha.toml")), { code: "ENOENT" })

  // 3. Replace stale symlink targets and clean models_cache.json + auth.lock symlinks in parallel.
  const homeStale = join(root, "home-stale")
  const otherDir = join(root, "other-dir")
  const shadowStale = join(root, "shadow-stale")
  await Promise.all([mkdir(homeStale), mkdir(otherDir), mkdir(shadowStale)])
  await writeFile(join(homeStale, "config.toml"), "new-cfg")
  await writeFile(join(otherDir, "config.toml"), "old-cfg")
  await mkdir(join(otherDir, "skills"))
  await symlink(join(otherDir, "config.toml"), join(shadowStale, "config.toml"))
  await symlink(join(otherDir, "skills"), join(shadowStale, "skills"))
  await symlink(join(homeStale, "models_cache.json"), join(shadowStale, "models_cache.json"))
  await symlink(join(homeStale, "auth.lock"), join(shadowStale, "auth.lock"))
  await linkSharedHome(homeStale, shadowStale)
  assert.equal(await readlink(join(shadowStale, "config.toml")), await realpath(join(homeStale, "config.toml")))
  assert.equal(await readlink(join(shadowStale, "skills")), await realpath(join(homeStale, "skills")))
  await assert.rejects(lstat(join(shadowStale, "models_cache.json")), { code: "ENOENT" })
  await assert.rejects(lstat(join(shadowStale, "auth.lock")), { code: "ENOENT" })

  // 4. Concurrent linkSharedHome calls handle EEXIST races cleanly.
  const homeRace = join(root, "home-race")
  const shadowRace = join(root, "shadow-race")
  await Promise.all([mkdir(homeRace), mkdir(shadowRace)])
  await Promise.all(Array.from({ length: 30 }, (_, i) => writeFile(join(homeRace, `entry_${i}.txt`), `v_${i}`)))
  await Promise.all(Array.from({ length: 8 }, () => linkSharedHome(homeRace, shadowRace)))
  assert.equal(await readFile(join(shadowRace, "entry_0.txt"), "utf8"), "v_0")
  assert.equal(await readFile(join(shadowRace, "entry_29.txt"), "utf8"), "v_29")
})

test("linkSharedHome refuses the shared home itself, directly or through a symlink", async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-shadow-alias-"))
  t.after(() => rm(root, { force: true, recursive: true }))
  const home = join(root, "shared")
  const shadow = join(root, "shadow")
  await mkdir(home)
  await symlink(home, shadow)
  const different = { message: "Codex shadow home must be different from the shared home" }
  await assert.rejects(linkSharedHome(home, home), different)
  await assert.rejects(linkSharedHome(home, shadow), different)
})

test("a Codex launcher installed from source before the move still finds linkSharedHome", async () => {
  const old: string = "../packages/ai-harnesses/src/codex-shadow.ts"
  assert.equal((await import(old)).linkSharedHome, linkSharedHome)
})
