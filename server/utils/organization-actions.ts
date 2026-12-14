import * as v from "valibot"
import { SKILL_NAME } from "../../shared/item-rules.ts"
import { ItemParams } from "./everyplace-schemas.ts"
import { SkillActionBody } from "./skill-actions.ts"

const slug = v.pipe(v.string(), v.maxLength(63), v.regex(SKILL_NAME))
const role = v.picklist(["owner", "admin", "member"])
const id = v.pipe(v.string(), v.minLength(1), v.maxLength(64))
const email = v.pipe(v.string(), v.trim(), v.maxLength(254), v.email(), v.toLowerCase())
const name = v.pipe(v.string(), v.maxLength(64), v.regex(SKILL_NAME))
const version = v.pipe(v.number(), v.integer(), v.minValue(1))

export const OrganizationBody = v.object({ slug })

export const OrganizationReleaseParams = v.object({
  slug, name, version: v.pipe(v.string(), v.regex(/^[1-9]\d*$/), v.toNumber(), v.safeInteger()),
})

export const OrganizationActionBody = v.variant("action", [
  v.strictObject({ action: v.literal("list") }),
  v.strictObject({ action: v.literal("create"), ...OrganizationBody.entries }),
  v.strictObject({ action: v.literal("members"), slug }),
  v.strictObject({ action: v.literal("invite"), slug, email, role }),
  v.strictObject({ action: v.literal("accept"), invitationId: id }),
  v.strictObject({ action: v.literal("cancel"), slug, invitationId: id }),
  v.strictObject({ action: v.literal("role"), slug, memberId: id, role }),
  v.strictObject({ action: v.literal("remove"), slug, memberId: id }),
  v.strictObject({ action: v.literal("skills"), slug, input: SkillActionBody }),
  v.strictObject({ action: v.literal("install"), slug, name, version: v.optional(version) }),
  v.strictObject({ action: v.literal("update"), slug: v.optional(slug), name: v.optional(name) }),
  v.strictObject({ action: v.literal("cli-token") }),
  v.strictObject({ action: v.literal("revoke-cli"), tokenId: id }),
  v.strictObject({ action: v.literal("agent-token"), slug, name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
    itemIds: v.pipe(v.array(ItemParams.entries.itemId), v.minLength(1), v.maxLength(100)) }),
  v.strictObject({ action: v.literal("revoke-agent"), slug, tokenId: id }),
])
