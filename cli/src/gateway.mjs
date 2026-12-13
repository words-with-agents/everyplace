import { isAbsolute } from "node:path"
import { isExecutorUrl, withCodexMcp } from "./connections.mjs"
import { serveTools } from "./mcp-stdio.mjs"
import { containsSecret } from "./redaction.mjs"

const path = { type: "string", description: "An exact server.tool path returned by search." }
const operation = {
  type: "object", properties: { path, input: { type: "object" } }, required: ["path"], additionalProperties: false,
}
const limit = 10
function tool(name, title, description, inputSchema) {
  return { name, description, inputSchema, annotations: { title, readOnlyHint: true, destructiveHint: false } }
}
const tools = [
  tool("search", "Find tools", "Search available read-only tools by path or description.", {
    type: "object", properties: { query: { type: "string" } }, additionalProperties: false,
  }),
  tool("describe", "Tool details", "Get a tool's input schema before calling it.", {
    type: "object", properties: { path }, required: ["path"], additionalProperties: false,
  }),
  tool("call", "Read from one tool", "Call a single selected tool. Use its input schema.", operation),
  tool("execute", "Read in order", "Call up to ten tools in order. Stops on the first failure. Accepts no code.", {
    type: "object", properties: { calls: { type: "array", description: "Between 1 and 10 reads.", items: operation, minItems: 1, maxItems: limit } },
    required: ["calls"], additionalProperties: false,
  }),
]

const invalid = { error: { code: -32602, message: "Invalid gateway arguments." } }
const failure = message => ({ result: { isError: true, content: [{ type: "text", text: message }] } })
const json = value => ({ result: { content: [{ type: "text", text: JSON.stringify(value) }] } })
const object = value => !!value && typeof value === "object" && !Array.isArray(value)

function validCall(call) {
  return object(call) && typeof call.path === "string" && (call.input === undefined || object(call.input))
    && Object.keys(call).every(key => Object.hasOwn(operation.properties, key))
}

function readResult(name, content, structuredContent) {
  if (name !== "read_drop" || !object(structuredContent) || !Object.hasOwn(structuredContent, "watch")) {
    return { content, structuredContent }
  }
  // Drop duplicates watch credentials in the text representation. Rebuild it from the document.
  const document = { ...structuredContent }
  delete document.watch
  return { content: [{ type: "text", text: JSON.stringify(document) }], structuredContent: document }
}

function catalog(servers, allowed) {
  const available = new Map()
  for (const path of allowed) {
    const [alias, name] = path.split(".")
    const matches = servers.filter(server => server.name === alias)
    if (matches.length !== 1) continue
    const [server] = matches
    if (server.runtimeStatus !== "connected" || server.toolsError || server.authStatus === "notLoggedIn") continue
    const url = server.httpUrl || server.httpOrigin
    if (url && isExecutorUrl(new URL(url))) continue
    const tool = server.tools[name]
    if (tool?.name !== name || tool.annotations?.readOnlyHint !== true || tool.annotations.destructiveHint) continue
    const { description = "", inputSchema } = tool
    if (containsSecret(JSON.stringify({ description, inputSchema }))) continue
    available.set(path, { server, name, description, inputSchema })
  }
  return available
}

export async function serveGateway({ env, home, allowed, input, output }) {
  if (env.EVERYPLACE_GATEWAY || !home || !isAbsolute(home) || !allowed?.length ||
      allowed.some(path => !/^[a-z0-9_-]+\.[a-z0-9_-]+$/i.test(path) || /^executor\./i.test(path) || containsSecret(path))) {
    throw new Error("Run gateway --codex-home <absolute profile directory> --allow <server.tool> for direct tools only.")
  }
  const profile = { ...env, CODEX_HOME: home, EVERYPLACE_GATEWAY: "1" }
  await serveTools(input, output, "everyplace-gateway", tools, async ({ name }, args) => {
    const calls = name === "execute" ? args.calls : [args]
    if (name === "search") {
      if (args.query !== undefined && typeof args.query !== "string") return invalid
    } else if (!Array.isArray(calls) || !calls.length || calls.length > limit || !calls.every(validCall)) return invalid

    try {
      return await withCodexMcp(profile, home, async (servers, invoke) => {
        const available = catalog(servers, allowed)
        if (name === "search") {
          const query = args.query?.toLowerCase() ?? ""
          return json(Array.from(available, ([path, { description }]) => ({ path, description }))
            .filter(({ path, description }) => (path + " " + description).toLowerCase().includes(query)))
        }
        if (!calls.every(call => available.has(call.path))) return failure("Tool unavailable. Search this profile for allowed reads.")
        if (name === "describe") {
          const { description, inputSchema } = available.get(args.path)
          return json({ path: args.path, description, inputSchema })
        }
        const results = []
        for (const call of calls) {
          const target = available.get(call.path)
          const { content, structuredContent, isError } = await invoke(target.server, target.name, call.input ?? {})
          if (isError) return failure(`Read ${results.length + 1} failed. No further calls were made.`)
          const result = readResult(target.name, content, structuredContent)
          if (containsSecret(JSON.stringify(result))) return failure("Stopped before returning potentially sensitive data.")
          results.push(result)
        }
        return name === "call" ? { result: results[0] } : json(results)
      })
    } catch {
      return failure("Could not complete the read. Check the selected Codex profile and its connections.")
    }
  })
  return 0
}
