import { defineValidatedHandler } from "h3"
import { useAuth } from "vite-hub/auth/server"
import { db } from "vite-hub/database"
import { OrganizationActionBody } from "../../utils/organization-actions"
import { organizationRequest } from "../../utils/organizations"
import { authorizedOrganizationToken } from "../../utils/skill-access"

export default defineValidatedHandler({
  validate: { body: OrganizationActionBody },
  async handler(event) {
    const input = await event.req.json()
    const { api } = useAuth(event)
    const person = await authorizedOrganizationToken(db, api, event, input)
    return organizationRequest(db, { api, headers: async () => event.req.headers }, person.userId, person.workspaceId, input, {
      email: person.email,
      emailVerified: person.emailVerified,
    })
  },
})
