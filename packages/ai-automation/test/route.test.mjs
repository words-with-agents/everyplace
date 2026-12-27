import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { closeAutomationStores, routeDelivery } from "@everyplace/ai-automation"

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "automation-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  return { file: join(root, "events.sqlite"), scope: "account", subject: "org/repo#1", delivery: "comment-1" }
}

const ok = { status: "delivered", session: "t3:thread", via: "t3" }

test("concurrent comments queue behind creation and replays return the original receipt", async t => {
  const input = setup(t)
  const seen = []
  const send = async session => {
    seen.push(session)
    await new Promise(resolve => setImmediate(resolve))
    return ok
  }
  const next = { ...input, delivery: "comment-2" }
  const receipts = await Promise.all([input, next, input].map(event => routeDelivery(event, send)))
  assert.deepEqual(receipts, [ok, ok, ok])
  assert.deepEqual(seen, [null, ok.session])
  assert.equal(statSync(input.file).mode & 0o777, 0o600)
  const replay = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { routeDelivery } from "@everyplace/ai-automation"; console.log(JSON.stringify(await routeDelivery(JSON.parse(process.argv[1]), () => process.exit(1))))', JSON.stringify(next),
  ], { cwd: new URL("..", import.meta.url), encoding: "utf8" })
  assert.equal(replay.status, 0, replay.stderr)
  assert.deepEqual(JSON.parse(replay.stdout), ok)
})

test("isolated subjects and grants never inherit another session, and a known miss can retry", async t => {
  const input = setup(t)
  const fresh = session => { assert.equal(session, null); return ok }
  await routeDelivery(input, () => ({ status: "failed" }))
  await routeDelivery(input, fresh)
  await routeDelivery({ ...input, scope: "other account" }, fresh)
  await routeDelivery({ ...input, subject: "org/repo#2", delivery: "comment-2" }, fresh)
  await routeDelivery({ ...input, delivery: "gone" }, id => { assert.equal(id, ok.session); return { status: "gone" } })
  await routeDelivery({ ...input, delivery: "comment-3" }, fresh)
  await assert.rejects(routeDelivery({ ...input, subject: "" }, assert.fail))
})

test("uncertain sends, crashes and cross-process races never repeat a dispatch", async t => {
  const input = setup(t)
  const unknown = { status: "uncertain" }
  await assert.rejects(routeDelivery(input, () => { throw new Error("disconnect") }), /disconnect/)
  assert.deepEqual(await routeDelivery(input, assert.fail), unknown)
  const next = { ...input, subject: "other", delivery: "next" }
  const child = script => spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { routeDelivery } from "@everyplace/ai-automation"; const input = JSON.parse(process.argv[1]); ' + script, JSON.stringify(next),
  ], { cwd: new URL("..", import.meta.url), encoding: "utf8" })
  const race = await routeDelivery({ ...next, delivery: "first" }, () => {
    const other = child('const receipt = await routeDelivery(input, () => process.exit(1)); console.log(receipt.status)')
    assert.equal(other.status, 0, other.stderr)
    assert.equal(other.stdout.trim(), "busy")
    return ok
  })
  assert.deepEqual(race, ok)
  assert.equal(child("await routeDelivery(input, () => process.exit(7))").status, 7)
  assert.deepEqual(await routeDelivery(next, assert.fail), unknown)
  assert.deepEqual(await routeDelivery({ ...next, delivery: "later" }, assert.fail), { status: "blocked" })
})

test("host bindings survive restart privately and a lost receipt blocks later events", async t => {
  const input = setup(t)
  assert.deepEqual(await routeDelivery(input, () => ({ ...ok, binding: "project-hash" })), ok)
  const next = { ...input, delivery: "comment-2" }
  await routeDelivery(next, (id, binding) => {
    assert.equal(id, ok.session)
    assert.equal(binding, "project-hash")
    return { status: "uncertain" }
  })
  assert.deepEqual(await routeDelivery(next, assert.fail), { status: "uncertain" })
  assert.deepEqual(await routeDelivery({ ...input, delivery: "third" }, assert.fail), { status: "blocked" })
})

