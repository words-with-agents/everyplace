import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { OrganizationActionBody } from "../../utils/organization-actions"
import { organizationRequest } from "../../utils/organizations"
import { authorizedOrganizationToken } from "../../utils/skill-access"

export default defineValidatedHandler({
  validate: { body: OrganizationActionBody },
  async handler(event) {
    const input = await event.req.json()
    const person = await authorizedOrganizationToken(db, event, input)
    return organizationRequest(db, person.userId, person.workspaceId, input)
  },
})
