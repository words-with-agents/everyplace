import assert from "node:assert/strict"
import { test } from "node:test"
import * as v from "valibot"
import { deviceSync, getWorkspace, machineFromToken, setDiscovery } from "../server/utils/everyplace.ts"
import { TailscaleBody } from "../server/utils/everyplace-schemas.ts"
import { privateWorkspaces, testDb, pairComputer, byId } from "./helpers.ts"
import { reportTailscaleFromToken } from "../server/utils/device-inline.ts"

const peer = { id: "a".repeat(32), name: "desktop", online: true }

test("only the chosen computer can publish peers, and a disconnect invalidates in-flight reports", async () => {
  const db = testDb()
  const [personal, work] = await privateWorkspaces(db, "owner")
  const workspaceId = personal!.id
  const pair = async (id: string) => pairComputer(db, "owner", id, "Laptop")
  const { token, machineId } = await pair(workspaceId)
  const other = await pair(work!.id)
  const sync = async () => deviceSync(db, await machineFromToken(db, `Bearer ${token}`), { applied: 0, since: 0 })
  const view = async (id = workspaceId) => (await getWorkspace(db, "owner", id)).machines[0]!.tailscale
  assert.equal(await view(), null)
  assert.ok(!("discoveryId" in await sync()))
  await assert.rejects(setDiscovery(db, "intruder", workspaceId, machineId, true), { status: 404 })
  await assert.rejects(setDiscovery(db, "owner", work!.id, machineId, true), { status: 404 })
  await setDiscovery(db, "owner", workspaceId, machineId, true)
  const poll = await sync()
  assert.ok("discoveryId" in poll && poll.discoveryId)
  const report = { discoveryId: poll.discoveryId, peers: [peer] }
  assert.deepEqual(await reportTailscaleFromToken(db, byId(other.machineId), report), { shared: false })
  assert.deepEqual(await reportTailscaleFromToken(db, byId(machineId), report), { shared: true })
  assert.equal(await view(work!.id), null)
  assert.deepEqual((await view())?.peers, [peer])
  assert.doesNotMatch(JSON.stringify(await sync()), /desktop/)
  await setDiscovery(db, "owner", workspaceId, machineId, false)
  assert.equal(await view(), null)
  await setDiscovery(db, "owner", workspaceId, machineId, true)
  assert.deepEqual(await reportTailscaleFromToken(db, byId(machineId), report), { shared: false })
  assert.deepEqual(await view(), { checkedAt: null, peers: null })
})

test("discovery rejects network addresses, extra fields, duplicate IDs and oversized lists", () => {
  const valid = (peers: unknown) => v.is(TailscaleBody, { discoveryId: "ts_abc", peers })
  assert.ok(valid([peer]))
  assert.ok(valid([{ ...peer, name: "MacBook Air" }]))
  assert.ok(valid(null))
  for (const name of ["100.64.0.2", "fd7a:115c::1", "MacBook 100.64.0.2", "MacBook\nAir", " Air", "Air ", "a".repeat(64)])
    assert.ok(!valid([{ ...peer, name }]))
  assert.ok(!valid([{ ...peer, ip: "100.64.0.2" }]))
  assert.ok(!valid([peer, peer]))
  assert.ok(!valid(Array.from({ length: 101 }, (_, index) => ({ ...peer, id: String(index).padStart(32, "0") }))))
})
