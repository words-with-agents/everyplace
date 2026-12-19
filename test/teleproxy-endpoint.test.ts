import assert from "node:assert/strict"
import test from "node:test"
import { safeParse } from "valibot"
import { claimPairing, createPairing, createWorkspace, getWorkspace, setPrimary } from "../server/utils/everyplace.ts"
import { EndpointBody, proxyEndpoint } from "../server/utils/teleproxy-endpoint.ts"
import operations from "../server/operations/everyplace.ts"
import { testDb, testKeys } from "./helpers.ts"

const endpoint = { hostname: "models.example.org", address: "203.0.113.4" }

test("only subdomains and literal DNS targets belong in the plan", () => {
  const valid = (overrides: object) => safeParse(EndpointBody, { machineId: "mc_a", endpoint: { ...endpoint, ...overrides } }).success
  for (const hostname of ["example.com", "*.example.com", "https://models.example.com", "models.example.com:81", "models.example.com\n{", "203.0.113.1"])
    assert.equal(valid({ hostname }), false)
  for (const address of ["https://example.org", "proxy.workers.dev", "203.0.113.1:8080", "fe80::1%eth0"])
    assert.equal(valid({ address }), false)
  assert.equal(valid({ apiKey: "secret" }), false)
  assert.equal(valid(endpoint), true)
  assert.equal(valid({ address: "2001:db8::1" }), true)
})

test("direct DNS stays bound to its primary and outside workspace sync", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const pair = async (name: string) => (await claimPairing(db, testKeys(db), (await createPairing(db, "owner", id)).code, name)).machineId
  const first = await pair("One")
  const second = await pair("Two")
  const read = () => proxyEndpoint(db, "owner", id, "owner")
  const save = (machineId: string, value: typeof endpoint | null) => proxyEndpoint(db, "owner", id, "owner", { machineId, endpoint: value })
  assert.equal((await read()).machineId, null)
  await assert.rejects(save(first, endpoint), { status: 409 })
  await setPrimary(db, "owner", id, first, null)
  for (const edit of [undefined, { machineId: first, endpoint }]) {
    await assert.rejects(proxyEndpoint(db, "owner", id, "", edit), { status: 403 })
    await assert.rejects(proxyEndpoint(db, "other", id, "other", edit), { status: 404 })
  }
  const plan = (await save(first, endpoint)).endpoint!
  assert.deepEqual(plan.dns, { type: "A", name: endpoint.hostname, content: endpoint.address, proxied: false })
  assert.equal(plan.gateway, "https://models.example.org")
  assert.match(plan.caddyfile, /127\.0\.0\.1:8317/)
  assert.doesNotMatch(plan.caddyfile, /management|\/v1\/\*/)
  assert.doesNotMatch(JSON.stringify(await getWorkspace(db, "owner", id)), /models\.example/)
  await setPrimary(db, "owner", id, second, first)
  await assert.rejects(save(first, null), { status: 409 })
  assert.equal((await read()).endpoint, null)
  assert.equal((await save(second, { ...endpoint, address: "2001:db8::1" })).endpoint?.dns.type, "AAAA")
  await setPrimary(db, "owner", id, first, second)
  assert.deepEqual((await read()).endpoint, plan)
  await save(first, null)
  assert.equal((await read()).endpoint, null)
})

test("ViteHub lets agents read the plan and requires confirmation for changes", async () => {
  const read = operations.find(o => o.name === "everyplace.endpoint")
  const write = operations.find(o => o.name === "everyplace.set-endpoint")!
  assert.equal(read?.kind, "read")
  assert.equal(write.kind, "destructive")
  assert.equal(write.exclude?.mcp, undefined)
  const input = { id: "ws_test", machineId: "mc_a", endpoint }
  const validate = (value: unknown) => write.input["~standard"].validate(value)
  assert.ok(!(await validate(input)).issues)
  assert.ok(!(await validate({ ...input, endpoint: null })).issues)
  assert.ok((await validate({ ...input, apiKey: "secret" })).issues)
  assert.ok((await validate({ ...input, machineId: undefined })).issues)
})
