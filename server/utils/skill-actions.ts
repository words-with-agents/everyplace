import * as v from "valibot"
import { isAttachmentKey } from "../../shared/skill-files.ts"
import { SKILL_NAME, MAX_BODY } from "../../shared/item-rules.ts"
import { ItemParams, SkillTargetBody, MachineParams } from "./everyplace-schemas.ts"

const itemId = ItemParams.entries.itemId
const version = v.pipe(v.number(), v.integer(), v.minValue(1))
const name = v.pipe(v.string(), v.maxLength(64), v.regex(SKILL_NAME))
export const SkillFiles = v.pipe(
  v.unknown(),
  v.check(input => !input || typeof input !== "object" || Object.keys(input).every(isAttachmentKey), "Unsupported root attachment name."),
  v.record(v.string(), v.string()),
)
const folder = {
  name,
  body: v.pipe(v.string(), v.maxLength(MAX_BODY)),
  files: SkillFiles,
}
const id = v.pipe(v.string(), v.minLength(1), v.maxLength(64))
export const ProposalBody = v.strictObject({ ...folder, itemId, version })

export const SkillActionBody = v.variant("action", [
  v.strictObject({ action: v.literal("list") }),
  v.strictObject({ action: v.literal("browse") }),
  v.strictObject({ action: v.literal("install"), name, version }),
  v.strictObject({ action: v.literal("show"), itemId, version: v.optional(version) }),
  v.strictObject({ action: v.literal("publish"), ...folder }),
  v.strictObject({ action: v.literal("publish"), ...ProposalBody.entries }),
  v.strictObject({ action: v.literal("propose"), ...ProposalBody.entries }),
  v.strictObject({ action: v.literal("share"), itemId, email: v.pipe(v.string(), v.trim(), v.maxLength(254), v.email(), v.toLowerCase()), role: v.picklist(["read", "propose", "publish"]) }),
  v.strictObject({ action: v.literal("revoke"), itemId, grantId: id }),
  v.strictObject({ action: v.literal("preview"), invitationId: id }),
  v.strictObject({ action: v.literal("accept"), invitationId: id, version }),
  v.strictObject({ action: v.literal("decline"), invitationId: id }),
  v.strictObject({ action: v.literal("update"), itemId, version, following: v.boolean() }),
  v.strictObject({ action: v.literal("review"), itemId, proposalId: id, approve: v.boolean() }),
  v.strictObject({ action: v.literal("rollback"), itemId, version, restore: version }),
  v.strictObject({ action: v.literal("create-link"), itemId, version }),
  v.strictObject({ action: v.literal("revoke-link"), itemId, linkId: id }),
  v.strictObject({ action: v.literal("visibility"), itemId, version, public: v.boolean() }),
  v.strictObject({ action: v.literal("token"), itemId: v.optional(itemId) }),
  v.strictObject({ action: v.literal("revoke-token"), tokenId: id }),
  v.strictObject({ action: v.literal("target"), ...SkillTargetBody.entries, machineId: MachineParams.entries.machineId }),
])
