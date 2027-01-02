import assert from "node:assert/strict"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import type { OrganizationAction, OrganizationList, OrganizationMembers, OrganizationRole } from "../shared/organizations.ts"
import type { SkillAction } from "../shared/skill-releases.ts"
import { invitation, member, organization, user } from "../server/databases/default/auth.ts"
import { everyplaceWorkspaces, skillGrants } from "../server/databases/default/everyplace.ts"
import { availableUpdates } from "../app/utils/skill-review.ts"
import { getWorkspace, initializeWorkspaces, deleteItem } from "../server/utils/everyplace.ts"
import { createOrganization, organizationDirectory, organizationRequest } from "../server/utils/organizations.ts"
import { skillLibrary, skillTokenRequest, skillUpdates } from "../server/utils/skill-library.ts"
import { publicReleases } from "../server/utils/skill-catalog.ts"
import { organizationCliUser, readAgentRelease, skillToken } from "../server/utils/skill-access.ts"
import { pairComputer, privateWorkspaces, seededDb, testAuth, testDb, testKeys } from "./helpers.ts"

const slug = "design"
const folder = (name = "review") => ({
  name, body: `---\nname: ${name}\ndescription: Check a page\n---\nCheck it.`, files: { "refs/a.md": "one" },
})
async function setup() {
  const db = testDb()
  const auth = testAuth(db)
  async function account(id: string, emailVerified = true) {
    const email = id + "@example.org"
    await db.insert(user).values({ id, name: id, email, emailVerified })
    const [first, second] = await privateWorkspaces(db, id)
    const signedIn = auth.as(id)
    const run = (input: OrganizationAction, workspaceId = first!.id) => organizationRequest(db, signedIn, id, workspaceId, input)
    return { id, email, run, workspace: first!.id, other: second!.id, personal: await skillLibrary(db, id, first!.id),
      list: () => run({ action: "list" }) as Promise<OrganizationList>,
      members: () => run({ action: "members", slug }) as Promise<OrganizationMembers>,
      skills: (input: SkillAction) => run({ action: "skills", slug, input }),
      publish: (name?: string) => run({ action: "skills", slug, input: { action: "publish", ...folder(name) } }) as Promise<{ itemId: string }>,
    }
  }
  const owner = await account("owner")
  const guest = await account("guest")
  await owner.run({ action: "create", slug })
  async function join(role: OrganizationRole = "member") {
    await owner.run({ action: "invite", slug, email: guest.email, role })
    const invitationId = (await guest.list()).invitations[0]!.id
    await guest.run({ action: "accept", invitationId })
    return (await guest.members()).selfId
  }
  return { db, auth, keys: testKeys(db), owner, guest, join, account }
}

test("the switcher separates verified invitations, memberships and private libraries", async () => {
  const { db, owner, guest } = await setup()
  await owner.run({ action: "invite", slug, email: guest.email, role: "member" })
  assert.deepEqual(await organizationDirectory(db, guest.id, null), { organizations: [], invitations: [] })
  await assert.rejects(guest.run({ action: "create", slug }), { status: 409 })
  const directory = () => organizationDirectory(db, guest.id, guest.email.toUpperCase())
  const { organizations, invitations } = await directory()
  assert.deepEqual(organizations, [])
  assert.equal(invitations[0]?.slug, slug)
  await guest.run({ action: "accept", invitationId: invitations[0]!.id })
  assert.deepEqual(await directory(), { organizations: [{ slug, role: "member" }], invitations: [] })
  assert.deepEqual((await initializeWorkspaces(db, guest.id)).map(w => w.name), ["Personal", "Work"])
})

