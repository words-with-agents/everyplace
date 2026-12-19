import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { useAuth } from "vite-hub/auth/server"
import { db } from "vite-hub/database"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { OrganizationActionBody } from "../../../utils/organization-actions"
import { signedInAs } from "../../../utils/organization-plugin"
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
      const auth = signedInAs(useAuth(event), person.userId)
      try {
        return await organizationRequest(db, auth, person.userId, id, input, { email: person.email, emailVerified: person.emailVerified })
      } finally {
        await auth.end()
      }
    }
    const user = await requireUser(event)
    const { api } = useAuth(event)
    return organizationRequest(db, { api, headers: async () => event.req.headers }, user.id, id, input)
  },
})
