import { defineValidatedHandler, getValidatedRouterParams, HTTPError } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { SkillActionBody } from "../../../utils/skill-actions"
import { skillLibrary, skillRequest } from "../../../utils/skill-library"
import { authorizedSkillToken } from "../../../utils/skill-access"

export default defineValidatedHandler({
  validate: { body: SkillActionBody },
  async handler(event) {
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const input = await event.req.json()
    if (event.req.headers.has("authorization")) {
      const token = await authorizedSkillToken(db, event)
      if (token.itemId || token.workspaceId !== id || input.action === "token" || input.action === "revoke-token")
        throw new HTTPError({ status: 403, message: "Use a workspace management token. Manage tokens on the website." })
      return skillRequest(db, token.userId, id, input, { email: token.email, emailVerified: token.emailVerified })
    }
    const user = await requireUser(event)
    if (input.action === "show") return (await skillLibrary(db, user.id, id)).show(input.itemId, input.version, true)
    return skillRequest(db, user.id, id, input)
  },
})
