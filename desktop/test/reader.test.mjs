import assert from "node:assert/strict"
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import fsp from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { traySummary } from "../src/model.mjs"
import { createReader, serverOrigin } from "../reader.mjs"

const site = "https://example.test"
const key = "epq_" + crypto.randomUUID()
const report = { updatedAt: 123, accounts: [{ id: "sample" }] }

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-desktop-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "reader")
  const calls = []
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptStringAsync: async value => Buffer.from(Buffer.from(value).toString("base64")),
    decryptStringAsync: async data => ({ result: Buffer.from(data.toString(), "base64").toString() }),
  }
  const restart = () => createReader({
    file, storage,
    parse: input => { assert.deepEqual(input, report); return input },
    changed: snapshot => { assert.equal(JSON.stringify(snapshot).includes(key), false) },
  })
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options })
    return Response.json(report)
  })
  return { reader: await restart(), restart, storage, file, calls, fetch }
}

test("only an HTTPS origin and a scoped read key reach the summary endpoint", async t => {
  const { reader, calls, file, restart } = await setup(t)
  for (const value of ["http://example.test", "file:///tmp", "https://x@host", site + "/path", site + "?foo", site + "#x"]) {
    assert.throws(() => serverOrigin(value))
    const rejected = await reader.connect(value, key)
    assert.equal(rejected.status, "disconnected")
    assert.equal(rejected.field, "server")
  }
  assert.equal((await reader.connect(site, "provider-secret")).status, "disconnected")
  assert.equal(reader.get().field, "key")
  assert.equal(calls.length, 0)
  assert.equal((await reader.connect(site + "/", key)).status, "ready")
  assert.equal(calls.length, 1)
  const { url, options } = calls[0]
  assert.equal(url, site + "/api/teleproxy/v1/summary")
  assert.equal(options.headers.Authorization, "Bearer " + key)
  assert.equal(options.redirect, "error")
  assert.equal(options.method ?? "GET", "GET")
  assert.equal(readFileSync(file).includes(key), false)
  const restored = await restart()
  assert.deepEqual((await restored.refresh()).accounts, report.accounts)
  assert.equal((await restored.disconnect()).status, "disconnected")
  assert.equal(existsSync(file), false)
  await restored.refresh()
  assert.equal(calls.length, 2)
})

test("a rejected key is never saved and a failed refresh keeps only previously valid data", async t => {
  const { reader, file, fetch } = await setup(t)
  fetch.mock.mockImplementationOnce(async () => new Response(key, { status: 401 }))
  assert.equal((await reader.connect(site, key)).status, "unauthorized")
  assert.equal(existsSync(file), false)
  await reader.connect(site, key)
  fetch.mock.mockImplementationOnce(async () => Response.json({ secret: key }))
  const bad = await reader.refresh()
  assert.equal(bad.status, "error")
  assert.deepEqual(bad.accounts, report.accounts)
  assert.equal((await reader.refresh()).status, "ready")
  fetch.mock.mockImplementationOnce(async () => new Response("", { status: 403 }))
  assert.deepEqual((await reader.refresh()).accounts, [])
  assert.equal(reader.get().status, "unauthorized")
  assert.equal(reader.get().field, "key")
  assert.equal(existsSync(file), false)
})

test("locked storage cannot fall back to plaintext", async t => {
  const { reader, storage, file } = await setup(t)
  storage.isAsyncEncryptionAvailable = async () => false
  assert.equal((await reader.connect(site, key)).status, "disconnected")
  assert.equal(existsSync(file), false)
})

test("disconnect supersedes an unfinished connection", async t => {
  const { reader, fetch, file } = await setup(t)
  const { resolve, promise } = Promise.withResolvers()
  fetch.mock.mockImplementationOnce(() => promise)
  const request = reader.connect(site, key)
  await reader.disconnect()
  resolve(Response.json(report))
  assert.equal((await request).status, "disconnected")
  assert.equal(existsSync(file), false)
})

test("a rejected replacement preserves a locked connection for the next launch", async t => {
  const { reader, storage, file, restart, fetch } = await setup(t)
  await reader.connect(site, key)
  storage.isAsyncEncryptionAvailable = async () => false
  const locked = await restart()
  assert.match(locked.get().error, /unlock/i)
  storage.isAsyncEncryptionAvailable = async () => true
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 401 }))
  assert.equal((await locked.connect(site, "epq_" + crypto.randomUUID())).status, "unauthorized")
  assert.equal(existsSync(file), true)
  assert.equal((await (await restart()).refresh()).status, "ready")
})

