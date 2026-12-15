import { defineHandler, HTTPError } from "h3"
import { verifyMcpRequest } from "vite-hub/auth/mcp"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { isMember } from "../utils/access"
import { agentMcp } from "../utils/agent-mcp"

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

  return agentMcp(db, caller, env.everyplace.productAdmins.unseal())(event)
})
