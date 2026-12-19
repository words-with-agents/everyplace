import assert from "node:assert/strict"
import test from "node:test"
import { exportPKCS8, generateKeyPair, jwtVerify, SignJWT } from "jose"
import { toJsonSchema } from "@valibot/to-json-schema"
import { parse } from "valibot"
import { user } from "../server/databases/default/auth.ts"
import operations from "../server/operations/everyplace.ts"
import { claimPairing, createPairing, createWorkspace, getWorkspace, setPrimary } from "../server/utils/everyplace.ts"
import { testDb, testKeys } from "./helpers.ts"

const repo = { repository: "acme/site", repositoryId: "123", ownerId: "42" }

test("Actions MCP and CLI accept a scoped grant and gate both changes", async () => {
  const grant = { id: "ws_test", machineId: "mc_a", ...repo }
  for (const [name, kind, input] of [
    ["actions-access", "read", { id: grant.id }],
    ["grant-actions-access", "destructive", grant],
    ["revoke-actions-access", "destructive", { id: grant.id, machineId: grant.machineId, repositoryId: repo.repositoryId }],
  ] as const) {
    const operation = operations.find(o => o.name === "everyplace." + name)
    assert.equal(operation?.kind, kind)
    assert.ok(operation)
    assert.equal(operation.exclude?.mcp, undefined)
    assert.equal(operation.exclude?.cli, undefined)
    const schema = toJsonSchema(operation.input)
    assert.equal(schema.additionalProperties, false)
    assert.deepEqual(new Set(schema.required), new Set(Object.keys(input)))
    const validate = (value: unknown) => operation.input["~standard"].validate(value)
    assert.ok(!(await validate(input)).issues)
    assert.ok((await validate({ ...input, token: "private" })).issues)
    assert.ok((await validate({ ...input, repositoryId: "*" })).issues)
    assert.ok((await validate({ ...input, workflow: "../other.yml" })).issues)
  }
})

test("only the approved repository, workflow, branch and primary can exchange an Actions identity", async () => {
  assert.ok(operations.some(o => o.name === "everyplace.actions-access"))
  const { ActionsGrant, actionsAccess, changeActionsAccess } = await import("../server/utils/teleproxy-actions.ts")
  const { exchangeActionsToken } = await import("../server/utils/teleproxy-exchange.ts")
  const db = testDb()
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true })
  const { id } = await createWorkspace(db, "owner", "Personal")
  const { machineId } = await claimPairing(db, testKeys(db), (await createPairing(db, "owner", id)).code, "Server")
  const grant = parse(ActionsGrant, { id, machineId, ...repo })
  const read = () => actionsAccess(db, "owner", "owner", { id }, true)
  const allow = () => changeActionsAccess(db, "owner", "owner", grant)
  await assert.rejects(allow(), { status: 409 })
  await setPrimary(db, "owner", id, machineId, null)
  await assert.rejects(changeActionsAccess(db, "other", "other", grant), { status: 404 })
  await assert.rejects(changeActionsAccess(db, "owner", "", grant), { status: 403 })
  await assert.rejects(actionsAccess(db, "owner", "", { id }, true), { status: 403 })
  await allow()
  await assert.rejects(allow(), { status: 409 })
  const { audience, step } = await read()
  assert.match(step, /::add-mask::/)
  assert.ok(step.includes(audience))
  assert.doesNotMatch(JSON.stringify(await getWorkspace(db, "owner", id)), /acme\/site/)
  const github = await generateKeyPair("RS256")
  const server = await generateKeyPair("EdDSA", { extractable: true })
  const key = btoa(await exportPKCS8(server.privateKey))
  const now = Math.floor(Date.now() / 1000)
  async function exchange(overrides = {}, member = true, signingKey = key) {
    const jwt = await new SignJWT({
      iss: "https://token.actions.githubusercontent.com", aud: audience, iat: now, exp: now + 300,
      repository: repo.repository, repository_id: repo.repositoryId, repository_owner_id: repo.ownerId,
      event_name: "workflow_dispatch", ref: "refs/heads/main", run_id: "456",
      workflow_ref: "acme/site/.github/workflows/pullfrog.yml@refs/heads/main", ...overrides,
    }).setProtectedHeader({ alg: "RS256" }).sign(github.privateKey)
    return exchangeActionsToken(db, id, "Bearer " + jwt, "owner", () => member, signingKey, async () => github.publicKey)
  }
  for (const override of [
    { iss: "elsewhere" }, { aud: audience + "1" }, { exp: now - 60 }, { repository_id: "124" },
    { repository_owner_id: "43" }, { repository: "acme/other" }, { ref: "refs/heads/topic" },
    { event_name: "pull_request_target" }, { workflow_ref: "acme/site/.github/workflows/other.yml@refs/heads/main" },
  ]) await assert.rejects(exchange(override), { status: 403 })
  await assert.rejects(exchange({}, false), { status: 403 })
  await assert.rejects(exchange({}, true, ""), { status: 503 })
  assert.equal((await read()).grants[0]?.lastRunId, null)
  const { token } = await exchange({ iat: now + 5 })
  const { payload } = await jwtVerify(token, server.publicKey, { audience: machineId, issuer: "everyplace-actions", typ: "teleproxy+jwt" })
  assert.equal(payload.repositoryId, "123")
  assert.equal(payload.runId, "456")
  assert.equal(payload.exp! - payload.iat!, 7200)
  assert.equal((await read()).grants[0]?.lastRunId, "456")
  await setPrimary(db, "owner", id, null, machineId)
  assert.equal((await read()).grants[0]?.active, false)
  await assert.rejects(exchange(), { status: 403 })
  await changeActionsAccess(db, "owner", "owner", { id, machineId, repositoryId: "123" })
  await setPrimary(db, "owner", id, machineId, null)
  await assert.rejects(exchange(), { status: 403 })
  assert.deepEqual((await read()).grants, [])
})