test("a partial write cannot destroy the saved connection during replacement", async t => {
  const { reader, storage, file, restart } = await setup(t)
  await reader.connect(site, key)
  const saved = readFileSync(file)
  storage.isAsyncEncryptionAvailable = async () => false
  const locked = await restart()
  storage.isAsyncEncryptionAvailable = async () => true

  const write = fs.writeFileSync
  const failure = t.mock.method(fs, "writeFileSync", (path, data, options) => {
    write(path, data.subarray(0, 8), options)
    throw Object.assign(new Error("Disk full"), { code: "ENOSPC" })
  })
  syncBuiltinESMExports()
  t.after(() => {
    failure.mock.restore()
    syncBuiltinESMExports()
  })
  const result = await locked.connect(site, "epq_" + crypto.randomUUID())
  assert.match(result.error, /save/)
  assert.deepEqual(readFileSync(file), saved)
  assert.deepEqual(fs.readdirSync(dirname(file)), ["reader"])
  assert.equal((await (await restart()).refresh()).status, "ready")
})

test("manual and scheduled refreshes wait for the same report", async t => {
  const { reader, fetch } = await setup(t)
  await reader.connect(site, key)
  const { resolve, promise } = Promise.withResolvers()
  fetch.mock.mockImplementationOnce(() => promise)
  const first = reader.refresh()
  const second = reader.refresh()
  resolve(new Response(null, { status: 503 }))
  assert.equal((await first).status, "error")
  assert.equal((await second).status, "error")
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal((await reader.refresh()).status, "ready")
})

test("local reports stay offline, recover from bad data and never replace a saved profile", async t => {
  const { reader, restart, calls, file } = await setup(t)
  const local = join(dirname(file), "local-summary.json")
  writeFileSync(local, JSON.stringify(report))
  const offline = await restart()
  assert.equal((await offline.refresh()).local, true)
  assert.deepEqual(offline.get().accounts, report.accounts)
  writeFileSync(local, JSON.stringify({ secret: key }))
  assert.equal((await offline.refresh()).status, "error")
  assert.deepEqual(offline.get().accounts, report.accounts)
  writeFileSync(local, JSON.stringify(report))
  assert.equal((await offline.refresh()).status, "ready")
  assert.equal(calls.length, 0)
  await reader.connect(site, key)
  const connected = await restart()
  assert.equal((await connected.refresh()).server, site)
  assert.equal(calls.length, 2)
})

test("private details and aliases follow local account IDs across refresh and restart", async t => {
  const { reader, file, restart } = await setup(t)
  const details = { email: "row@example.org", tier: "Ultra", endsOn: "2027-01-04", benefits: ["API credit"] }
  const metadata = join(dirname(file), "account-details.json")
  writeFileSync(join(dirname(file), "local-summary.json"), JSON.stringify(report))
  writeFileSync(metadata, JSON.stringify({ sample: { ...details, secret: key } }))
  const offline = await restart()
  assert.deepEqual((await offline.refresh()).accounts[0].details, details)
  offline.setAlias("sample", "  Home  ")
  assert.equal(offline.get().accounts[0].alias, "Home")
  assert.equal((await offline.refresh()).accounts[0].alias, "Home")
  assert.throws(() => offline.setAlias("unknown", "Other"))
  assert.throws(() => offline.setAlias("sample", "x".repeat(49)))
  const reopened = await restart()
  assert.equal((await reopened.refresh()).accounts[0].alias, "Home")
  reopened.setAlias("sample", "")
  assert.equal(reopened.get().accounts[0].alias, undefined)
  for (const invalid of ["{", '{"sample":{"email":123}}']) {
    writeFileSync(metadata, invalid)
    assert.deepEqual((await reopened.refresh()).accounts, report.accounts)
  }
  writeFileSync(metadata, JSON.stringify({ sample: details }))
  assert.deepEqual((await reader.connect(site, key)).accounts, report.accounts)
  reader.setAlias("sample", "Work")
  assert.equal((await (await restart()).refresh()).accounts[0].alias, "Work")
  reader.disconnect()
  assert.deepEqual((await reader.connect(site, "epq_" + crypto.randomUUID())).accounts, report.accounts)
})

