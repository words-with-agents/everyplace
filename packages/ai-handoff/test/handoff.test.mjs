import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { captureGit, handoffs, proposeT3Handoff, stageGit } from "@everyplace/ai-handoff"

const sessionId = "session"
const source = "a"
const target = "b"
const work = { messages: [{ role: "user", text: "Finish the fix." }] }

function fixture(transport, payload = work) {
  let record = { version: "original", owner: source, sessionId }
  const authority = {
    read: () => structuredClone(record),
    compareAndSet(key, version, next) {
      if (key !== sessionId || version !== record.version) return false
      record = structuredClone(next)
      return true
    },
  }
  const restart = () => handoffs({ authority, authenticate: proof => proof === "valid" ? { accepted: record.id, peer: target } : proof, transport })
  const api = restart()
  const { id } = api.propose({ sessionId, source, target, work: payload })
  return { api, restart, read: authority.read, request: { sessionId, id, proof: "valid", work: payload } }
}

function repositories(t) {
  const parent = mkdtempSync(join(tmpdir(), "handoff-"))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const cwd = join(parent, "source")
  const repository = join(parent, "target")
  const git = (...args) => execFileSync("git", ["-c", "user.email=git@example.test", "-c", "user.name=Test", ...args], { cwd: parent, encoding: "utf8", stdio: "pipe" }).trim()
  git("init", cwd)
  const file = join(cwd, "main")
  writeFileSync(file, "first")
  git("-C", cwd, "add", ".")
  git("-C", cwd, "commit", "-m", "base")
  const base = git("-C", cwd, "rev-parse", "HEAD")
  git("clone", "--no-local", cwd, repository)
  writeFileSync(file, "second")
  git("-C", cwd, "commit", "-am", "second")
  return { parent, cwd, repository, base, file, git }
}

test("an accepted move survives a restart and resumes from the target's private checkout", async t => {
  const repos = repositories(t)
  writeFileSync(repos.file, "local edits")
  assert.throws(() => captureGit(repos), /opt in/)
  const git = captureGit({ ...repos, includeTracked: true })
  let staged
  const { api, restart, request, read } = fixture({
    stage(record, payload) {
      assert.equal(read().owner, null)
      staged = { ...stageGit(repos, payload.git), messages: payload.messages }
      return { id: record.id, digest: record.digest, peer: target }
    },
    discard: assert.fail,
  }, { ...work, git })
  await assert.rejects(api.transfer(request), /explicit acceptance/)
  for (const proof of [null, { peer: source, accepted: request.id }, { peer: target, accepted: "old" }])
    await assert.rejects(api.accept({ ...request, proof }), /not accepted/)
  assert.equal(read().owner, source)
  await api.accept(request)
  assert.equal(read().owner, null)
  await assert.rejects(api.accept(request), /Already accepted/)
  await restart().transfer(request)
  assert.equal(read().owner, target)
  assert.equal(read().receiptId, request.id)
  assert.deepEqual(staged.messages, work.messages)
  assert.equal(repos.git("-C", staged.cwd, "rev-parse", "HEAD"), git.tip)
  assert.equal(readFileSync(join(staged.cwd, "main"), "utf8"), "local edits")
  assert.equal(readFileSync(join(repos.repository, "main"), "utf8"), "first")
  assert.equal(statSync(join(staged.cwd, "..")).mode & 0o077, 0)
  await assert.rejects(api.cancel(request), /Stale/)
  await assert.rejects(api.transfer(request), /Stale/)
  assert.throws(() => api.propose({ sessionId, source, target, work }), /owner/)
  staged.discard()
  assert.equal(existsSync(staged.cwd), false)
})

test("staged content survives even when the working file is reverted to HEAD", t => {
  const repos = repositories(t)
  writeFileSync(repos.file, "index only")
  repos.git("-C", repos.cwd, "add", "main")
  writeFileSync(repos.file, "second")
  assert.throws(() => captureGit(repos), /opt in/)
  const stage = stageGit(repos, captureGit({ ...repos, includeTracked: true }))
  assert.equal(repos.git("-C", stage.cwd, "show", ":main"), "index only")
  assert.equal(readFileSync(join(stage.cwd, "main"), "utf8"), "second")
})

