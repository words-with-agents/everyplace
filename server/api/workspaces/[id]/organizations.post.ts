import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { OrganizationActionBody } from "../../../utils/organization-actions"
import { organizationRequest } from "../../../utils/organizations"
import { authorizedOrganizationToken } from "../../../utils/skill-access"
import { requireUser } from "../../../utils/user"

export default defineValidatedHandler({
  validate: { body: OrganizationActionBody },
  async handler(event) {
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const input = await event.req.json()
    if (event.req.headers.has("authorization")) {
      const person = await authorizedOrganizationToken(db, event, input, id)
      return organizationRequest(db, person.userId, id, input, { email: person.email, emailVerified: person.emailVerified })
    }
    const user = await requireUser(event)
    return organizationRequest(db, user.id, id, input)
  },
})
