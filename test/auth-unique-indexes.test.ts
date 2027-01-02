import assert from "node:assert/strict"
import { test } from "node:test"
import { account, member, organization, passkey, user } from "../server/databases/default/auth.ts"
import { seededDb } from "./helpers.ts"

test("one sign-in account, passkey or membership cannot be stored twice, and the upgrade keeps existing rows", async () => {
  const { db, migrate } = seededDb("20270102")
  const now = new Date()
  const accountRow = (id: string, userId: string) => ({ id, userId, providerId: "github", accountId: "42", updatedAt: now })
  const passkeyRow = (id: string, userId: string) => ({ id, userId, credentialID: "cred", publicKey: "key", counter: 0, deviceType: "singleDevice", backedUp: false })
  const memberRow = (id: string) => ({ id, organizationId: "org", userId: "ada", role: "member", createdAt: now })
  await db.insert(user).values(["ada", "bob"].map(id => ({ id, name: id, email: `${id}@example.org` })))
  await db.insert(organization).values({ id: "org", name: "Org", slug: "org", createdAt: now })
  await db.insert(account).values(accountRow("a1", "ada"))
  await db.insert(passkey).values(passkeyRow("p1", "ada"))
  await db.insert(member).values(memberRow("m1"))

  migrate()
  for (const table of [account, passkey, member]) assert.equal(await db.$count(table), 1)

  const rejected = (columns: string) => (error: Error) => String(error.cause).includes(`UNIQUE constraint failed: ${columns}`)
  await assert.rejects(async () => db.insert(account).values(accountRow("a2", "bob")), rejected("account.provider_id, account.account_id"))
  await assert.rejects(async () => db.insert(passkey).values(passkeyRow("p2", "bob")), rejected("passkey.credential_id"))
  await assert.rejects(async () => db.insert(member).values(memberRow("m2")), rejected("member.organization_id, member.user_id"))
  await db.insert(account).values({ ...accountRow("a3", "ada"), providerId: "google" })
})
