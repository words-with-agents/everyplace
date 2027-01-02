import { getRouterParam, H3, type H3Event, HTTPError, redirect } from "h3"
import * as v from "valibot"
import { serviceAddressHelp, serviceAddressLimit, serviceUrl } from "../../shared/service-address.ts"
import { neededFields } from "./service-mcp.ts"
import type { Vault } from "./service-vault.ts"

export const serviceAddress = v.pipe(v.string(), v.trim(), v.maxLength(serviceAddressLimit), v.check(address => !!serviceUrl(address), serviceAddressHelp))

async function readBody<T extends v.GenericSchema>(event: H3Event, schema: T) {
  const body = v.safeParse(schema, await event.req.json().catch(() => null))
  if (!body.success) throw new HTTPError({ status: 400, message: body.issues[0].message })
  return body.output
}

/** Finishes a connection when the service sends the person back, and returns the page that they see next. */
async function finish(vault: Vault, id: string, answer: URLSearchParams) {
  const finished = await vault.finishSignIn(id, { state: answer.get("state") ?? "", code: answer.get("code") ?? undefined, error: answer.get("error") ?? undefined })
  if (finished.connected) return `/services?service=${id}`
  const params = new URLSearchParams({ connect: finished.url, problem: answer.get("error") === "access_denied" ? "cancelled" : "failed" })
  if (finished.unconfirmed.length) params.set("unconfirmed", finished.unconfirmed[0]!)
  return `/services?${params}`
}

/** The routes under `/api/services`, for the person who is signed in. They only read the request: the vault decides what may happen. */
export function serveServices(event: H3Event, vault: Vault, isOperator: boolean) {
  const id = (event: H3Event) => getRouterParam(event, "id")!
  const tool = (event: H3Event) => getRouterParam(event, "tool", { decode: true })!
  const approval = (event: H3Event) => getRouterParam(event, "approval")!

  return new H3()
    .get("/api/services", async () => ({ services: (await vault.services()).map(({ id, name, account, connected }) => ({ id, name, account, connected })) }))
    .post("/api/services", async event => ({ url: await vault.signIn((await readBody(event, v.object({ address: serviceAddress }))).address) }))
    .delete("/api/services", () => vault.disconnect())
    // Whoever runs Everyplace calls this until nothing is left under an old key. It answers a number and never a key.
    .post("/api/services/keys", () => {
      if (!isOperator) throw new HTTPError({ status: 404 })
      return vault.reseal()
    })
    .get("/api/services/approvals/:approval", event => vault.approval(approval(event)))
    .post("/api/services/approvals/:approval", async event => vault.decide(approval(event), (await readBody(event, v.object({ approve: v.boolean() }))).approve))
    .post("/api/services/:id/approvals", async event => {
      const { tool, input } = await readBody(event, v.object({ tool: v.string(), input: v.record(v.string(), v.unknown()) }))
      const asked = await vault.ask(id(event), tool, input)
      if ("look" in asked) throw new HTTPError({ status: 409, message: "You have to look at this first, because it is new or changed." })
      if ("missing" in asked) throw new HTTPError({ status: 400, message: `The service also needs ${neededFields(asked.missing)}. Ask your assistant to write this again.` })
      return asked
    })
    .get("/api/services/:id", event => vault.service(id(event)))
    .delete("/api/services/:id", event => vault.disconnect(id(event)))
    .get("/api/services/:id/callback", async event => redirect(await finish(vault, id(event), event.url.searchParams)))
    .get("/api/services/:id/tools/:tool", async event => {
      const [{ alsoReads, id: service, name, url, account, connected }, { tools }] = await Promise.all([vault.service(id(event)), vault.tools(id(event))])
      const found = tools.find(({ name }) => name === tool(event))
      if (!found) throw new HTTPError({ status: 404, message: `${name} does not offer this tool now.` })
      const { inputSchema: _, ...about } = found
      return { ...about, alsoReads, service: { id: service, name, url, account, connected } }
    })
    .post("/api/services/:id/tools", async event =>
      vault.allow(id(event), (await readBody(event, v.object({ allow: v.array(v.object({ name: v.string(), hash: v.string() })) }))).allow, true))
    .post("/api/services/:id/tools/:tool", async event => {
      const { hash, allowed } = await readBody(event, v.object({ hash: v.string(), allowed: v.boolean() }))
      const { tools } = await vault.allow(id(event), [{ name: tool(event), hash }], allowed)
      if (!tools.some(({ name }) => name === tool(event))) throw new HTTPError({ status: 404, message: "The service does not offer this tool now." })
      return { allowed }
    })
    .handler(event)
}
