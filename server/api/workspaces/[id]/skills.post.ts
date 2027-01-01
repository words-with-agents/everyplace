import { defineValidatedHandler, getValidatedRouterParams, HTTPError } from "h3"
import { useAuth } from "vite-hub/auth/server"
import { useServerEnv } from "vite-hub/env"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { SkillActionBody } from "../../../utils/skill-actions"
import { skillLibrary, skillRequest, skillTokenRequest } from "../../../utils/skill-library"
import { authorizedSkillToken } from "../../../utils/skill-access"

export default defineValidatedHandler({
  validate: { body: SkillActionBody },
  async handler(event) {
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const input = await event.req.json()
    if (event.req.headers.has("authorization")) {
      const token = await authorizedSkillToken(db, useAuth(event).api, event)
      if (input.action === "create-link" || input.action === "revoke-link")
        throw new HTTPError({ status: 403, message: "Manage skill links on the website." })
      if (token.itemId || token.workspaceId !== id || input.action === "token" || input.action === "revoke-token")
        throw new HTTPError({ status: 403, message: "Use a profile management token. Manage tokens on the website." })
      return skillRequest(db, token.userId, id, input, { email: token.email, emailVerified: token.emailVerified })
    }
    const user = await requireUser(event)
    const verified = { email: user.email, emailVerified: user.emailVerified, checkOwnership: true }
    if (input.action === "token" || input.action === "revoke-token")
      return skillTokenRequest(db, useAuth(event).api, user.id, id, input, verified)
    if (input.action === "show") return (await skillLibrary(db, user.id, id, verified)).show(input.itemId, input.version, true, useServerEnv(event).auth.secret.unseal())
    return skillRequest(db, user.id, id, input, verified)
  },
})
