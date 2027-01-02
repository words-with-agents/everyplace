import assert from "node:assert/strict"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { drizzle } from "drizzle-orm/d1"
import { defineHandler } from "h3"
import { test } from "node:test"
import { user } from "../server/databases/default/auth.ts"
import { initializeWorkspaces, saveItem, getWorkspace, setTargetDefault, setSkillTarget } from "../server/utils/everyplace.ts"
import { linkedSkill } from "../server/utils/skill-links.ts"
import { skillLibrary, skillTokenRequest } from "../server/utils/skill-library.ts"
import { privateWorkspaces, testAuth, testDb, testKeys, pairComputer } from "./helpers.ts"

const folder = (step: string) => ({
  name: "checkout",
  body: "---\nname: checkout\ndescription: Check orders\n---\n" + step,
  files: { "references/test.md": "Test " + step },
})

async function setup() {
  const db = testDb()
  async function account(id: string, emailVerified = true) {
    await db.insert(user).values({ id, name: id, email: id + "@example.org", emailVerified })
    const [space] = await initializeWorkspaces(db, id)
    return { id: space!.id, library: await skillLibrary(db, id, space!.id) }
  }
  const owner = await account("ana")
  const guest = await account("luis")
  return { db, owner, guest, account }
}

test("D1 batch rows preserve installed, upstream and public skill versions and the grant role", async () => {
  const { db, owner, guest } = await setup()
  const { library } = owner
  const { itemId } = await library.run({ action: "publish", ...folder("one") })
  await library.run({ action: "share", itemId, email: "luis@example.org", role: "read" })
  const [invitation] = (await guest.library.list()).invitations
  assert.ok(invitation)
  await guest.library.run({ action: "accept", invitationId: invitation.id, version: 1 })
  await library.run({ action: "publish", itemId, version: 1, ...folder("two") })
  await library.run({ action: "visibility", itemId, version: 2, public: true })
  await library.run({ action: "publish", itemId, version: 2, ...folder("three") })

  // Feed SQLite object rows through Drizzle's D1 batch mapper.
  const sqlite = (db as typeof db & { $client: DatabaseSync }).$client
  const d1 = drizzle({
    prepare(query: string) {
      return { bind: (...params: SQLInputValue[]) => () => sqlite.prepare(query).all(...params) }
    },
    async batch(statements: (() => unknown[])[]) {
      return statements.map(run => ({ results: run() }))
    },
  } as unknown as Parameters<typeof drizzle>[0])
  const reader = await skillLibrary(d1, "luis", guest.id, { email: "luis@example.org", emailVerified: true })
  const [skill] = (await reader.list()).skills
  assert.equal(skill?.version, 1)
  assert.equal(skill?.latest, 3)
  assert.equal(skill?.publicVersion, 2)
  assert.equal(skill?.role, "read")
})

test("a folder has immutable revisions and stale writers cannot overwrite it through either editor", async () => {
  const { db, owner } = await setup()
  const { library } = owner
  const { itemId } = await library.run({ action: "publish", ...folder("one") })
  await library.run({ action: "publish", itemId, version: 1, ...folder("two") })
  await assert.rejects(library.run({ action: "publish", itemId, version: 1, ...folder("stale") }), { status: 409 })
  await assert.rejects(saveItem(db, "ana", owner.id, { id: itemId, version: 2, kind: "skill", name: "checkout", body: "overwrite" }), { status: 409 })
  const old = await library.show(itemId, 1)
  assert.deepEqual(old.release.files, folder("one").files)
  assert.equal(old.latest, 2)
  assert.equal(old.history.length, 2)
  assert.notEqual(old.history[0]!.digest, old.history[1]!.digest)
  assert.deepEqual((await getWorkspace(db, "ana", owner.id)).items[0]?.files, folder("two").files)
})

