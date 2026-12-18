import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { routeDelivery } from "@everyplace/ai-automation"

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
