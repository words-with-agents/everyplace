import assert from "node:assert/strict"
import { test } from "node:test"
import { sql } from "drizzle-orm"
import { defaultKeyHasher } from "@better-auth/api-key"
import type { OrganizationList, OrganizationMembers } from "../shared/organizations.ts"
import { apikey, organization, user } from "../server/databases/default/auth.ts"
import { organizationTokens, skillTokens } from "../server/databases/default/everyplace.ts"
import { createOrganization, organizationRequest } from "../server/utils/organizations.ts"
import { organizationCliUser, readAgentRelease, skillToken } from "../server/utils/skill-access.ts"
import { skillLibrary, skillTokenRequest } from "../server/utils/skill-library.ts"
import { sha256 } from "../server/utils/tokens.ts"
import { privateWorkspaces, seededDb, testAuth, testDb, testKeys } from "./helpers.ts"

const slug = "design"
const folder = { name: "review", body: "---\nname: review\ndescription: Check a page\n---\nCheck it.", files: { "a.md": "one" } }
const list = { action: "list" } as const
const legacy = () => "ep_" + crypto.randomUUID() + crypto.randomUUID()

/** An owner with a private profile, a personal skill, and an organization with one published skill. */
async function owner(db: ReturnType<typeof testDb>) {
  await db.insert(user).values({ id: "owner", name: "owner", email: "owner@example.org", emailVerified: true })
  const [profile, other] = await privateWorkspaces(db, "owner")
  const auth = testAuth(db)
  await createOrganization(auth.api, "owner", slug)
  const signedIn = auth.as("owner")
  const run = (input: Parameters<typeof organizationRequest>[4]) => organizationRequest(db, signedIn, "owner", profile!.id, input)
  const { itemId: orgItem } = await run({ action: "skills", slug, input: { action: "publish", ...folder } }) as { itemId: string }
  const { itemId: personalItem } = await (await skillLibrary(db, "owner", profile!.id)).run({ action: "publish", ...folder })
  const [org] = await db.select({ id: organization.id }).from(organization)
  return { run, profile: profile!.id, other: other!.id, orgItem, personalItem, orgId: org!.id }
}

test("CLI, agent and skill tokens are API keys of their own config", async () => {
  const db = testDb()
  const keys = testKeys(db)
  const { run, profile, orgItem, personalItem } = await owner(db)
  const cli = await run({ action: "cli-token" }) as { id: string; token: string }
  const agent = await run({ action: "agent-token", slug, name: "Bot", itemIds: [orgItem] }) as { id: string; token: string }
  const skill = await skillTokenRequest(db, keys, "owner", profile, { action: "token", itemId: personalItem })
  const rows = await db.select({ id: apikey.id, configId: apikey.configId, key: apikey.key }).from(apikey)
  for (const [token, configId] of [[cli, "cli"], [agent, "agent"], [skill, "skill"]] as const) {
    assert.match(token.token, /^ep_[A-Za-z]{64}$/)
    assert.deepEqual(rows.find(row => row.id === token.id), { id: token.id, configId, key: await defaultKeyHasher(token.token) })
  }
  assert.equal((await organizationCliUser(db, keys, "Bearer " + cli.token, profile, list)).userId, "owner")
  assert.equal((await readAgentRelease(db, keys, "Bearer " + agent.token, orgItem, 1)).itemId, orgItem)
  assert.equal((await skillToken(db, keys, "Bearer " + skill.token)).itemId, personalItem)
  assert.deepEqual((await run(list) as OrganizationList).cliTokens.map(token => token.id), [cli.id])
  assert.deepEqual((await run({ action: "members", slug }) as OrganizationMembers).tokens, [{ id: agent.id, name: "Bot", itemIds: [orgItem] }])
  assert.deepEqual((await (await skillLibrary(db, "owner", profile)).list()).tokens.map(({ id, itemId }) => ({ id, itemId })), [{ id: skill.id, itemId: personalItem }])
})

test("a disabled or expired token key gets 401, and revoking reaches only its own profile", async () => {
  for (const revoke of [
    (db: ReturnType<typeof testDb>) => db.update(apikey).set({ enabled: false }),
    (db: ReturnType<typeof testDb>) => db.update(apikey).set({ expiresAt: new Date(Date.now() - 1000) }),
  ]) {
    const db = testDb()
    const keys = testKeys(db)
    const { run, profile, orgItem } = await owner(db)
    const cli = await run({ action: "cli-token" }) as { token: string }
    const agent = await run({ action: "agent-token", slug, name: "Bot", itemIds: [orgItem] }) as { token: string }
    const skill = await skillTokenRequest(db, keys, "owner", profile, { action: "token" })
    await revoke(db)
    await assert.rejects(organizationCliUser(db, keys, "Bearer " + cli.token, profile, list), { status: 401 })
    await assert.rejects(readAgentRelease(db, keys, "Bearer " + agent.token, orgItem, 1), { status: 401 })
    await assert.rejects(skillToken(db, keys, "Bearer " + skill.token), { status: 401 })
  }
  const db = testDb()
  const keys = testKeys(db)
  const { run, profile, other } = await owner(db)
  const cli = await run({ action: "cli-token" }) as { id: string; token: string }
  const skill = await skillTokenRequest(db, keys, "owner", profile, { action: "token" })
  await organizationRequest(db, testAuth(db).as("owner"), "owner", other, { action: "revoke-cli", tokenId: cli.id })
  await skillTokenRequest(db, keys, "owner", other, { action: "revoke-token", tokenId: skill.id })
  assert.equal((await organizationCliUser(db, keys, "Bearer " + cli.token, profile, list)).userId, "owner")
  assert.equal((await skillToken(db, keys, "Bearer " + skill.token)).workspaceId, profile)
})