test("only the verified recipient can join and an admin cannot replace the last owner", async () => {
  const { owner, guest, account } = await setup()
  const other = await account("other")
  const pending = await account("pending", false)
  await assert.rejects(pending.list(), { status: 403 })
  await assert.rejects(pending.run({ action: "create", slug: "another-team" }), { status: 403 })
  await assert.rejects(pending.run({ action: "cli-token" }), { status: 403 })
  await assert.rejects(other.run({ action: "list" }, owner.workspace), { status: 404 })
  await assert.rejects(other.members(), { status: 404 })
  await owner.run({ action: "invite", slug, email: guest.email, role: "admin" })
  const invitationId = (await guest.list()).invitations[0]!.id
  await assert.rejects(other.run({ action: "accept", invitationId }), { status: 404 })
  await guest.run({ action: "accept", invitationId })
  await assert.rejects(guest.run({ action: "accept", invitationId }), { status: 404 })
  const memberId = (await owner.members()).selfId
  await assert.rejects(guest.run({ action: "remove", slug, memberId }), { status: 403 })
  await assert.rejects(guest.run({ action: "invite", slug, role: "owner", email: other.email }), { status: 403 })
  await assert.rejects(owner.run({ action: "remove", slug, memberId }), { status: 409 })
  await assert.rejects(owner.run({ action: "role", slug, memberId, role: "member" }), { status: 409 })
  const { itemId } = await owner.publish()
  await owner.run({ action: "role", slug, memberId: (await guest.members()).selfId, role: "owner" })
  await owner.run({ action: "remove", slug, memberId })
  await assert.rejects(owner.skills({ action: "show", itemId }), { status: 404 })
  await guest.skills({ action: "rollback", itemId, version: 1, restore: 1 })
})

test("organization releases stay private and separate from personal shares", async () => {
  const { db, owner, guest, join } = await setup()
  const { itemId } = await owner.publish()
  await assert.rejects(guest.skills({ action: "show", itemId }), { status: 404 })
  await join()
  await assert.rejects(guest.publish("other"), { status: 403 })
  await assert.rejects(guest.skills({ action: "rollback", itemId, version: 1, restore: 1 }), { status: 403 })
  await assert.rejects(owner.skills({ action: "visibility", itemId, version: 1, public: true }), { status: 403 })
  await assert.rejects(owner.skills({ action: "share", itemId, role: "read", email: guest.email }), { status: 403 })
  await assert.rejects(owner.skills({ action: "token" }), { status: 403 })
  await assert.rejects(owner.personal.show(itemId), { status: 404 })
  assert.deepEqual(await publicReleases(db), [])
  await guest.personal.run({ action: "publish", ...folder() })
  await assert.rejects(guest.run({ action: "install", slug, name: "review" }), { status: 409 })
  assert.equal((await guest.personal.list()).skills[0]?.role, "owner")
})

test("membership owns each opt-in installation and removing it revokes dependent reads", async () => {
  const { db, keys, owner, guest, join } = await setup()
  const memberId = await join()
  const { itemId } = await owner.publish()
  const install = { action: "install", slug, name: "review", version: 1 } as const
  const local = await guest.run(install) as { itemId: string }
  assert.deepEqual(await guest.run(install), local)
  await guest.run(install, guest.other)
  const detail = await guest.personal.show(local.itemId)
  assert.equal(detail.from, slug)
  assert.equal(detail.role, "propose")
  assert.equal((await getWorkspace(db, guest.id, guest.workspace)).items[0]?.optIn, true)
  const invitationId = detail.grantId!
  await assert.rejects(guest.personal.run({ action: "accept", invitationId, version: 1 }), { status: 404 })
  await guest.personal.request({ action: "decline", invitationId })
  await assert.rejects(guest.personal.show(local.itemId), { status: 404 })
  const again = await guest.run(install) as { itemId: string }
  await deleteItem(db, guest.id, guest.workspace, again.itemId)
  assert.deepEqual((await guest.personal.list()).invitations, [])
  const last = await guest.run(install) as { itemId: string }
  const { token } = await skillTokenRequest(db, keys, guest.id, guest.workspace, { action: "token", itemId: last.itemId }) as { token: string }
  const auth = "Bearer " + token
  await skillToken(db, keys, auth)
  await owner.run({ action: "remove", slug, memberId })
  await assert.rejects(skillToken(db, keys, auth), { status: 401 })
  assert.deepEqual((await guest.personal.list()).tokens, [])
  await assert.rejects(guest.personal.show(last.itemId), { status: 404 })
  assert.equal((await getWorkspace(db, guest.id, guest.other)).items.length, 0)
  await owner.skills({ action: "show", itemId })
})

test("organization installs stay pinned through publication but allow explicit version changes", async () => {
  const { owner, guest, join } = await setup()
  await join()
  const { itemId } = await owner.publish()
  const installed = await guest.run({ action: "install", slug, name: "review", version: 1 }) as { itemId: string }
  const update = { action: "update" as const, itemId: installed.itemId, version: 1 }
  await assert.rejects(guest.personal.run({ ...update, following: true }), { status: 403 })
  await owner.skills({ action: "rollback", itemId, version: 1, restore: 1 })
  const pinned = await guest.personal.show(installed.itemId)
  assert.equal(pinned.organizationInstall, true)
  assert.equal(pinned.version, 1)
  assert.equal(pinned.latest, 2)
  assert.equal(pinned.following, false)
  await guest.personal.run({ ...update, version: 2, following: false })
  assert.equal((await guest.personal.show(installed.itemId)).version, 2)
})

