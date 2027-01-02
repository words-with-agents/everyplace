import { createHash } from "node:crypto"
import { HTTPError } from "h3"
import * as v from "valibot"

/** The most tools Everyplace reads from one service. */
const MAX_TOOLS = 300
/** A service can list its tools in parts, and each part is one more request. These are enough for 300 tools in parts of 8, the smallest seen in a real server. */
const MAX_PAGES = 40

const refused = (message: string) => new HTTPError({ status: 502, message })

const toolSchema = v.object({
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  title: v.optional(v.string()),
  description: v.optional(v.string(), ""),
  inputSchema: v.record(v.string(), v.unknown()),
  outputSchema: v.optional(v.unknown()),
  annotations: v.optional(v.record(v.string(), v.unknown())),
})
const replySchema = v.object({ id: v.number(), result: v.optional(v.unknown()), error: v.optional(v.object({ message: v.string() })) })

/** A tool as its service describes it now. `hash` changes when anything that a person judges it by changes. */
export type LiveTool = v.InferOutput<typeof toolSchema> & { reads: boolean; hash: string }

const sorted = (value: unknown) => JSON.stringify(value, (_, part) =>
  part && typeof part === "object" && !Array.isArray(part) ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : 1)) : part)

/** The reply to `id`: a service answers with one JSON message, or with a stream of events that has it. */
async function readReply(response: Response, id: number) {
  if (!response.ok) {
    await response.body?.cancel()
    throw refused(`The service answered ${response.status}.`)
  }
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    const reply = v.parse(replySchema, await response.json())
    if (reply.id !== id) throw refused("The service answered a different request.")
    return reply
  }
  let event = "", end = ""
  // Leaving the loop cancels the stream, which a service may keep open.
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    // The blank line after an event can be cut between chunks, so its last 3 characters are read again. The rest is read once.
    const parts = (end + chunk).split(/\r?\n\r?\n/)
    const open = parts.pop()!
    for (const part of parts) {
      const data = (event + part).split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n")
      event = ""
      const reply = data.trim() ? v.safeParse(replySchema, JSON.parse(data)) : undefined
      if (reply?.success && reply.output.id === id) return reply.output
    }
    event += open.slice(0, -3)
    end = open.slice(-3)
  }
  throw refused("The service ended the connection without an answer.")
}

/** Starts a session with a service. `send` posts one message with these headers and the person's key; `tool` names the tool that it runs. */
export async function openService(send: (body: string, headers: Record<string, string>, tool?: string) => Promise<Response>) {
  const headers: Record<string, string> = { "accept": "application/json, text/event-stream", "content-type": "application/json" }
  let lastId = 0
  async function ask(method: string, params: object, tool?: string) {
    const id = ++lastId
    const response = await send(JSON.stringify({ jsonrpc: "2.0", id, method, params }), headers, tool)
    const session = response.headers.get("mcp-session-id")
    if (session) headers["mcp-session-id"] = session
    const { result, error } = await readReply(response, id)
    if (error) throw refused(`The service answered an error: ${error.message.slice(0, 500)}`)
    return result
  }

  const { protocolVersion } = v.parse(v.object({ protocolVersion: v.string() }),
    await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Everyplace", version: "1" } }))
  headers["mcp-protocol-version"] = protocolVersion
  await (await send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), headers)).body?.cancel()

  return {
    async tools() {
      const tools: LiveTool[] = []
      let cursor: string | undefined, pages = 0
      do {
        const page = v.parse(v.object({ tools: v.array(toolSchema), nextCursor: v.optional(v.string()) }), await ask("tools/list", cursor ? { cursor } : {}))
        tools.push(...page.tools.map(tool => {
          const { readOnlyHint, destructiveHint } = tool.annotations ?? {}, both = readOnlyHint === true && destructiveHint === true
          // A tool that says both counts as one that the person has not seen, whatever they decided about it before.
          return { ...tool, reads: readOnlyHint === true && !both, hash: createHash("sha256").update(sorted(both ? { ...tool, both } : tool)).digest("base64url") }
        }))
        cursor = page.nextCursor
        if (tools.length > MAX_TOOLS || (cursor && !page.tools.length)) throw refused(`The service has more than ${MAX_TOOLS} tools.`)
        if (cursor && ++pages === MAX_PAGES) throw refused("The service sends its list of tools in too many small parts, so Everyplace stopped reading it.")
      } while (cursor)
      if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw refused("The service listed the same tool name twice.")
      return tools
    },
    run: (tool: string, input: Record<string, unknown>) => ask("tools/call", { name: tool, arguments: input }, tool),
  }
}
