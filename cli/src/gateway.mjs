import { lstatSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { isRecord, linkOnPath } from "skillrc/io"
import { hash, MAX_BODY, SKILL_NAME } from "./files.mjs"
import { isExecutorUrl, withCodexMcp } from "./connections.mjs"
import { plannedInput, use, validUse } from "./gateway-plan.mjs"
import { serveTools } from "./mcp-stdio.mjs"
import { containsSecret } from "./redaction.mjs"

const path = { type: "string", description: "An exact server.tool path returned by search." }
const operation = {
  type: "object", properties: { path, input: { type: "object" } }, required: ["path"], additionalProperties: false,
}
const step = { ...operation, properties: { ...operation.properties, use } }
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
  tool("execute", "Read in order", "Call up to ten tools in order. A read can take a value from an earlier result with `use`. Stops on the first failure. Accepts no code.", {
    type: "object", properties: { calls: { type: "array", description: "Between 1 and 10 reads.", items: step, minItems: 1, maxItems: limit } },
    required: ["calls"], additionalProperties: false,
  }),
]

const invalid = { error: { code: -32602, message: "Invalid gateway arguments." } }
const failure = message => ({ result: { isError: true, content: [{ type: "text", text: message }] } })
const sensitive = failure("Stopped before returning potentially sensitive data.")
const json = value => ({ result: { content: [{ type: "text", text: JSON.stringify(value) }] } })

const skills = tool("skills", "Profile skills", "List synced skill names or read one skill's instructions by name.", {
  type: "object", properties: { name: { type: "string" } }, additionalProperties: false,
})

function profileSkills(manifest, name) {
  if (name !== undefined && (typeof name !== "string" || !SKILL_NAME.test(name))) return invalid
  const store = dirname(manifest)
  const unavailable = failure("Could not read the selected profile skills. Check sync status.")
  try {
    if (!lstatSync(manifest).isFile() || !lstatSync(store).isDirectory()) return unavailable
    const { files } = JSON.parse(readFileSync(manifest, "utf8"))
    if (!isRecord(files)) return unavailable
    const names = []
    for (const [key, digest] of Object.entries(files)) {
      const [dir, skill, file, extra] = key.split("/")
      if (dir !== "skills" || file !== "SKILL.md" || extra !== undefined || !SKILL_NAME.test(skill)) continue
      if ((name !== undefined && name !== skill) || containsSecret(skill) || linkOnPath(store, key)) continue
      const path = join(store, key)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > MAX_BODY) continue
      const body = readFileSync(path, "utf8")
      if (hash(body) !== digest || containsSecret(body)) continue
      if (name !== undefined) return json({ name, body })
      names.push(skill)
    }
    return name === undefined ? json(names.sort()) : unavailable
  } catch {
    return unavailable
  }
}

function validCall(call, position, batch) {
  const schema = batch ? step : operation
  return isRecord(call) && typeof call.path === "string" && (call.input === undefined || isRecord(call.input))
    && Object.keys(call).every(key => Object.hasOwn(schema.properties, key))
    && (!batch || validUse(call.use, position, call.input))
}

function d1Document(target, input, document) {
  if (target.name !== "d1_studio" || target.server.httpOrigin !== "https://mcp.cloudflare.com"
    || typeof input.account_id !== "string" || !/^[a-f0-9]{32}$/i.test(input.account_id)
    || !isRecord(document) || !isRecord(document.database)
    || document.database.accountId !== input.account_id) return null
  const database = { ...document.database }
  delete database.accountId
  return { ...document, database }
}

function d1OutcomeContainsSecret(outcome) {
  if (!Array.isArray(outcome?.columns) || !Array.isArray(outcome.rows)) return false
  return outcome.rows.some(row => Array.isArray(row) && outcome.columns.some((column, index) =>
    typeof column === "string" && containsSecret(JSON.stringify({ [column]: row[index] }))))
}

function d1StepContainsSecret(step) {
  return d1OutcomeContainsSecret(step?.outcome) || (Array.isArray(step?.steps) && step.steps.some(d1StepContainsSecret))
}

function d1PreviewStep(step) {
  if (!isRecord(step)) return step
  const preview = { ...step }
  const outcome = step.outcome
  if (Array.isArray(outcome?.columns) && Array.isArray(outcome.rows)) {
    preview.outcome = { ...outcome, rows: outcome.rows.slice(0, 20).map(row =>
      Array.isArray(row) ? row.map(cell => {
        const text = typeof cell === "string" ? cell : JSON.stringify(cell)
        return text.length > 300 ? text.slice(0, 299) + "…" : cell
      }) : row) }
  }
  if (Array.isArray(step.steps)) preview.steps = step.steps.map(d1PreviewStep)
  return preview
}

function readResult(target, input, content, structuredContent) {
  const d1 = d1Document(target, input, structuredContent)
  if (d1) {
    if (containsSecret(JSON.stringify(d1)) || d1StepContainsSecret(d1) || d1StepContainsSecret(d1.answer)) return null
    const preview = d1PreviewStep(d1)
    if (isRecord(d1.answer)) preview.answer = d1PreviewStep(d1.answer)
    if (Array.isArray(d1.tables)) preview.tables = d1.tables.slice(0, 20)
    return { content: [{ type: "text", text: JSON.stringify(preview) }], structuredContent: d1 }
  }
  if (target.name !== "read_drop" || !isRecord(structuredContent) || !Object.hasOwn(structuredContent, "watch")) {
    return { content, structuredContent }
  }
  // Drop duplicates watch credentials in the text representation. Rebuild it from the document.
  const document = { ...structuredContent }
  delete document.watch
  return { content: [{ type: "text", text: JSON.stringify(document) }], structuredContent: document }
}