test("local diff display settings do not change how staged and unstaged edits transfer", t => {
  const repos = repositories(t)
  const git = (...args) => repos.git("-C", repos.cwd, ...args)
  git("config", "color.ui", "always")
  git("config", "diff.noprefix", "true")
  git("config", "diff.context", "0")
  writeFileSync(repos.file, "before\nstaged\nafter\n")
  git("add", "main")
  writeFileSync(repos.file, "before\nunstaged\nafter\n")

  const stage = stageGit(repos, captureGit({ ...repos, includeTracked: true }))
  assert.equal(repos.git("-C", stage.cwd, "show", ":main"), "before\nstaged\nafter")
  assert.equal(readFileSync(join(stage.cwd, "main"), "utf8"), "before\nunstaged\nafter\n")
})

test("ownership changes require a synchronous, positive commit result", () => {
  for (const result of [undefined, Promise.resolve(true)]) {
    const authority = { read: () => ({ sessionId, owner: source }), compareAndSet: () => result }
    assert.throws(() => handoffs({ authority }).propose({ sessionId, source, target, work }), /ownership changed/)
  }
})

test("untracked files stay private and a corrupt bundle leaves no checkout behind", t => {
  const repos = repositories(t)
  const snapshot = captureGit(repos)
  writeFileSync(join(repos.cwd, "private"), "not staged")
  assert.throws(() => captureGit({ ...repos, includeTracked: true }), /untracked/)
  assert.throws(() => stageGit(repos, { ...snapshot, bundle: "AAAA" }))
  assert.throws(() => stageGit(repos, { ...snapshot, tip: "--help" }), /commit id/)
  assert.deepEqual(readdirSync(repos.parent).sort(), ["source", "target"])
})

test("failed, interrupted, changed or misdirected transfers restore only the original owner", async () => {
  for (const reason of ["failed", "interrupted", "changed", "misdirected"]) {
    const controller = new AbortController()
    let discarded = 0
    const { api, request, read } = fixture({
      stage({ id, digest }) {
        if (reason === "failed") throw new Error("offline")
        if (reason === "interrupted") controller.abort()
        return { id, digest, peer: reason === "misdirected" ? source : target }
      },
      discard() { discarded++ },
    })
    await api.accept(request)
    await assert.rejects(api.transfer({ ...request, signal: controller.signal, work: reason === "changed" ? {} : work }))
    assert.equal(discarded, 1)
    assert.equal(read().owner, source)
  }
})

test("cancellation prevents late replies from reviving a transfer", async () => {
  const wait = Promise.withResolvers()
  const { api, request, read } = fixture({ stage: () => wait.promise, discard() {} })
  const attempts = await Promise.allSettled([api.accept(request), api.accept(request)])
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1)
  const pending = api.transfer(request)
  const { id, digest } = read()
  await api.cancel(request)
  wait.resolve({ id, digest, peer: target })
  await assert.rejects(pending, /ownership changed/)
  assert.equal(read().owner, source)
})

test("T3 confirms a matching proposal only, without selecting a source thread", async () => {
  const input = { environmentId: target, projectId: "repo", continuationPrompt: "Keep going." }
  const proposal = { state: "proposed", environmentId: target }
  assert.deepEqual(await proposeT3Handoff((name, args) => {
    assert.equal(name, "t3_thread_handoff")
    assert.deepEqual(args, input)
    return { structuredContent: proposal }
  }, { ...input, threadId: "wrong" }), proposal)
  for (const response of [{ isError: true }, { structuredContent: { ...proposal, environmentId: "wrong" } }, { structuredContent: { state: "completed" } }])
    await assert.rejects(proposeT3Handoff(() => response, input), /did not confirm/)
})

test("rollback preserves cleanup across restart without reopening approval", async () => {
  for (const action of ["cancel", "transfer"]) {
    const attempts = []
    const { api, request, restart, read } = fixture({
      stage() { throw new Error("stage failed") },
      discard(record) {
        attempts.push(record)
        if (attempts.length === 1) throw new Error("offline")
      },
    })
    const accepted = await api.accept(request)
    await assert.rejects(api[action](request), /offline/)
    assert.equal(read().owner, source)
    const resumed = restart()
    await assert.rejects(resumed.accept(request))
    await assert.rejects(resumed.transfer(request))
    assert.throws(() => resumed.propose({ sessionId, source, target, work }))
    await resumed.cancel({ sessionId, id: request.id })
    assert.deepEqual(attempts, [accepted, accepted])
    assert.equal(read().owner, source)
    assert.equal(read().id, undefined)
    resumed.propose({ sessionId, source, target, work })
  }
})

