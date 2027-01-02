import { eq } from "drizzle-orm"
import { assertBodySize, type H3Event, HTTPError, readBody } from "h3"
import * as v from "valibot"
import type { useServerEnv } from "vite-hub/env"
import { requireRateLimit } from "vite-hub/rate-limit"
import { serviceToolNames } from "../../shared/mcp-tools.ts"
import { user } from "../databases/default/auth.ts"
import { everyplaceMachines, everyplaceWorkspaces } from "../databases/default/everyplace.ts"
import { isMember } from "./access.ts"
import { REMOVED_COMPUTER_MESSAGE, SKILLS_ONLY_MESSAGE } from "./device-inline.ts"
import type { Db } from "./everyplace.ts"
import { machineWhere } from "./machine-keys.ts"
import { serviceTools } from "./service-tools.ts"

const useBody = v.object({
  tool: v.picklist([serviceToolNames.search, serviceToolNames.read]),
  input: v.optional(v.record(v.string(), v.unknown()), {}),
})
const MAX_BYTES = 64 * 1024

/**
 * Lets the gateway of a paired computer read the services of the person who owns its profile, with the tools that the
 * person already allowed. A computer cannot ask for a change: it gets the link where the person sends it.
 */
export async function serveDeviceServices(event: H3Event, db: Db, env: ReturnType<typeof useServerEnv>) {
  event.res.headers.set("cache-control", "no-store")
  const [computer] = await db.select({
    id: everyplaceMachines.id, skillsOnly: everyplaceMachines.skillsOnly,
    userId: user.id, email: user.email, emailVerified: user.emailVerified,
  }).from(everyplaceMachines)
    .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId))
    .innerJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .where(await machineWhere(event.req.headers.get("authorization")))
  if (!computer) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  if (computer.skillsOnly) throw new HTTPError({ status: 403, message: SKILLS_ONLY_MESSAGE })
  if (!isMember(computer, env)) throw new HTTPError({ status: 403, message: "Account unavailable." })
  await requireRateLimit(event, "device-services", { limit: 60, window: "1m", key: computer.id })

  assertBodySize(event, MAX_BYTES)
  const body = v.safeParse(useBody, await readBody(event))
  if (!body.success) throw new HTTPError({ status: 400, message: body.issues[0].message })
  const { input, handler } = serviceTools(db, computer.userId, env.everyplace.servicesKeys.unseal(), event.url.origin, false)[body.output.tool]!
  const checked = await input!["~standard"].validate(body.output.input)
  if (checked.issues) throw new HTTPError({ status: 400, message: checked.issues[0]!.message })
  // These two tools use only their input. The rest of the context belongs to an MCP session, and there is none here.
  return handler(checked.value, { event } as Parameters<typeof handler>[1])
}