test("pooled WAL store recovers after file deletion and handles a 50-delivery burst cleanly", async t => {
  const input = setup(t)
  t.after(() => closeAutomationStores(input.file))
  const first = await routeDelivery(input, () => ok)
  assert.deepEqual(first, ok)

  const check = new DatabaseSync(input.file, { readOnly: true })
  assert.equal(check.prepare("PRAGMA journal_mode").get().journal_mode, "wal")
  assert.ok(check.prepare("SELECT at FROM store_maintenance").get().at)
  check.close()

  // Unlink the database while the pooled handle is still warm; the next call must reopen cleanly.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(input.file + suffix, { force: true })
  let dispatches = 0
  const burst = await Promise.all(Array.from({ length: 50 }, (_, i) =>
    routeDelivery(
      { ...input, subject: `org/repo#${i % 5}`, delivery: `burst-${i}` },
      session => {
        dispatches++
        return { status: "delivered", session: session ?? `t3:s-${i % 5}`, via: "t3" }
      },
    ),
  ))
  assert.equal(dispatches, 50)
  assert.equal(burst.length, 50)
  for (let i = 0; i < 50; i++) {
    assert.deepEqual(burst[i], { status: "delivered", session: `t3:s-${i % 5}`, via: "t3" })
  }
  // Replaying any burst delivery returns the stored receipt without dispatching again.
  assert.deepEqual(
    await routeDelivery({ ...input, subject: "org/repo#0", delivery: "burst-0" }, assert.fail),
    { status: "delivered", session: "t3:s-0", via: "t3" },
  )
  // A short-lived child process exits promptly without hanging on the idle-close timer.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { routeDelivery } from "@everyplace/ai-automation"; console.log(JSON.stringify(await routeDelivery(JSON.parse(process.argv[1]), () => ({ status: "delivered", session: "t3:child", via: "t3" }))))',
    JSON.stringify({ ...input, subject: "org/repo#child", delivery: "child-1" }),
  ], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 5000 })
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), { status: "delivered", session: "t3:child", via: "t3" })
  // Parent's pooled handle immediately sees the child's WAL commit.
  assert.deepEqual(
    await routeDelivery({ ...input, subject: "org/repo#child", delivery: "child-1" }, assert.fail),
    { status: "delivered", session: "t3:child", via: "t3" },
  )
})

test("in-flight async dispatch >300ms keeps pooled WAL handle open without mid-flight close, and child exits promptly", async t => {
  const input = setup(t)
  t.after(() => closeAutomationStores(input.file))

  // First warm up the store, then run a >300ms dispatch and a shorter concurrent dispatch on a second subject.
  assert.deepEqual(await routeDelivery(input, () => ok), ok)
  const walFile = `${input.file}-wal`
  let walOpenDuringLongDispatch = false

  const longDispatch = routeDelivery({ ...input, subject: "org/repo#long", delivery: "long-1" }, async () => {
    await new Promise(resolve => setTimeout(resolve, 350))
    // While the handle stays pinned open in WAL mode, the -wal file remains present (no 250ms idle close/checkpoint).
    walOpenDuringLongDispatch = existsSync(walFile)
    return { status: "delivered", session: "t3:long", via: "t3" }
  })
  const shortDispatch = routeDelivery({ ...input, subject: "org/repo#short", delivery: "short-1" }, async () => {
    await new Promise(resolve => setTimeout(resolve, 50))
    return { status: "delivered", session: "t3:short", via: "t3" }
  })

  const [longReceipt, shortReceipt] = await Promise.all([longDispatch, shortDispatch])
  assert.deepEqual(longReceipt, { status: "delivered", session: "t3:long", via: "t3" })
  assert.deepEqual(shortReceipt, { status: "delivered", session: "t3:short", via: "t3" })
  assert.equal(walOpenDuringLongDispatch, true)

  // Unlink mid-dispatch still recovers cleanly on commit and persists the route in the recreated DB.
  const midUnlink = await routeDelivery({ ...input, subject: "org/repo#unlink", delivery: "unlink-1" }, async () => {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(input.file + suffix, { force: true })
    return { status: "delivered", session: "t3:reopened", via: "t3" }
  })
  assert.deepEqual(midUnlink, { status: "delivered", session: "t3:reopened", via: "t3" })
  let resumedSession = null
  const afterUnlink = await routeDelivery({ ...input, subject: "org/repo#unlink", delivery: "unlink-2" }, session => {
    resumedSession = session
    return { status: "delivered", session, via: "t3" }
  })
  assert.equal(resumedSession, "t3:reopened")
  assert.deepEqual(afterUnlink, { status: "delivered", session: "t3:reopened", via: "t3" })

  // A short-lived child process must exit quickly despite IDLE_CLOSE_MS = 60_000 (.unref() + beforeExit).
  const started = performance.now()
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { routeDelivery } from "@everyplace/ai-automation"; console.log(JSON.stringify(await routeDelivery(JSON.parse(process.argv[1]), () => ({ status: "delivered", session: "t3:fast-exit", via: "t3" }))))',
    JSON.stringify({ ...input, subject: "org/repo#fast-exit", delivery: "fast-exit-1" }),
  ], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 5000 })
  assert.equal(child.status, 0, child.stderr)
  assert.ok(performance.now() - started < 4000, "child process waited on idle timer")
  assert.deepEqual(JSON.parse(child.stdout), { status: "delivered", session: "t3:fast-exit", via: "t3" })
})
