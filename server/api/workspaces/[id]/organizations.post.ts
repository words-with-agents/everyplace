import { defineValidatedHandler, getValidatedRouterParams, HTTPError } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { isMember } from "../../../utils/access"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { OrganizationActionBody } from "../../../utils/organization-actions"
import { organizationRequest } from "../../../utils/organizations"
import { organizationCliUser } from "../../../utils/skill-access"
import { requireUser } from "../../../utils/user"

export default defineValidatedHandler({
  validate: { body: OrganizationActionBody },
  async handler(event) {
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const input = await event.req.json()
    const authorization = event.req.headers.get("authorization")
    if (authorization !== null) {
      const person = await organizationCliUser(db, authorization, id, input)
      if (!isMember(person, useServerEnv(event))) throw new HTTPError({ status: 403 })
      return organizationRequest(db, person.userId, id, input)
    }
    const user = await requireUser(event)
    return organizationRequest(db, user.id, id, input)
  },
})
