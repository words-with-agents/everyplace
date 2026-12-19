import { defineValidatedHandler } from "h3"
import { useAuth } from "vite-hub/auth/server"
import { db } from "vite-hub/database"
import { OrganizationActionBody } from "../../utils/organization-actions"
import { signedInAs } from "../../utils/organization-plugin"
import { organizationRequest } from "../../utils/organizations"
import { authorizedOrganizationToken } from "../../utils/skill-access"

export default defineValidatedHandler({
  validate: { body: OrganizationActionBody },
  async handler(event) {
    const input = await event.req.json()
    const person = await authorizedOrganizationToken(db, event, input)
    const auth = signedInAs(useAuth(event), person.userId)
    try {
      return await organizationRequest(db, auth, person.userId, person.workspaceId, input)
    } finally {
      await auth.end()
    }
  },
})