test("the old worker can still revoke a token after migrations and before the switch", async () => {
  const { db, migrate } = seededDb("20261219125430_organization_plugin")
  await db.insert(user).values({ id: "owner", name: "owner", email: "owner@example.org", emailVerified: true })
  // A profile row as the old schema had it; today's insert writes columns that later migrations add.
  await db.run(sql`INSERT INTO workspaces (id, user_id, name, created_at) VALUES ('ws_old', 'owner', 'Personal', 1)`)
  const profile = { id: "ws_old" }
  const cli = legacy()
  await db.insert(organizationTokens).values({ id: "old", workspaceId: profile.id, name: "CLI", tokenHash: await sha256(cli), createdAt: 1 })
  migrate()
  assert.deepEqual(await db.delete(organizationTokens).returning({ id: organizationTokens.id }), [{ id: "old" }])
  await assert.rejects(organizationCliUser(db, testKeys(db), "Bearer " + cli, profile.id, list), { status: 401 })
})

test("legacy tokens move into the plugin on first use", async () => {
  const db = testDb()
  const keys = testKeys(db)
  const { run, profile, orgItem, personalItem, orgId } = await owner(db)
  const [cli, agent, skill] = [legacy(), legacy(), legacy()]
  await db.insert(organizationTokens).values([
    { id: "ot_cli", workspaceId: profile, name: "CLI", tokenHash: await sha256(cli), createdAt: 1 },
    { id: "ot_agent", workspaceId: orgId, name: "Bot", itemIds: [orgItem], tokenHash: await sha256(agent), createdAt: 2 },
  ])
  await db.insert(skillTokens).values({ id: "st_skill", workspaceId: profile, itemId: personalItem, tokenHash: await sha256(skill), createdAt: 3 })
  // The old worker still authenticates and revokes by hash until the deployment switches over.
  assert.equal((await db.select().from(organizationTokens)).length, 2)
  assert.equal((await db.select().from(skillTokens)).length, 1)
  assert.deepEqual(await db.select().from(apikey), [])
  assert.equal((await organizationCliUser(db, keys, "Bearer " + cli, profile, list)).userId, "owner")
  assert.equal((await readAgentRelease(db, keys, "Bearer " + agent, orgItem, 1)).itemId, orgItem)
  assert.equal((await skillToken(db, keys, "Bearer " + skill)).itemId, personalItem)
  assert.deepEqual(await db.select().from(organizationTokens), [])
  assert.deepEqual(await db.select().from(skillTokens), [])
  assert.deepEqual((await run(list) as OrganizationList).cliTokens, [{ id: "ot_cli", createdAt: 1 }])
  assert.deepEqual((await run({ action: "members", slug }) as OrganizationMembers).tokens, [{ id: "ot_agent", name: "Bot", itemIds: [orgItem] }])

  // A token the old release mints during the deploy is still read from its table.
  const late = legacy()
  await db.insert(skillTokens).values({ id: "st_late", workspaceId: profile, itemId: null, tokenHash: await sha256(late), createdAt: 4 })
  assert.equal((await skillToken(db, keys, "Bearer " + late)).itemId, null)
  await run({ action: "revoke-cli", tokenId: "ot_cli" })
  await assert.rejects(organizationCliUser(db, keys, "Bearer " + cli, profile, list), { status: 401 })
})

test("tokens issued during deployment can use the organization plugin and remain visible and revocable", async () => {
  const db = testDb()
  const { api } = testAuth(db)
  const { run, profile, orgId, orgItem } = await owner(db)
  const [cli, agent, skill] = [legacy(), legacy(), legacy()]
  await db.insert(organizationTokens).values([
    { id: "late_cli", workspaceId: profile, name: "CLI", tokenHash: await sha256(cli), createdAt: 1 },
    { id: "late_agent", workspaceId: orgId, name: "Bot", itemIds: [orgItem], tokenHash: await sha256(agent), createdAt: 2 },
  ])
  await db.insert(skillTokens).values({ id: "late_skill", workspaceId: profile, tokenHash: await sha256(skill), createdAt: 3 })
  assert.deepEqual((await run(list) as OrganizationList).cliTokens, [{ id: "late_cli", createdAt: 1 }])
  const authorization = "Bearer " + cli
  const invite = { action: "invite", slug, email: "guest@example.org", role: "member" } as const
  const person = await organizationCliUser(db, api, authorization, profile, invite)
  await organizationRequest(db, { api, headers: async () => new Headers({ authorization }) }, person.userId, profile, invite)
  assert.deepEqual((await run(list) as OrganizationList).cliTokens, [{ id: "late_cli", createdAt: 1 }])
  assert.deepEqual((await run({ action: "members", slug }) as OrganizationMembers).tokens, [{ id: "late_agent", name: "Bot", itemIds: [orgItem] }])
  assert.deepEqual((await (await skillLibrary(db, "owner", profile)).list()).tokens, [{ id: "late_skill", itemId: null, createdAt: 3 }])
  await run({ action: "revoke-cli", tokenId: "late_cli" })
  await run({ action: "revoke-agent", slug, tokenId: "late_agent" })
  await skillTokenRequest(db, api, "owner", profile, { action: "revoke-token", tokenId: "late_skill" })
  await assert.rejects(organizationCliUser(db, api, authorization, profile, list), { status: 401 })
  await assert.rejects(readAgentRelease(db, api, "Bearer " + agent, orgItem, 1), { status: 401 })
  await assert.rejects(skillToken(db, api, "Bearer " + skill), { status: 401 })
})
