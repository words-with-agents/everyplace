import { serviceDescriptions } from "../../cli/src/online-services.mjs"
import { serviceToolNames } from "../../shared/mcp-tools.ts"
import { toStandardJsonSchema } from "@valibot/to-json-schema"
import { HTTPError } from "h3"
import { defineMcpTool, type McpToolDefinition } from "vite-hub/mcp"
import * as v from "valibot"
import { missingFields, neededFields } from "./service-mcp.ts"
import type { Vault } from "./service-vault.ts"
import { namedServices, serviceUrl } from "../../shared/service-address.ts"

/** The most tools in one search answer. */
const MAX_RESULTS = 100

const input = <T extends v.GenericSchema>(schema: T) => toStandardJsonSchema(schema)
const useInput = input(v.object({
  service: v.pipe(v.string(), v.description("The id from search_services")),
  tool: v.string(),
  input: v.optional(v.record(v.string(), v.unknown()), {}),
}))

const outcomes = {
  waiting: "The person has not decided yet.",
  running: "The person approved it, and the service has not answered yet.",
  done: "The service received it once. Everyplace does not keep its answer: read the service if you need to check it.",
  denied: "The person said no. Do not ask again unless they want it.",
  failed: "It did not run: the service refused it, or it describes the tool differently now.",
  unknown: "The service got it and did not confirm it, so it may have happened. Never repeat it before the person checks the service.",
}

/** Everyplace wrote the text of these errors, but the MCP library prints any error over 499 and hides its text from the assistant. */
const tell = (error: unknown) => error instanceof HTTPError && error.status >= 500 ? new HTTPError({ status: 424, message: error.message }) : error
const telling = (tools: Record<string, McpToolDefinition>) => Object.fromEntries(Object.entries(tools).map(([name, tool]) =>
  [name, { ...tool, handler: async (...input: Parameters<typeof tool.handler>) => {
    try {
      return await tool.handler(...input)
    } catch (error) {
      throw tell(error)
    }
  } }])) as Record<string, McpToolDefinition>

const links = (origin: string) => {
  const page = (query: Record<string, string>) => `${origin}/services?${new URLSearchParams(query)}`
  return { page, needsPerson: (message: string, query: Record<string, string>) => ({ status: "needs_person", url: page(query), message: `${message} Give the person this link. You cannot do it for them.` }) }
}

/** Refuses a request that the service would refuse, before the person reviews it. */
const needsFields = (missing: string[]) => new HTTPError({ status: 400, message: `This tool needs ${neededFields(missing)}. Call search_services with the service to see its input.` })

