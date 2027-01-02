import { defineHandler, getValidatedRouterParams } from "h3"
import { useAuth } from "vite-hub/auth/server"
import { db } from "vite-hub/database"
import { OrganizationReleaseParams } from "../../../../../../utils/organization-actions"
import { readAgentRelease, releaseResponse } from "../../../../../../utils/skill-access"

export default defineHandler(async event => {
  const { slug, name, version } = await getValidatedRouterParams(event, OrganizationReleaseParams)
  const release = await readAgentRelease(db, useAuth(event).api, event.req.headers.get("authorization"), { slug, name }, version, event.req.headers.get("if-none-match"))
  return releaseResponse(event, release.digest, { organization: slug, ...release })
})