test("refresh sends If-None-Match and handles 304 Not Modified without reparsing or emitting", async t => {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-desktop-etag-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "reader")
  let parses = 0
  const changes = []
  const calls = []
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptStringAsync: async value => Buffer.from(Buffer.from(value).toString("base64")),
    decryptStringAsync: async data => ({ result: Buffer.from(data.toString(), "base64").toString() }),
  }
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options })
    if (calls.length === 1) return Response.json(report, { headers: { etag: 'W/"v1"' } })
    if (calls.length === 2) return new Response(null, { status: 304, headers: { etag: 'W/"v1"' } })
    if (calls.length === 3) return new Response(null, { status: 503 })
    return new Response(null, { status: 304, headers: { etag: 'W/"v1"' } })
  })
  const reader = await createReader({
    file, storage,
    parse: input => { parses++; return input },
    changed: snapshot => changes.push(snapshot.status),
  })
  assert.equal((await reader.connect(site, key)).status, "ready")
  assert.equal(parses, 1)
  assert.deepEqual(changes, ["ready"])

  // Matching 304 while ready skips parse and changed notification.
  assert.equal((await reader.refresh()).status, "ready")
  assert.equal(calls[1].options.headers["If-None-Match"], 'W/"v1"')
  assert.equal(parses, 1)
  assert.deepEqual(changes, ["ready"])

  // Transient error followed by 304 recovers to ready without reparsing.
  assert.equal((await reader.refresh()).status, "error")
  assert.equal((await reader.refresh()).status, "ready")
  assert.equal(calls[3].options.headers["If-None-Match"], 'W/"v1"')
  assert.equal(parses, 1)
  assert.deepEqual(changes, ["ready", "error", "ready"])
  assert.equal(fetch.mock.callCount(), 4)
})

test("a ready 304 refreshes the tray when a Codex reading expires", async t => {
  const { storage, file, fetch } = await setup(t)
  let now = 1000
  const account = { provider: "codex", plan: "pro", state: "ready", checkedAt: now, week: { left: 80, renews: null } }
  fetch.mock.mockImplementationOnce(() => Response.json({ updatedAt: now, accounts: [account] }, { headers: { etag: '"v1"' } }))
  const titles = []
  const updateTitle = state => titles.push(traySummary(state, now).title)
  const reader = await createReader({ file, storage, parse: data => data, changed: updateTitle, revalidated: updateTitle })
  const snapshot = await reader.connect(site, key)
  assert.deepEqual(titles, ["Codex 80%"])
  now += 360_001
  fetch.mock.mockImplementationOnce(() => new Response(null, { status: 304 }))
  assert.equal(await reader.refresh(), snapshot)
  assert.deepEqual(titles, ["Codex 80%", ""])
})