test("CLI tokens manage one workspace and agent tokens only read selected releases until revoked", async () => {
  const { db, keys, owner, guest, join } = await setup()
  const { itemId } = await owner.publish()
  const other = await owner.publish("check")
  const issue = { action: "agent-token" as const, slug, name: "Bot", itemIds: [itemId] }
  await join()
  await assert.rejects(guest.run(issue), { status: 403 })
  await assert.rejects(owner.run({ ...issue, itemIds: ["it_missing"] }), { status: 404 })
  const agent = await owner.run(issue) as { id: string; token: string }
  const cli = await owner.run({ action: "cli-token" }) as { id: string; token: string }
  const auth = "Bearer " + agent.token
  const cliAuth = "Bearer " + cli.token
  const list = { action: "list" } as const
  assert.equal((await organizationCliUser(db, keys, cliAuth, owner.workspace, list)).userId, owner.id)
  await assert.rejects(organizationCliUser(db, keys, cliAuth, owner.other, list), { status: 401 })
  await assert.rejects(organizationCliUser(db, keys, cliAuth, owner.workspace, issue), { status: 403 })
  await assert.rejects(organizationCliUser(db, keys, auth, owner.workspace, list), { status: 401 })
  await assert.rejects(skillToken(db, keys, auth), { status: 401 })
  await assert.rejects(readAgentRelease(db, keys, cliAuth, itemId, 1), { status: 401 })
  await assert.rejects(readAgentRelease(db, keys, auth, other.itemId, 1), { status: 401 })
  await assert.rejects(readAgentRelease(db, keys, auth, itemId, 2), { status: 404 })
  const ref = { slug, name: "review" }
  await owner.skills({ action: "publish", itemId, version: 1, ...folder(), files: { "refs/a.md": "two" } })
  const named = await readAgentRelease(db, keys, auth, ref, 1)
  assert.equal(named.itemId, itemId)
  assert.equal(named.files["refs/a.md"], "one")
  await assert.rejects(readAgentRelease(db, keys, auth, { ...ref, name: "check" }, 1), { status: 401 })
  await assert.rejects(readAgentRelease(db, keys, auth, { ...ref, slug: "another" }, 1), { status: 401 })
  await assert.rejects(readAgentRelease(db, keys, cliAuth, ref, 1), { status: 401 })
  const release = await readAgentRelease(db, keys, auth, itemId, 1)
  assert.deepEqual(release.files, folder().files)
  assert.equal("publisher" in release, false)
  assert.deepEqual((await guest.members()).tokens, [])
  await owner.run({ action: "revoke-agent", slug, tokenId: agent.id })
  await owner.run({ action: "revoke-cli", tokenId: cli.id })
  await assert.rejects(readAgentRelease(db, keys, auth, ref, 1), { status: 401 })
  await assert.rejects(readAgentRelease(db, keys, auth, itemId, 1), { status: 401 })
  await assert.rejects(organizationCliUser(db, keys, cliAuth, owner.workspace, list), { status: 401 })
})

test("one private computer syncs selected releases from two organizations independently", async () => {
  const { db, owner, guest, join } = await setup()
  const { machineFromToken, deviceSync } = await import("../server/utils/everyplace.ts")
  const memberId = await join()
  await owner.publish()
  await guest.run({ action: "create", slug: "studio" })
  await guest.run({ action: "skills", slug: "studio", input: { action: "publish", ...folder("notes") } })
  const { token } = await pairComputer(db, guest.id, guest.workspace, "Laptop")
  const computer = await machineFromToken(db, "Bearer " + token)
  const sync = async () => (await deviceSync(db, computer, {
    since: -1, applied: -1, skillTargets: true, skillFiles: true,
  })).items?.map(item => item.name).sort()
  await guest.run({ action: "install", slug, name: "review" })
  await guest.run({ action: "install", slug: "studio", name: "notes" })
  assert.deepEqual(await sync(), [])
  for (const { itemId } of (await guest.personal.list()).skills)
    await guest.personal.run({ action: "target", itemId, machineId: computer.id, agent: "claude", enabled: true })
  assert.deepEqual(await sync(), ["notes", "review"])
  await owner.run({ action: "remove", slug, memberId })
  assert.deepEqual(await sync(), ["notes"])
})