test("the invited account sees only its skill and can propose, pin and follow complete revisions", async () => {
  const { owner, guest, account, db } = await setup()
  const { library } = owner
  const { itemId } = await library.run({ action: "publish", ...folder("one") })
  await library.run({ action: "share", itemId, email: "luis@example.org", role: "propose" })
  const [invitation] = (await guest.library.list()).invitations
  assert.ok(invitation)
  const other = await account("other")
  await assert.rejects(other.library.run({ action: "accept", version: 1, invitationId: invitation.id }), { status: 404 })
  await assert.rejects(guest.library.show(itemId), { status: 404 })
  const { itemId: local } = await guest.library.run({ action: "accept", version: 1, invitationId: invitation.id })
  assert.notEqual(local, itemId)
  assert.equal((await library.show(itemId)).grants[0]?.accepted, true)
  assert.deepEqual((await guest.library.list()).invitations, [])
  assert.equal((await guest.library.list()).skills[0]?.role, "propose")
  await assert.rejects(guest.library.run({ action: "publish", itemId: local, version: 1, ...folder("two") }), { status: 403 })
  await guest.library.run({ action: "propose", itemId: local, version: 1, ...folder("two") })
  const [proposal] = (await library.show(itemId)).proposals
  assert.ok(proposal)
  await library.run({ action: "review", itemId, proposalId: proposal.id, approve: true })
  assert.equal((await guest.library.show(local)).version, 1)
  await guest.library.run({ action: "update", itemId: local, version: 2, following: true })
  await library.run({ action: "rollback", itemId, version: 2, restore: 1 })
  const details = await guest.library.show(local)
  assert.equal(details.version, 3)
  assert.deepEqual(details.release.files, folder("one").files)
  await library.run({ action: "revoke", itemId, grantId: invitation.id })
  await assert.rejects(guest.library.show(local), { status: 404 })
  assert.deepEqual((await getWorkspace(db, "luis", guest.id)).items, [])
})

test("the workspace connector can propose against upstream without upgrading a pinned skill", async () => {
  const { agentLibrary, setAgentAccess } = await import("../server/utils/agent-library.ts")
  const { owner, guest, db } = await setup()
  const { itemId } = await owner.library.run({ action: "publish", ...folder("one") })
  await owner.library.run({ action: "share", itemId, email: "luis@example.org", role: "propose" })
  const [invitation] = (await guest.library.list()).invitations
  assert.ok(invitation)
  const { itemId: local } = await guest.library.run({ action: "accept", version: 1, invitationId: invitation.id })
  await owner.library.run({ action: "publish", itemId, version: 1, ...folder("two") })

  const connector = agentLibrary(db, "luis")
  await setAgentAccess(db, "luis", guest.id, "read")
  await assert.rejects(connector.proposalBase(guest.id, local), { status: 403 })
  await setAgentAccess(db, "luis", guest.id, "publish")
  await assert.rejects(connector.proposalBase(owner.id, itemId), { status: 404 })
  const installed = await connector.read(guest.id, local)
  assert.equal(installed?.version, 1)
  await assert.rejects(connector.propose(guest.id, { itemId: local, version: 1, ...folder("stale") }), { status: 409 })

  const base = await connector.proposalBase(guest.id, local)
  assert.deepEqual(base, { itemId: local, version: 2, ...folder("two") })
  await connector.propose(guest.id, { ...base, body: base.body + "\nProposed change" })
  assert.deepEqual((await owner.library.show(itemId)).proposals[0]?.files, folder("two").files)
  assert.deepEqual(await connector.read(guest.id, local), installed)
  await owner.library.run({ action: "revoke", itemId, grantId: invitation.id })
  await assert.rejects(connector.proposalBase(guest.id, local), { status: 404 })
})

