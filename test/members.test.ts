import assert from "node:assert/strict"
import { test } from "node:test"
import { isAllowedMember, memberPolicy, parseMembers } from "../server/utils/access.ts"

const allowed = parseMembers(" Ana@Example.com, ,bo@example.com ")
const ana = { email: "ana@example.com", emailVerified: true }

test("an empty list lets anyone in and sets no policy", () => {
  assert.equal(isAllowedMember({ email: "x@y.z" }, parseMembers("")), true)
  assert.equal(memberPolicy(parseMembers("")), undefined)
})

test("sign-up hook and access policy agree on who is a member", async () => {
  const policy = memberPolicy(allowed)
  const people = [
    ana,
    { email: "ANA@example.com", emailVerified: true },
    { email: "ana@example.com", emailVerified: false },
    { email: "ana@example.com" },
    { email: "eve@example.com", emailVerified: true },
  ]
  for (const user of people) {
    const expected = isAllowedMember(user, allowed)
    assert.equal(await policy!.allow({ user } as never), expected, user.email)
  }
  assert.equal(isAllowedMember(ana, allowed), true)
  assert.equal(isAllowedMember(people[2]!, allowed), false)
  assert.equal(isAllowedMember(people[4]!, allowed), false)
})
