import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { defaultKeyHasher } from "@better-auth/api-key"
import type { OrganizationList, OrganizationMembers } from "../shared/organizations.ts"
import { apikey, organization, user } from "../server/databases/default/auth.ts"
import { sql } from "drizzle-orm"
import { machineFromToken } from "../server/utils/everyplace.ts"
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

test("the serving worker can revoke a CLI token created before the organization plugin migration", async () => {
  const { db, migrate } = seededDb("20261219125430_organization_plugin")
  await db.insert(user).values({ id: "owner", name: "owner", email: "owner@example.org", emailVerified: true })
  // A profile row as the old schema had it; today's insert writes columns that later migrations add.
  await db.run(sql`INSERT INTO workspaces (id, user_id, name, created_at) VALUES ('ws_old', 'owner', 'Personal', 1)`)
  const profile = { id: "ws_old" }
  const cli = legacy()
  await db.run(sql`INSERT INTO organization_tokens (id, workspace_id, name, token_hash, created_at) VALUES ('old', ${profile.id}, 'CLI', ${await sha256(cli)}, 1)`)
  migrate()
  assert.deepEqual(await db.all(sql`DELETE FROM apikey WHERE id = 'old' AND config_id = 'cli' RETURNING id`), [{ id: "old" }])
  await assert.rejects(organizationCliUser(db, testKeys(db), "Bearer " + cli, profile.id, list), { status: 401 })
})

test("tokens the old release minted after the first migration move into the api-key plugin while the serving Worker keeps its SQL access", async () => {
  // The migration only moves rows, so it runs here on today's schema, which the app's own writes below need.
  const { db, migrate: createSchema } = seededDb()
  createSchema()
  const migrate = () => db.$client.exec(readFileSync(new URL("../server/databases/default/migrations/20261220110000_drop_old_token_stores/migration.sql", import.meta.url), "utf8"))
  const keys = testKeys(db)
  const { run, profile, orgItem, personalItem, orgId } = await owner(db)
  const [cli, agent, skill, machine] = [legacy(), legacy(), legacy(), "lo_" + crypto.randomUUID().replaceAll("-", "")]
  const hash = (token: string) => sha256(token)
  await db.run(sql`insert into organization_tokens (id, workspace_id, name, token_hash, created_at) values ('ot_cli', ${profile}, 'CLI', ${await hash(cli)}, 1)`)
  await db.run(sql`insert into organization_tokens (id, workspace_id, name, item_ids, token_hash, created_at) values ('ot_agent', ${orgId}, 'Bot', ${JSON.stringify([orgItem])}, ${await hash(agent)}, 2)`)
  await db.run(sql`insert into skill_tokens (id, workspace_id, item_id, token_hash, created_at) values ('st_skill', ${profile}, ${personalItem}, ${await hash(skill)}, 3)`)
  await db.run(sql`insert into machines (id, workspace_id, name, token_hash, last_seen, created_at) values ('mc_late', ${profile}, 'Late', ${await hash(machine)}, 0, 4)`)
  migrate()
  assert.equal((await db.all(sql`select id from machines where id = 'mc_late' and token_hash = 'mc_late'`)).length, 1)
  assert.deepEqual(await db.all(sql`select id, created_at from organization_tokens where workspace_id = ${profile}`), [])
  assert.deepEqual(await db.all(sql`select id, item_id from skill_tokens where workspace_id = ${profile}`), [])
  await db.run(sql`delete from organization_tokens where workspace_id = ${profile} and id = 'ot_cli'`)
  await db.run(sql`delete from skill_tokens where workspace_id = ${profile} and id = 'st_skill'`)
  assert.equal((await organizationCliUser(db, keys, "Bearer " + cli, profile, list)).userId, "owner")
  assert.equal((await readAgentRelease(db, keys, "Bearer " + agent, orgItem, 1)).itemId, orgItem)
  assert.equal((await skillToken(db, keys, "Bearer " + skill)).itemId, personalItem)
  assert.equal((await machineFromToken(db, "Bearer " + machine)).id, "mc_late")
  assert.deepEqual((await run(list) as OrganizationList).cliTokens, [{ id: "ot_cli", createdAt: 1 }])
  assert.deepEqual((await run({ action: "members", slug }) as OrganizationMembers).tokens, [{ id: "ot_agent", name: "Bot", itemIds: [orgItem] }])
  await run({ action: "revoke-cli", tokenId: "ot_cli" })
  await assert.rejects(organizationCliUser(db, keys, "Bearer " + cli, profile, list), { status: 401 })
})