/** The two tools that only find and read, for whoever may read. */
export function readingTools(vault: Vault, origin: string): Record<string, McpToolDefinition> {
  const { page, needsPerson } = links(origin)
  return {
    [serviceToolNames.search]: defineMcpTool({
      title: "Find online services",
      description: serviceDescriptions.search,
      annotations: { readOnlyHint: true, openWorldHint: true },
      input: input(v.object({ query: v.optional(v.pipe(v.string(), v.maxLength(1000), v.description("The name of the service or its https:// address, and words of a tool"))), service: v.optional(v.string()) })),
      async handler({ query = "", service: id }) {
        const words = query.split(/\s+/).filter(Boolean)
        const terms = words.map(word => ({ address: serviceUrl(word)?.href, text: word.toLowerCase() }))
        /** The text of a tool is for the assistant only after the person could see it, so a new or changed one is just its name. */
        const seen = <T extends { name: string; description: string }>(service: string, tool: T, waits: boolean | undefined) =>
          waits ? { name: tool.name, description: "", changed: true, url: page({ service, tool: tool.name }) } : tool
        const matching = <T extends { name: string; description: string }>(service: { name: string; url: string }, tools: T[]) =>
          tools.filter(tool => terms.every(({ address, text }) => address ? service.url === address : `${service.name} ${tool.name} ${tool.description}`.toLowerCase().includes(text)))
        if (id) {
          const service = await vault.tools(id)
          const tools = matching(service, service.tools.map(({ name, description, reads, inputSchema, changed }) => seen(id, { name, description, reads, inputSchema }, changed)))
          return { services: [{ id, name: service.name, url: page({ service: id }), tools }] }
        }
        const all = (await vault.services()).map(service => ({ ...service, tools: service.tools.map(({ name, description, reads, pendingReview }) => seen(service.id, { name, description, reads }, pendingReview)) }))
        const connect = namedServices(words)
          .filter(({ url }) => !all.some(service => service.url === url.href && service.connected))
          .map(({ name, url }) => ({ name, url: page({ connect: url.href }) }))
        const matches = words.length ? all.map(service => ({ ...service, tools: matching(service, service.tools) })).filter(({ tools }) => tools.length) : all
        let left = MAX_RESULTS, more = false
        // A question that matches no tool still shows what is there, so nobody has to guess the right words.
        const services = (matches.length ? matches : all).map(({ id, name, account, connected, tools }) => {
          const shown = tools.slice(0, left)
          left -= shown.length
          more ||= shown.length < tools.length
          return { id, name, account, connected, url: page({ service: id }), tools: shown }
        })
        return {
          services,
          ...(connect.length || !matches.length ? {
            connect: connect.length ? connect : [{ name: "Another service", url: page({ connect: "" }) }],
            message: "If the service that the person needs is not connected, give them its link in connect. They sign in there, come back and write ok. You cannot do it for them.",
          } : {}),
          ...(more ? { more: "There are more tools. Pass a query or a service." } : {}),
        }
      },
    }),

    [serviceToolNames.read]: defineMcpTool({
      title: "Read from a service",
      description: serviceDescriptions.read,
      annotations: { readOnlyHint: true, openWorldHint: true },
      input: useInput,
      async handler(use) {
        const answer = await vault.read(use.service, use.tool, use.input)
        const look = (message: string) => needsPerson(message, { service: use.service, tool: use.tool })
        if ("result" in answer) {
          const { result } = answer
          const failed = result !== null && typeof result === "object" && "isError" in result && result.isError === true
          return { status: failed ? "failed" : "done", result }
        }
        if (answer.stopped === "writes") {
          const now = (await vault.tools(use.service)).tools.find(({ name }) => name === use.tool)
          const missing = now ? missingFields(now, use.input) : []
          if (missing.length) throw needsFields(missing)
          // Only the link holds the draft, so a tool that reads stores nothing. The parentheses would end a link in Markdown.
          const draft = encodeURIComponent(JSON.stringify(use.input)).replace(/[()]/g, sign => sign === "(" ? "%28" : "%29")
          const person = needsPerson("This tool can change something, so nothing was sent. If you have write_service, use that instead. If not, the person reviews this draft and sends it from the link.", { service: use.service, draft: use.tool })
          return { ...person, url: `${person.url}#${draft}` }
        }
        return look({
          "unseen": "The person has not seen this tool yet.",
          "not allowed": "The person has to allow this tool first.",
          "changed": "This tool changed since the person allowed it.",
        }[answer.stopped])
      },
    }),
  }
}

/** The tools that let an assistant use the services that its person connected. An assistant that may only read gets the first two. */
export function serviceTools(vault: Vault, origin: string, canAsk: boolean): Record<string, McpToolDefinition> {
  const { needsPerson } = links(origin), reading = readingTools(vault, origin)
  if (!canAsk) return telling(reading)

  return telling({
    ...reading,

    [serviceToolNames.write]: defineMcpTool({
      title: "Ask to change something in a service",
      description: "Ask the person to run a tool that can change, send, share, delete or pay. They see exactly this input and approve it once, within 15 minutes. Nothing is sent before that. Then use check_approval.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      input: useInput,
      async handler(use) {
        const asked = await vault.ask(use.service, use.tool, use.input)
        if ("missing" in asked) throw needsFields(asked.missing)
        if ("look" in asked) return needsPerson("The person has to look at this tool first, because it is new or changed.", { service: use.service, tool: use.tool })
        return { ...needsPerson("The person has to approve this.", { approval: asked.approval }), approval: asked.approval }
      },
    }),

    [serviceToolNames.approval]: defineMcpTool({
      title: "Check an approval",
      description: "See what became of a request from write_service. You cannot approve it.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      input: input(v.object({ approval: v.string() })),
      async handler({ approval: id }) {
        const { status } = await vault.approval(id)
        return { status: status === "running" ? "waiting" : status, message: outcomes[status] }
      },
    }),
  })
}