test("a link shares one release without listing it and revocation survives creating another link", async () => {
  const { owner: { library }, db } = await setup()
  const { itemId } = await library.run({ action: "publish", ...folder("one") })
  const show = () => library.show(itemId, undefined, true, "test-secret")
  const read = (token: string) => linkedSkill(db, "Bearer " + token, "test-secret")
  await library.request({ action: "create-link", itemId, version: 1 })
  const { link } = await show()
  assert.ok(link)
  assert.equal((await library.show(itemId)).link, undefined)
  assert.deepEqual(await library.request({ action: "browse" }), { skills: [] })
  await assert.rejects(linkedSkill(db, null, "test-secret"), { status: 404 })
  await assert.rejects(read(link.id), { status: 404 })
  await assert.rejects(linkedSkill(db, "Bearer " + link.token, "different-secret"), { status: 404 })
  await library.run({ action: "publish", itemId, version: 1, ...folder("two") })
  assert.deepEqual((await show()).link, link)
  assert.deepEqual(await read(link.token), { ...folder("one"), version: 1 })
  await assert.rejects(library.request({ action: "create-link", itemId, version: 2 }), { status: 409 })
  assert.deepEqual((await show()).link, link)
  await library.request({ action: "revoke-link", itemId, linkId: link.id })
  assert.equal((await show()).link, undefined)
  await assert.rejects(read(link.token), { status: 404 })
  await assert.rejects(library.run({ action: "create-link", itemId, version: 1 }), { status: 409 })
  await library.request({ action: "create-link", itemId, version: 2 })
  await assert.rejects(read(link.token), { status: 404 })
  assert.deepEqual(await read((await show()).link!.token), { ...folder("two"), version: 2 })
})

test("only the verified owner can issue a link, even when a teammate can publish", async () => {
  const { owner: { library }, guest, account } = await setup()
  const { itemId } = await library.run({ action: "publish", ...folder("one") })
  await library.run({ action: "share", itemId, email: "luis@example.org", role: "publish" })
  const invitationId = (await guest.library.list()).invitations[0]!.id
  const { itemId: local } = await guest.library.run({ action: "accept", invitationId, version: 1 })
  await library.run({ action: "create-link", itemId, version: 1 })
  const { link } = await library.show(itemId, undefined, true, "test-secret")
  assert.equal((await guest.library.show(local, undefined, true, "test-secret")).link, undefined)
  await assert.rejects(guest.library.run({ action: "create-link", itemId: local, version: 1 }), { status: 403 })
  await assert.rejects(guest.library.run({ action: "revoke-link", itemId: local, linkId: link!.id }), { status: 403 })
  const unverified = await account("unverified", false)
  const own = await unverified.library.run({ action: "publish", ...folder("own") })
  await assert.rejects(unverified.library.run({ action: "create-link", itemId: own.itemId, version: 1 }), { status: 403 })
})

test("only the chosen public release is discoverable and makes a complete independent copy", async () => {
  const { owner: { library }, guest, db } = await setup()
  const { serveCatalog } = await import("../server/utils/skill-catalog.ts")
  const read = async (path: string) => (await serveCatalog(db, new Request("https://example.test/.well-known/" + path)))!
  const { itemId } = await library.run({ action: "publish", ...folder("one") })
  assert.equal((await read("skills/checkout/SKILL.md")).status, 404)
  await library.run({ action: "visibility", itemId, public: true, version: 1 })
  await library.run({ action: "publish", itemId, version: 1, ...folder("two") })
  const index = await (await read("agent-skills/index.json")).json()
  assert.equal(index.skills[0].digest, (await library.show(itemId, 1)).release.digest)
  assert.equal(await (await read("skills/checkout/references/test.md")).text(), "Test one")
  await assert.rejects(guest.library.run({ action: "install", name: "checkout", version: 2 }), { status: 404 })
  const copy = await guest.library.run({ action: "install", name: "checkout", version: 1 })
  await library.run({ action: "visibility", itemId, public: false, version: 1 })
  assert.equal((await read("agent-skills/checkout.tar.gz")).status, 404)
  assert.equal((await guest.library.show(copy.itemId)).release.body, folder("one").body)
})