test("local stat cache skips unchanged polls, bypasses racy <20ms writes, tracks details and clears on error", async t => {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-desktop-local-cache-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "reader")
  const local = join(dir, "local-summary.json")
  const metadata = join(dir, "account-details.json")
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptStringAsync: async value => Buffer.from(Buffer.from(value).toString("base64")),
    decryptStringAsync: async data => ({ result: Buffer.from(data.toString(), "base64").toString() }),
  }
  let parses = 0
  let failNextParse = false
  const changes = []
  const revalidations = []
  const v1 = { updatedAt: 1, accounts: [{ id: "aaaa" }] }
  const v2 = { updatedAt: 2, accounts: [{ id: "bbbb" }] }
  assert.equal(JSON.stringify(v1).length, JSON.stringify(v2).length)
  writeFileSync(local, JSON.stringify(v1))

  const reader = await createReader({
    file,
    storage,
    parse: input => {
      parses++
      if (failNextParse) {
        failNextParse = false
        throw new Error("boom")
      }
      return input
    },
    changed: snapshot => changes.push(snapshot.status),
    revalidated: snapshot => revalidations.push(snapshot.status),
  })

  // Anchor scans to file timestamps so a slow runner cannot skip the racy window.
  function writtenAt(path) {
    const { mtimeMs, ctimeMs } = fs.statSync(path)
    return Math.ceil(Math.max(mtimeMs, ctimeMs))
  }
  let now = writtenAt(local)
  t.mock.method(Date, "now", () => now)

  // Immediate <20ms overwrite (same byte size) bypasses stat cache.
  const first = await reader.refresh()
  assert.equal(first.accounts[0].id, "aaaa")
  writeFileSync(local, JSON.stringify(v2))
  now = writtenAt(local)
  const second = await reader.refresh()
  assert.equal(second.accounts[0].id, "bbbb")
  assert.equal(parses, 2)
  assert.deepEqual(changes, ["ready", "ready"])
  assert.deepEqual(revalidations, [])

  // Once settled past 20ms, an unchanged poll skips parse/changed and calls revalidated.
  now += 30
  const settledSnapshot = await reader.refresh()
  assert.equal(parses, 3)
  assert.deepEqual(changes, ["ready", "ready", "ready"])
  const cached = await reader.refresh()
  assert.equal(cached, settledSnapshot)
  assert.equal(parses, 3)
  assert.deepEqual(changes, ["ready", "ready", "ready"])
  assert.deepEqual(revalidations, ["ready"])

  // Creating, editing and deleting account-details.json each invalidate the cache.
  writeFileSync(metadata, JSON.stringify({ bbbb: { tier: "Pro" } }))
  now = writtenAt(metadata)
  const withDetails = await reader.refresh()
  assert.deepEqual(withDetails.accounts[0].details, { tier: "Pro" })
  assert.equal(parses, 4)

  now += 30
  const detailsSettled = await reader.refresh()
  assert.equal(parses, 5)
  assert.equal(await reader.refresh(), detailsSettled)
  assert.equal(parses, 5)
  assert.deepEqual(revalidations, ["ready", "ready"])

  writeFileSync(metadata, JSON.stringify({ bbbb: { tier: "Max" } }, null, 2))
  const editedDetails = await reader.refresh()
  assert.deepEqual(editedDetails.accounts[0].details, { tier: "Max" })
  assert.equal(parses, 6)

  rmSync(metadata)
  const deletedDetails = await reader.refresh()
  assert.equal(deletedDetails.accounts[0].details, undefined)
  assert.equal(parses, 7)
  // local is already settled and missing details is settled, so the next poll hits the cache immediately.
  assert.equal(await reader.refresh(), deletedDetails)
  assert.equal(parses, 7)
  assert.deepEqual(revalidations, ["ready", "ready", "ready"])

  // Errors clear cached stamps so recovery always re-reads even when the file is restored.
  writeFileSync(local, "{bad")
  assert.equal((await reader.refresh()).status, "error")
  writeFileSync(local, JSON.stringify(v2))
  assert.equal((await reader.refresh()).status, "ready")
  assert.equal(parses, 8)

  // Parse error on a settled file clears cached stamps so recovery re-reads the exact same file.
  writeFileSync(local, JSON.stringify(v1, null, 2))
  now = writtenAt(local) + 30
  failNextParse = true
  assert.equal((await reader.refresh()).status, "error")
  assert.equal((await reader.refresh()).accounts[0].id, "aaaa")
  assert.equal(parses, 10)
})

test("a details file that fails to read once comes back on the next refresh", async t => {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-desktop-details-retry-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const metadata = join(dir, "account-details.json")
  writeFileSync(join(dir, "local-summary.json"), JSON.stringify(report))
  writeFileSync(metadata, JSON.stringify({ sample: { tier: "Pro" } }))
  // Both files have to be old enough for the cache to trust them.
  await new Promise(resolve => setTimeout(resolve, 30))
  const open = () => createReader({ file: join(dir, "reader"), storage: {}, parse: input => input, changed() {} })
  const expected = await (await open()).refresh()
  assert.deepEqual(expected.accounts, [{ id: "sample", details: { tier: "Pro" } }])

  const { readFile } = fsp
  let code
  let reads = 0
  const mock = t.mock.method(fsp, "readFile", async (path, ...args) => {
    if (path !== metadata) return readFile(path, ...args)
    reads++
    if (code) throw Object.assign(new Error(code), { code })
    return readFile(path, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  for (code of ["EMFILE", "EACCES", "EBUSY"]) {
    const reader = await open()
    const failed = await reader.refresh()
    assert.equal(failed.status, "ready")
    assert.deepEqual(failed.accounts, [{ id: "sample" }])
    code = undefined
    reads = 0
    const recovered = await reader.refresh()
    assert.deepEqual(recovered, expected)
    // The good read is cached again.
    assert.equal(await reader.refresh(), recovered)
    assert.equal(reads, 1)
  }
})