function watchResult(origin, content) {
  const [block] = content
  if (content.length !== 1 || block.type !== "text" || typeof block.text !== "string") return sensitive
  const { text } = block
  // Only the first line can carry one subscription from this connection's origin.
  const checked = text.replace(/^(Watch URL for [^\n]+: )(https:\/\/[^/\s]+)\/api\/watch\?key=([\w-]+)\n/,
    (line, label, host, key) => host === origin ? label + key + "\n" : line)
  if (containsSecret(checked)) return sensitive
  return { result: { content: [{ type: "text", text }] } }
}

const promptError = message => ({ error: { code: -32602, message } })

function watchPrompt(path, { description, inputSchema }) {
  const required = Array.isArray(inputSchema?.required) ? inputSchema.required : []
  const fields = Object.entries(isRecord(inputSchema?.properties) ? inputSchema.properties : {})
    .filter(([, schema]) => schema?.type === "string")
  return { name: path, description, arguments: fields.map(([name, schema]) => ({
    name, ...typeof schema.description === "string" && { description: schema.description }, required: required.includes(name),
  })) }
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
    const watch = name === "get_watch_prompt" && server.serverInfo?.name === "drop"
    if (watch && (!server.httpOrigin?.startsWith("https://") || !["oAuth", "bearerToken"].includes(server.authStatus))) continue
    available.set(path, { server, name, description, inputSchema, watch })
  }
  return available
}

export async function serveGateway({ env, home, allowed, manifest, input, output }) {
  if (manifest !== undefined && !isAbsolute(manifest)) throw new Error("--skills-from requires an absolute manifest path.")
  if (env.EVERYPLACE_GATEWAY || !home || !isAbsolute(home) || !allowed?.length ||
      allowed.some(path => !/^[a-z0-9_-]+\.[a-z0-9_-]+$/i.test(path) || /^executor\./i.test(path) || containsSecret(path))) {
    throw new Error("Run gateway --codex-home <absolute profile directory> --allow <server.tool> for direct tools only.")
  }
  const profile = { ...env, CODEX_HOME: home, EVERYPLACE_GATEWAY: "1" }
  const unavailable = "Could not complete the read. Check the selected Codex profile and its connections."
  // Native prompts mirror the allowed Drop watch tool for clients that use prompts/get.
  const watches = async read => {
    try {
      return await withCodexMcp(profile, home, async (servers, invoke) =>
        read(new Map(Array.from(catalog(servers, allowed)).filter(([, target]) => target.watch)), invoke))
    } catch {
      return { error: { code: -32603, message: unavailable } }
    }
  }
  const prompts = allowed.some(path => path.endsWith(".get_watch_prompt")) ? {
    list: () => watches(available => ({ result: { prompts: Array.from(available, ([path, target]) => watchPrompt(path, target)) } })),
    get: (name, args) => watches(async (available, invoke) => {
      const target = available.get(name)
      if (!target) return promptError("Prompt unavailable. List this profile's prompts.")
      const { arguments: fields } = watchPrompt(name, target)
      if (Object.keys(args).some(key => !fields.some(field => field.name === key))
          || fields.some(field => field.required && !Object.hasOwn(args, field.name))) return promptError("Unknown prompt or invalid arguments")
      const { content, isError } = await invoke(target.server, target.name, args)
      if (isError) return { error: { code: -32603, message: "The prompt read failed." } }
      const { result } = watchResult(target.server.httpOrigin, content)
      if (result.isError) return { error: { code: -32603, message: result.content[0].text } }
      return { result: { description: target.description, messages: [{ role: "user", content: result.content[0] }] } }
    }),
  } : undefined
  await serveTools(input, output, "everyplace-gateway", manifest ? [...tools, skills] : tools, async ({ name }, args) => {
    if (name === "skills") return profileSkills(manifest, args.name)
    const batch = name === "execute"
    const calls = batch ? args.calls : [args]
    if (name === "search") {
      if (args.query !== undefined && typeof args.query !== "string") return invalid
    } else if (!Array.isArray(calls) || !calls.length || calls.length > limit || !calls.every((call, position) => validCall(call, position, batch))) return invalid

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
        if (batch && calls.some(call => available.get(call.path).watch))
          return failure("Use call for the Drop watch prompt. No reads were made.")
        const results = []
        for (const call of calls) {
          const target = available.get(call.path)
          const input = plannedInput(call, results)
          if (!input) return failure(`Read ${results.length + 1} could not use the selected value. No further calls were made.`)
          const { content, structuredContent, isError } = await invoke(target.server, target.name, input)
          if (isError) return failure(`Read ${results.length + 1} failed. No further calls were made.`)
          if (target.watch) return watchResult(target.server.httpOrigin, content)
          const result = readResult(target, input, content, structuredContent)
          if (!result) return sensitive
          const sensitiveText = Array.isArray(result.content) && result.content.some(block =>
            block?.type === "text" && typeof block.text === "string" && containsSecret(block.text))
          if (sensitiveText || containsSecret(JSON.stringify(result))) return sensitive
          results.push(result)
        }
        return name === "call" ? { result: results[0] } : json(results)
      })
    } catch {
      return failure(unavailable)
    }
  }, prompts)
  return 0
}