test("a read token is bound to the local item and follows revocation, including pinned history", async () => {
  const { skillToken, readRelease } = await import("../server/utils/skill-access.ts")
  const { db, owner: { library }, guest } = await setup()
  const { itemId } = await library.run({ action: "publish", ...folder("one") })
  await library.run({ action: "share", itemId, email: "luis@example.org", role: "read" })
  const [invitation] = (await guest.library.list()).invitations
  const { itemId: local } = await guest.library.run({ action: "accept", version: 1, invitationId: invitation!.id })
  const issued = await skillTokenRequest(db, testKeys(db), "luis", guest.id, { action: "token", itemId: local })
  assert.ok("token" in issued)
  const auth = "Bearer " + issued.token
  const token = await skillToken(db, testKeys(db), auth)
  await assert.rejects(readRelease(db, token, itemId, 1), { status: 401 })
  await assert.rejects(guest.library.run({ action: "propose", itemId: local, version: 1, ...folder("edit") }), { status: 403 })
  assert.deepEqual((await readRelease(db, token, local, 1)).files, folder("one").files)
  await library.run({ action: "revoke", itemId, grantId: invitation!.id })
  await assert.rejects(skillToken(db, testKeys(db), auth), { status: 401 })
  await assert.rejects(readRelease(db, token, local, 1), { status: 404 })
})

test("only verified recipients can accept and agents need publish access to propose", async () => {
  const { agentLibrary, setAgentAccess } = await import("../server/utils/agent-library.ts")
  const { db, owner, account } = await setup()
  const unverified = await account("unverified", false)
  const { itemId } = await owner.library.run({ action: "publish", ...folder("one") })
  await owner.library.run({ action: "share", itemId, email: "unverified@example.org", role: "publish" })
  const [grant] = (await owner.library.show(itemId)).grants
  assert.deepEqual((await unverified.library.list()).invitations, [])
  await assert.rejects(unverified.library.run({ action: "accept", version: 1, invitationId: grant!.id }), { status: 403 })
  const agent = agentLibrary(db, "ana")
  const edit = { itemId, version: 1, ...folder("edit") }
  await setAgentAccess(db, "ana", owner.id, "read")
  await assert.rejects(agent.propose(owner.id, edit), { status: 403 })
  await setAgentAccess(db, "ana", owner.id, "publish")
  await agent.propose(owner.id, edit)
  const [proposal] = (await owner.library.show(itemId)).proposals
  assert.equal((await agent.read(owner.id, itemId))?.body, folder("one").body)
  await owner.library.run({ action: "publish", itemId, version: 1, ...folder("two") })
  await assert.rejects(owner.library.run({ action: "review", itemId, proposalId: proposal!.id, approve: true }), { status: 409 })
  await owner.library.run({ action: "review", itemId, proposalId: proposal!.id, approve: false })
  assert.deepEqual((await owner.library.show(itemId)).proposals, [])
})

test("publishers can edit the original, but cannot rename it or change access", async () => {
  const { owner, guest, db } = await setup()
  const { itemId } = await owner.library.run({ action: "publish", ...folder("one") })
  await owner.library.run({ action: "share", itemId, email: "luis@example.org", role: "publish" })
  const invitationId = (await guest.library.list()).invitations[0]!.id
  const { itemId: local } = await guest.library.run({ action: "accept", invitationId, version: 1 })
  const edit = { action: "publish" as const, itemId: local, version: 1, ...folder("two") }
  await assert.rejects(guest.library.run({ ...edit, name: "other" }), { status: 409 })
  await assert.rejects(guest.library.run({ action: "visibility", itemId: local, public: true, version: 1 }), { status: 403 })
  await guest.library.run(edit)
  assert.equal((await owner.library.show(itemId)).history[0]?.publisher, "luis@example.org")
  assert.equal((await guest.library.show(local)).history[0]?.publisher, undefined)
  const otherSpace = (await privateWorkspaces(db, "luis")).find(space => space.id !== guest.id)!
  const other = await skillLibrary(db, "luis", otherSpace.id)
  await assert.rejects(other.request({ action: "decline", invitationId }), { status: 404 })
  await guest.library.request({ action: "decline", invitationId })
  assert.deepEqual((await guest.library.list()).invitations, [])
  assert.deepEqual((await owner.library.show(itemId)).grants, [])
})

