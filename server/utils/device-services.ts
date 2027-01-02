import { assertBodySize, type H3Event, HTTPError, readBody } from "h3"
import * as v from "valibot"
import { serviceToolNames } from "../../shared/mcp-tools.ts"
import { readingTools } from "./service-tools.ts"
import type { Vault } from "./service-vault.ts"

const useBody = v.object({
  tool: v.picklist([serviceToolNames.search, serviceToolNames.read]),
  input: v.optional(v.record(v.string(), v.unknown()), {}),
})
const MAX_BYTES = 64 * 1024

/**
 * Lets the gateway of a paired computer read the services of the person who owns its profile, with the tools that the
 * person already allowed. A computer cannot ask for a change: it gets the link where the person sends it. The vault
 * checks the computer. The gateway reads any status from 500 as an answer that was lost, so errors keep theirs here.
 */
export async function serveDeviceServices(event: H3Event, vault: Vault) {
  event.res.headers.set("cache-control", "no-store")
  assertBodySize(event, MAX_BYTES)
  const body = v.safeParse(useBody, await readBody(event))
  if (!body.success) throw new HTTPError({ status: 400, message: body.issues[0].message })
  const { input, handler } = readingTools(vault, event.url.origin)[body.output.tool]!
  const checked = await input!["~standard"].validate(body.output.input)
  if (checked.issues) throw new HTTPError({ status: 400, message: checked.issues[0]!.message })
  // These two tools use only their input. The rest of the context belongs to an MCP session, and there is none here.
  return handler(checked.value, { event } as Parameters<typeof handler>[1])
}