test("stageGit uses alternates from both a standard repository and a linked worktree without copying hooks or remotes", t => {
  const repos = repositories(t)
  const worktree = join(repos.parent, "target-worktree")
  repos.git("-C", repos.repository, "worktree", "add", "-b", "wt-branch", worktree, repos.base)
  t.after(() => {
    try { repos.git("-C", repos.repository, "worktree", "remove", "--force", worktree) } catch {}
  })

  const hookMarker = join(repos.parent, "hook-ran")
  const hookDir = join(repos.repository, ".git", "hooks")
  mkdirSync(hookDir, { recursive: true })
  const hookFile = join(hookDir, "post-checkout")
  writeFileSync(hookFile, `#!/bin/sh\necho ran > "${hookMarker}"\n`)
  chmodSync(hookFile, 0o755)
  repos.git("-C", repos.repository, "remote", "add", "extra", "https://example.test/extra.git")

  writeFileSync(repos.file, "staged edit")
  repos.git("-C", repos.cwd, "add", "main")
  writeFileSync(repos.file, "working edit")
  const payload = captureGit({ ...repos, includeTracked: true })
  const expectedObjects = join(repos.git("-C", repos.repository, "rev-parse", "--path-format=absolute", "--git-common-dir"), "objects")

  for (const repository of [repos.repository, worktree]) {
    const staged = stageGit({ repository, parent: repos.parent }, payload)
    const alternatesPath = join(staged.cwd, ".git", "objects", "info", "alternates")
    assert.equal(readFileSync(alternatesPath, "utf8"), expectedObjects + "\n")
    assert.equal(statSync(alternatesPath).mode & 0o777, 0o600)
    assert.equal(existsSync(hookMarker), false)
    assert.equal(existsSync(join(staged.cwd, ".git", "hooks", "post-checkout")), false)
    assert.equal(repos.git("-C", staged.cwd, "remote"), "")
    assert.equal(repos.git("-C", staged.cwd, "for-each-ref"), "")
    assert.equal(repos.git("-C", staged.cwd, "rev-parse", "HEAD"), payload.tip)
    assert.equal(repos.git("-C", staged.cwd, "show", ":main"), "staged edit")
    assert.equal(readFileSync(join(staged.cwd, "main"), "utf8"), "working edit")
    staged.discard()
    assert.equal(existsSync(staged.cwd), false)
  }

  assert.equal(readFileSync(join(repos.repository, "main"), "utf8"), "first")
  assert.equal(readFileSync(join(worktree, "main"), "utf8"), "first")
})

test("stageGit supports empty bundle when tip equals base and preserves errors for invalid repo or base", t => {
  const repos = repositories(t)
  const cleanPayload = captureGit({ cwd: repos.repository, base: repos.base })
  assert.equal(cleanPayload.bundle, "")
  const staged = stageGit(repos, cleanPayload)
  assert.equal(repos.git("-C", staged.cwd, "rev-parse", "HEAD"), repos.base)
  assert.equal(readFileSync(join(staged.cwd, "main"), "utf8"), "first")
  staged.discard()

  const emptyDir = join(repos.parent, "not-a-repo")
  mkdirSync(emptyDir)
  assert.throws(() => stageGit({ repository: emptyDir, parent: repos.parent }, cleanPayload))
  assert.throws(() => stageGit({ repository: join(repos.parent, "missing"), parent: repos.parent }, cleanPayload))
  assert.throws(() => stageGit(repos, { ...cleanPayload, base: "0".repeat(40) }))
  assert.throws(() => stageGit(repos, { ...cleanPayload, tip: "0".repeat(40) }))
  assert.deepEqual(readdirSync(repos.parent).filter(name => name.startsWith("agent-")), [])
})

test("captureGit with includeTracked false rejects binary tracked edits without producing a diff", t => {
  const repos = repositories(t)
  const blob = join(repos.cwd, "blob.bin")
  writeFileSync(blob, Buffer.alloc(64 * 1024, 0x11))
  repos.git("-C", repos.cwd, "add", "blob.bin")
  repos.git("-C", repos.cwd, "commit", "-m", "add binary")

  const clean = captureGit(repos)
  assert.equal(clean.staged, "")
  assert.equal(clean.patch, "")

  writeFileSync(blob, Buffer.alloc(1024 * 1024, 0x22))
  assert.throws(() => captureGit(repos), /Commit changes or opt in to tracked edits\./)
})