test("admins manage members only, and a CLI token signs its owner in to the organization plugin only", async () => {
  const { db, auth, owner, guest, join, account } = await setup()
  const other = await account("other")
  await join("admin")
  await assert.rejects(guest.run({ action: "invite", slug, email: other.email, role: "admin" }), { status: 403 })
  await owner.run({ action: "invite", slug, email: other.email, role: "admin" })
  const [pending] = (await owner.members()).invitations
  await assert.rejects(guest.run({ action: "cancel", slug, invitationId: pending!.id }), { status: 403 })
  await owner.run({ action: "cancel", slug, invitationId: pending!.id })
  await assert.rejects(other.run({ action: "accept", invitationId: pending!.id }), { status: 404 })
  await guest.run({ action: "invite", slug, email: other.email, role: "member" })
  const invitationId = (await other.list()).invitations[0]!.id
  await assert.rejects(guest.run({ action: "accept", invitationId }), { status: 404 })
  const cli = await other.run({ action: "cli-token" }) as { token: string }
  const headers = new Headers({ authorization: `Bearer ${cli.token}` })
  assert.equal(await auth.api.getSession({ headers }), null)
  await organizationRequest(db, { api: auth.api, headers: async () => headers }, other.id, other.workspace, { action: "accept", invitationId })
  const otherId = (await other.members()).selfId
  await assert.rejects(guest.run({ action: "role", slug, memberId: otherId, role: "admin" }), { status: 403 })
  await assert.rejects(other.run({ action: "remove", slug, memberId: (await owner.members()).selfId }), { status: 403 })
  await guest.run({ action: "remove", slug, memberId: otherId })
  assert.deepEqual((await owner.members()).members.map(row => row.role).sort(), ["admin", "owner"])
  await guest.run({ action: "remove", slug, memberId: (await guest.members()).selfId })
  assert.deepEqual(await guest.list().then(list => list.organizations), [])
})

test("the plugin creates one owner and the shared library, also without a browser session", async () => {
  const db = testDb()
  const auth = testAuth(db)
  await db.insert(user).values({ id: "owner", name: "owner", email: "owner@example.org", emailVerified: true })
  assert.deepEqual(await createOrganization(auth.api, "owner", slug), { slug, role: "owner" })
  await assert.rejects(createOrganization(auth.api, "owner", slug), { status: 409 })
  const [org] = await db.select().from(organization)
  assert.deepEqual(await db.select({ userId: member.userId, role: member.role }).from(member), [{ userId: "owner", role: "owner" }])
  assert.deepEqual(await db.select({ name: everyplaceWorkspaces.name }).from(everyplaceWorkspaces).where(eq(everyplaceWorkspaces.id, org!.id)), [{ name: slug }])
})

test("the old worker can still create an organization with an owner after migration", async () => {
  const db = testDb()
  await db.insert(user).values({ id: "owner", name: "owner", email: "owner@example.org", emailVerified: true })
  await db.insert(organization).values({ id: "org_old", name: slug, slug, createdAt: new Date(), metadata: JSON.stringify({ createdBy: "owner" }) })
  assert.deepEqual(await db.select({ userId: member.userId, role: member.role }).from(member), [{ userId: "owner", role: "owner" }])
})

test("organizations made before the plugin keep working after the migration", async () => {
  const { db, migrate } = seededDb("20261219125430_organization_plugin")
  for (const id of ["owner", "guest"])
    await db.insert(user).values({ id, name: id, email: id + "@example.org", emailVerified: true })
  await db.insert(organization).values({ id: "org_old", name: slug, slug, createdAt: new Date(), metadata: JSON.stringify({ createdBy: "owner" }) })
  await db.insert(invitation).values({ id: "iv_old", organizationId: "org_old", email: "guest@example.org", inviterId: "owner", role: "member", expiresAt: new Date(Date.now() - 1000) })
  migrate()
  const auth = testAuth(db)
  const [[ownerWorkspace], [guestWorkspace]] = [await privateWorkspaces(db, "owner"), await privateWorkspaces(db, "guest")]
  const owner = auth.as("owner")
  const guest = auth.as("guest")
  await organizationRequest(db, owner, "owner", ownerWorkspace!.id, { action: "invite", slug, email: "guest@example.org", role: "admin" })
  const { invitations } = await organizationRequest(db, guest, "guest", guestWorkspace!.id, { action: "list" }) as OrganizationList
  assert.deepEqual(invitations.map(row => [row.slug, row.role]), [[slug, "admin"]])
  await organizationRequest(db, guest, "guest", guestWorkspace!.id, { action: "accept", invitationId: invitations[0]!.id })
  const { members } = await organizationRequest(db, owner, "owner", ownerWorkspace!.id, { action: "members", slug }) as OrganizationMembers
  assert.deepEqual(members.map(row => [row.email, row.role]), [["guest@example.org", "admin"], ["owner@example.org", "owner"]])
})

