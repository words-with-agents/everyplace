import { useRuntimeConfig } from "nuxt/server"
import { defineHandler, HTTPError } from "h3"
import { verifyMcpRequest } from "vite-hub/auth/mcp"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { isMember } from "../utils/access"
import { agentMcp, type BuiltInSkill } from "../utils/agent-mcp"
import designSheet from "../../plugins/everyplace/skills/design-sheet/SKILL.md?raw"
import designSheetTemplate from "../../plugins/everyplace/skills/design-sheet/assets/template.html?raw"

const builtInSkills: BuiltInSkill[] = [
  { id: "it_designsheet", name: "design-sheet", body: designSheet, files: { "assets/template.html": designSheetTemplate } },
]

export default defineHandler(async event => {
  const [error, caller] = await verifyMcpRequest(event.req)
  if (error) {
    return new Response(null, { status: 401, headers: {
      "WWW-Authenticate": `Bearer resource_metadata="${event.url.origin}/.well-known/oauth-protected-resource/mcp"`,
    } })
  }
  const { user } = caller
  const env = useServerEnv(event)
  if (!isMember({ email: user.email ?? "", emailVerified: user.emailVerified === true }, env))
    throw new HTTPError({ status: 403, message: "Account unavailable." })

  // While the switch is off, an assistant gets the same list as before.
  let onlineServices
  if (env.everyplace.services === "on") {
    const [{ serviceTools }, { openVault }, { clientPermission }] = await Promise.all([import("../utils/service-tools.ts"), import("../utils/open-vault.ts"), import("../utils/service-access.ts")])
    // It only decides which tools the assistant sees. The vault asks for the same permission again when one runs.
    const may = await clientPermission(db, user.id, caller.clientId, caller.scopes)
    if (may.read) onlineServices = serviceTools(openVault(event, { token: event.req.headers.get("authorization")!.replace(/^Bearer /i, "") }), event.url.origin, may.ask)
  }
  return agentMcp(db, caller, env.everyplace.productAdmins.unseal(), builtInSkills, useRuntimeConfig().public.everyplaceBuilt, onlineServices)(event)
})
