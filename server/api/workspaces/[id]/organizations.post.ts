import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { useAuth } from "vite-hub/auth/server"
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
    const { api } = useAuth(event)
    // A CLI token in `Authorization` stands in for the session on the organization plugin's endpoints (`apiKeys()`).
    const auth = { api, headers: async () => event.req.headers }
    if (event.req.headers.has("authorization")) {
      const person = await authorizedOrganizationToken(db, api, event, input, id)
      return organizationRequest(db, auth, person.userId, id, input, { email: person.email, emailVerified: person.emailVerified })
    }
    const user = await requireUser(event)
    return organizationRequest(db, auth, user.id, id, input, {
      email: user.email,
      emailVerified: user.emailVerified,
      checkOwnership: true,
    })
  },
})