test("sharing requires the original attachment list and checks every file on the server", async () => {
  const { db, owner } = await setup()
  const { sha256 } = await import("../server/utils/tokens.ts")
  const input = folder("one")
  const source = "file:skillrc-local:" + await sha256(JSON.stringify(Object.keys(input.files)))
  const { id: itemId } = await saveItem(db, "ana", owner.id, { kind: "skill", name: input.name, body: input.body, source })
  await assert.rejects(owner.library.run({ action: "share", itemId, role: "read", email: "luis@example.org" }), { status: 409 })
  const edit = { action: "publish" as const, itemId, version: 1, ...input }
  await assert.rejects(owner.library.run({ ...edit, files: {} }), { status: 409 })
  await assert.rejects(owner.library.run({ ...edit, files: { "references/test.md": "<!-- private -->" } }), { status: 400 })
  await owner.library.run(edit)
  assert.equal((await owner.library.show(itemId)).latest, 2)
})

test("an accepted folder requires explicit destinations on existing and future computers with a current CLI", async () => {
  const { db, owner, guest } = await setup()
  const { machineFromToken, deviceSync } = await import("../server/utils/everyplace.ts")
  async function pair(name: string) {
    const { token } = await pairComputer(db, "luis", guest.id, name)
    return machineFromToken(db, "Bearer " + token)
  }
  const first = await pair("Home")
  const { itemId } = await owner.library.run({ action: "publish", ...folder("one") })
  await owner.library.run({ action: "share", itemId, email: "luis@example.org", role: "read" })
  const invitation = (await guest.library.list()).invitations[0]!
  const { itemId: local } = await guest.library.run({ action: "accept", invitationId: invitation.id, version: 1 })
  const second = await pair("Work")
  const poll = { since: -1, applied: -1, skillTargets: true, skillFiles: true }
  const target = { action: "target" as const, itemId: local, machineId: first.id, enabled: true, agent: "claude" as const }
  assert.deepEqual((await deviceSync(db, first, { ...poll, skillFiles: false })).items, [])
  await assert.rejects(guest.library.run(target), { status: 409 })
  assert.deepEqual((await deviceSync(db, first, poll)).items, [])
  await guest.library.run(target)
  assert.deepEqual((await deviceSync(db, first, poll)).items?.[0]?.files, folder("one").files)
  assert.deepEqual((await deviceSync(db, second, poll)).items, [])
  const defaults = { itemIds: [local], agent: "claude" as const, enabled: true }
  await setTargetDefault(db, "luis", guest.id, defaults)
  const third = await pair("Travel")
  for (const machine of [first, second, third])
    assert.deepEqual((await deviceSync(db, machine, poll)).items?.[0]?.disabledAgents, ["codex"])
  await setTargetDefault(db, "luis", guest.id, { ...defaults, enabled: false })
  assert.equal((await deviceSync(db, first, poll)).items?.length, 1)
  assert.deepEqual((await deviceSync(db, second, poll)).items, [])
  await setSkillTarget(db, "luis", guest.id, first.id, { itemId: local, agent: "claude", enabled: null })
  assert.deepEqual((await deviceSync(db, first, poll)).items, [])
})

