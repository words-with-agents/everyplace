import { deepStrictEqual, equal } from "node:assert/strict"
import { test } from "node:test"
import { memberPermissions } from "../app/utils/organization-skills.ts"

const owner = { id: "o", email: "owner@example.org", role: "owner" } as const
const admin = { id: "a", email: "admin@example.org", role: "admin" } as const
const member = { id: "m", email: "member@example.org", role: "member" } as const
const members = [owner, admin, member]

test("last owner cannot step down or leave until another owner exists", () => {
  const people = { selfId: owner.id, members }
  deepStrictEqual(memberPermissions("owner", people, owner), { self: true, canChange: false, canRemove: false })
  deepStrictEqual(memberPermissions("owner", { ...people, members: [...members, { ...owner, id: "o2" }] }, owner),
    { self: true, canChange: true, canRemove: true })
  equal(memberPermissions("owner", people, admin).canChange, true)
})

test("admins can remove members but cannot change roles or remove other admins", () => {
  const people = { selfId: admin.id, members }
  deepStrictEqual(memberPermissions("admin", people, member), { self: false, canChange: false, canRemove: true })
  equal(memberPermissions("admin", people, owner).canRemove, false)
  equal(memberPermissions("admin", people, { ...admin, id: "a2" }).canRemove, false)
})

test("members can leave and cannot manage their teammates", () => {
  const people = { selfId: member.id, members }
  deepStrictEqual(memberPermissions("member", people, member), { self: true, canChange: false, canRemove: true })
  deepStrictEqual(memberPermissions("member", people, admin), { self: false, canChange: false, canRemove: false })
})