test("the skills page summary gives the same invitations and update marks as the full list", async () => {
  const { db, owner, guest, join, account } = await setup()
  const unverified = await account("pending", false)
  async function summary(person: typeof guest, emailVerified = true, workspace = person.workspace) {
    const verified = { email: person.email.toUpperCase(), emailVerified }
    const list = await (await skillLibrary(db, person.id, workspace, verified)).list()
    const updates = await skillUpdates(db, person.id, workspace, verified)
    assert.equal(updates.invitations, list.invitations.length)
    assert.deepEqual(availableUpdates(updates.skills), availableUpdates(list.skills))
    const marked = availableUpdates(list.skills)
    assert.deepEqual(updates.skills, list.skills.filter(skill => marked.has(skill.itemId))
      .map(({ itemId, version, following, latest }) => ({ itemId, version, following, latest })))
    return { invitations: updates.invitations, updates: updates.skills.map(skill => list.skills.find(({ itemId }) => itemId === skill.itemId)!.name) }
  }
  const share = async (name: string, email: string) => {
    const { itemId } = await owner.personal.run({ action: "publish", ...folder(name) })
    await owner.personal.run({ action: "share", itemId, email, role: "read" })
    return itemId
  }
  const accept = async (name: string) => {
    const invitation = (await guest.personal.list()).invitations.find(row => row.name === name)!
    return (await guest.personal.run({ action: "accept", invitationId: invitation.id, version: 1 })).itemId
  }
  const publish = (itemId: string, name: string) => owner.personal.run({ action: "publish", itemId, version: 1, ...folder(name), body: folder(name).body + " Twice." })
  assert.deepEqual(await summary(guest), { invitations: 0, updates: [] })

  const shared: Record<string, string> = {}
  for (const name of ["behind", "current", "following", "waiting"]) shared[name] = await share(name, guest.email)
  await share("unverified", unverified.email)
  await guest.personal.run({ action: "publish", ...folder("own") })
  assert.deepEqual(await summary(guest), { invitations: 4, updates: [] })
  await accept("behind")
  await accept("current")
  const following = await accept("following")
  await guest.personal.run({ action: "update", itemId: following, version: 1, following: true })
  await publish(shared.behind!, "behind")
  await publish(shared.following!, "following")
  assert.deepEqual(await summary(guest), { invitations: 1, updates: ["behind"] })
  // Updates belong to one profile, and invitations to the person.
  assert.deepEqual(await summary(guest, true, guest.other), { invitations: 1, updates: [] })

  // Removing an installed skill leaves its organization grant without an item, as a waiting invitation is.
  const memberId = await join()
  const { itemId: source } = await owner.publish("team")
  const installed = await guest.run({ action: "install", slug, name: "team", version: 1 }) as { itemId: string }
  await owner.skills({ action: "publish", itemId: source, version: 1, ...folder("team"), body: folder("team").body + " Twice." })
  assert.deepEqual(await summary(guest), { invitations: 1, updates: ["behind", "team"] })
  await deleteItem(db, guest.id, guest.workspace, installed.itemId)
  assert.equal((await db.select().from(skillGrants).where(eq(skillGrants.memberId, memberId))).length, 1)
  // An organization's profile has no person to invite from.
  await db.insert(skillGrants).values({ id: "gr_org", itemId: (await owner.publish("stray")).itemId, email: guest.email, role: "read" })
  assert.deepEqual(await summary(guest), { invitations: 1, updates: ["behind"] })

  assert.deepEqual(await summary(unverified, false), { invitations: 0, updates: [] })
  assert.deepEqual(await summary(unverified), { invitations: 1, updates: [] })
  await assert.rejects(skillUpdates(db, guest.id, owner.workspace, { email: guest.email, emailVerified: true }), { status: 404 })
})