test("releaseForToken and readAgentRelease skip reading body and files on matching If-None-Match", async () => {
  const { releaseForToken, readAgentRelease, releaseResponse } = await import("../server/utils/skill-access.ts")
  const { createOrganization, organizationRequest } = await import("../server/utils/organizations.ts")
  const { db, owner } = await setup()
  const keys = testKeys(db)
  const big = {
    name: "big-skill",
    body: "---\nname: big-skill\ndescription: Large\n---\n" + "x".repeat(40_000),
    files: { "references/large.md": "y".repeat(40_000) },
  }
  const { itemId } = await owner.library.run({ action: "publish", ...big })
  const issued = await skillTokenRequest(db, keys, "ana", owner.id, { action: "token", itemId })
  assert.ok("token" in issued)
  const auth = `Bearer ${issued.token}`

  const full = await releaseForToken(db, keys, auth, itemId, 1)
  assert.equal(full.body, big.body)
  assert.deepEqual(full.files, big.files)

  // Matching exact, weak, comma-separated, and wildcard ETags skip body and files
  for (const inm of [`"${full.digest}"`, `W/"${full.digest}"`, `"other", W/"${full.digest}"`, "*"]) {
    const hit = await releaseForToken(db, keys, auth, itemId, 1, () => true, inm)
    assert.equal(hit.digest, full.digest)
    assert.equal(hit.body, "")
    assert.deepEqual(hit.files, {})
  }

  // Non-matching ETag returns full body and files
  const miss = await releaseForToken(db, keys, auth, itemId, 1, () => true, '"different"')
  assert.equal(miss.body, big.body)
  assert.deepEqual(miss.files, big.files)

  // 404 and 401 are preserved even with wildcard If-None-Match
  await assert.rejects(releaseForToken(db, keys, auth, itemId, 99, () => true, "*"), { status: 404 })
  await assert.rejects(releaseForToken(db, keys, "Bearer ep_invalid", itemId, 1, () => true, "*"), { status: 401 })
  await assert.rejects(releaseForToken(db, keys, auth, itemId, 1, () => false, "*"), { status: 401 })

  // Agent release by { slug, name } supports conditional If-None-Match too
  const orgAuth = testAuth(db)
  await createOrganization(orgAuth.api, "ana", "acme")
  const signedIn = orgAuth.as("ana")
  const orgPub = await organizationRequest(db, signedIn, "ana", owner.id, {
    action: "skills", slug: "acme", input: { action: "publish", ...big },
  })
  assert.ok(orgPub && typeof orgPub === "object" && "itemId" in orgPub && typeof orgPub.itemId === "string")
  const agent = await organizationRequest(db, signedIn, "ana", owner.id, {
    action: "agent-token", slug: "acme", name: "CI", itemIds: [orgPub.itemId],
  })
  assert.ok(agent && typeof agent === "object" && "token" in agent && typeof agent.token === "string")
  const agentAuth = `Bearer ${agent.token}`
  const orgFull = await readAgentRelease(db, keys, agentAuth, { slug: "acme", name: "big-skill" }, 1)
  assert.equal(orgFull.body, big.body)
  const orgHit = await readAgentRelease(db, keys, agentAuth, { slug: "acme", name: "big-skill" }, 1, `W/"${orgFull.digest}"`)
  assert.equal(orgHit.digest, orgFull.digest)
  assert.equal(orgHit.body, "")
  assert.deepEqual(orgHit.files, {})
  await assert.rejects(readAgentRelease(db, keys, agentAuth, { slug: "acme", name: "big-skill" }, 99, "*"), { status: 404 })

  // releaseResponse turns a matching digest into HTTP 304
  const handler = defineHandler(event => releaseResponse(event, full.digest, full))
  const res304 = await handler.fetch(new Request("https://example.test/release", {
    headers: { "if-none-match": `"${full.digest}"` },
  }))
  assert.equal(res304.status, 304)
  assert.equal(res304.headers.get("etag"), `"${full.digest}"`)
  assert.equal(res304.headers.get("cache-control"), "private, no-store")
})
