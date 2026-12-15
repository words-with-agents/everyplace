import { isAbsolute } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { isRecord } from "skillrc/io"
import { isExecutorUrl, withCodexMcp } from "./connections.mjs"
import { plannedInput, use, validUse } from "./gateway-plan.mjs"
import { profileSkills, skillsTool } from "./gateway-skills.mjs"
import { serveTools } from "./mcp-stdio.mjs"
import { containsSecret } from "./redaction.mjs"
import { rankEntries } from "./shared.mjs"

const path = { type: "string", description: "An exact server.tool path returned by search." }
const expectedEndpoint = { type: "string", format: "uri", description: "Require an exact match to the live connection's full HTTP(S) endpoint." }
const selection = { path, expectedEndpoint }
const operation = {
  type: "object", properties: { ...selection, input: { type: "object" } }, required: ["path"], additionalProperties: false,
}
const step = { ...operation, properties: { ...operation.properties, use } }
const limit = 10
function tool(name, title, description, inputSchema) {
  return { name, description, inputSchema, annotations: { title, readOnlyHint: true, destructiveHint: false } }
}
const tools = [
  tool("search", "Find tools", "Find available read-only tools by words in the path and description. Omit query to list all.", {
    type: "object", properties: { query: { type: "string" } }, additionalProperties: false,
  }),
  tool("describe", "Tool details", "Get a tool's input schema before calling it.", {
    type: "object", properties: selection, required: ["path"], additionalProperties: false,
  }),
  tool("call", "Read from one tool", "Call a single selected tool. Use its input schema.", operation),
  tool("execute", "Read in order", "Call up to ten tools in order. A read can take a value from an earlier result with `use`. Stops on the first failure. Accepts no code.", {
    type: "object", properties: { calls: { type: "array", description: "Between 1 and 10 reads.", items: step, minItems: 1, maxItems: limit } },
    required: ["calls"], additionalProperties: false,
  }),
]

const invalid = { error: { code: -32602, message: "Invalid gateway arguments." } }
const failure = message => ({ result: { isError: true, content: [{ type: "text", text: message }] } })
const endpointMismatch = failure("Could not verify the expected endpoint for the selected tool. No reads were made.")
const sensitive = failure("Stopped before returning potentially sensitive data.")
const json = value => ({ result: { content: [{ type: "text", text: JSON.stringify(value) }] } })
const skills = attachments => {
  const { description, inputSchema } = skillsTool(attachments)
  return tool("skills", "Profile skills", description, inputSchema)
}

function validCall(call, position, batch) {
  const schema = batch ? step : operation
  return isRecord(call) && typeof call.path === "string" && (call.input === undefined || isRecord(call.input))
    && validEndpoint(call.expectedEndpoint)
    && Object.keys(call).every(key => Object.hasOwn(schema.properties, key))
    && (!batch || validUse(call.use, position, call.input))
}

function validEndpoint(endpoint) {
  if (endpoint === undefined) return true
  if (typeof endpoint !== "string") return false
  const url = URL.parse(endpoint)
  return url?.protocol === "https:" || url?.protocol === "http:"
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
const promptFailure = message => ({ error: { code: -32603, message } })
// Bounds for prompts backed by a tool call: argument size in, text-only content out.
const MAX_ARGUMENT = 4096
const MAX_BLOCKS = 8
const MAX_TEXT = 32_768

// Every prompt here is a tool call; Codex's app server cannot fetch an upstream server's own prompts.
function toolPrompt(path, { description, inputSchema }) {
  const required = Array.isArray(inputSchema?.required) ? inputSchema.required : []
  const properties = isRecord(inputSchema?.properties) ? inputSchema.properties : {}
  const fields = Object.entries(properties).filter(([, schema]) => schema?.type === "string")
  // A required field a prompt cannot fill as a string makes the tool unusable as a prompt.
  if (required.some(name => !fields.some(([field]) => field === name))) return
  return { name: path, description, arguments: fields.map(([name, schema]) => ({
    name, ...typeof schema.description === "string" && { description: schema.description }, required: required.includes(name),
  })), _meta: { "everyplace/backing": "tool" } }
}

function promptMessages(target, input, content, structuredContent) {
  const blocks = readResult(target, input, content, structuredContent)?.content
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > MAX_BLOCKS) return
  if (!blocks.every(block => block?.type === "text" && typeof block.text === "string")) return
  if (blocks.reduce((total, block) => total + block.text.length, 0) > MAX_TEXT) return
  if (target.watch) {
    if (watchResult(target.server.httpOrigin, blocks).result.isError) return
  } else {
    const text = blocks.map(block => block.text)
    if (text.some(containsSecret) || containsSecret(text.join("")) || containsSecret(text.join("\n"))) return
  }
  return blocks.map(({ text }) => ({ role: "user", content: { type: "text", text } }))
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

// Netlify groups lists with operations that expose environment variables and forms.
// A scoped gateway accepts exactly these two inputs, including the selected team slug.
function netlifyLists(scope) {
  const match = /^(netlify-[a-z0-9_-]+):([a-z0-9][a-z0-9-]*)$/.exec(scope)
  if (!match) throw new Error("Provide a distinct netlify-<profile> alias and team slug as --netlify-team <alias>:<slug>.")
  const [, alias, teamSlug] = match
  return new Map([
    [`${alias}.netlify-team-services-reader`, { selectSchema: { operation: "get-teams" } }],
    [`${alias}.netlify-project-services-reader`, { selectSchema: { operation: "get-projects", params: { teamSlug } } }],
  ])
}

// Only resolved catalog entries can supply a name. An unavailable path stays anonymous.
const planned = target => ({ server: target?.server.name ?? "unknown", tool: target?.name ?? "unknown", status: "skipped" })

async function dispatch(invoke, target, input, step) {
  const start = Date.now()
  try {
    const result = await invoke(target.server, target.name, input)
    step.status = result.isError ? "failure" : "success"
    if (result.isError) step.errorClass = "tool"
    return result
  } catch (error) {
    step.status = "failure"
    step.errorClass = "transport"
    throw error
  } finally {
    step.durationMs = Date.now() - start
  }
}

export async function serveGateway({ env, workflows, home, netlifyTeam, allowed = [], promptGrants = [], manifest, skillFiles = false, input, output }) {
  const lists = netlifyTeam === undefined ? null : netlifyLists(netlifyTeam)
  if (lists) {
    if (allowed.length || promptGrants.length || manifest !== undefined) throw new Error("Use --netlify-team without other grants.")
    allowed = [...lists.keys()]
  }
  if (manifest !== undefined && !isAbsolute(manifest)) throw new Error("--skills-from requires an absolute manifest path.")
  if (skillFiles && manifest === undefined) throw new Error("--skill-files requires --skills-from.")
  if (env.EVERYPLACE_GATEWAY || !home || !isAbsolute(home) || (!allowed.length && !promptGrants.length) ||
      [...allowed, ...promptGrants].some(path => !/^[a-z0-9_-]+\.[a-z0-9_-]+$/i.test(path) || /^executor\./i.test(path) || containsSecret(path))) {
    throw new Error("Run gateway --codex-home <absolute profile directory> --allow <server.tool> or --prompt <server.tool> for direct tools only.")
  }
  const profile = { ...env, CODEX_HOME: home, EVERYPLACE_GATEWAY: "1" }
  // Reply while Codex exits, but never start two app servers for one client.
  let closing
  async function connect(waitFor, use) {
    await closing
    return withCodexMcp(profile, home, use, { waitFor, deferClose: done => { closing = done } })
  }
  const unavailable = "Could not complete the read. Check the selected Codex profile and its connections."
  // MCP prompts are served from tool calls: Drop's watch tool under --allow, any other tool only under --prompt.
  const prompted = async (read, path) => {
    try {
      return await connect(path?.split(".")[0], async (servers, invoke) => {
        const available = new Map(Array.from(catalog(servers, allowed)).filter(([, target]) => target.watch))
        for (const [path, target] of catalog(servers, promptGrants)) available.set(path, target)
        const listed = new Map()
        for (const [path, target] of available) {
          const prompt = toolPrompt(path, target)
          if (prompt) listed.set(path, { target, prompt })
        }
        return await read(listed, invoke)
      })
    } catch {
      return promptFailure(unavailable)
    }
  }
  const observe = read => async (...args) => {
    const steps = []
    const at = Date.now()
    const reply = await read(steps, ...args)
    if (steps.length && workflows?.record) {
      for (const step of steps) step.clientStatus = reply.error || reply.result.isError ? "failure" : "success"
      workflows.record(at, steps)
    }
    return reply
  }
  const prompts = promptGrants.length || allowed.some(path => path.endsWith(".get_watch_prompt")) ? {
    list: () => prompted(listed => ({ result: { prompts: Array.from(listed.values(), ({ prompt }) => prompt) } })),
    get: observe((steps, name, args) => prompted(async (listed, invoke) => {
      const entry = listed.get(name)
      if (!entry) return promptError("Prompt unavailable. List this profile's prompts.")
      const { target, prompt: { arguments: fields } } = entry
      if (Object.keys(args).some(key => !fields.some(field => field.name === key))
          || Object.values(args).some(value => value.length > MAX_ARGUMENT)
          || fields.some(field => field.required && !Object.hasOwn(args, field.name))) return promptError("Unknown prompt or invalid arguments")
      steps.push(planned(target))
      const { content, structuredContent, isError } = await dispatch(invoke, target, args, steps[0])
      if (isError) return promptFailure("The prompt read failed.")
      const messages = promptMessages(target, args, content, structuredContent)
      if (!messages) return promptFailure("Stopped before returning potentially sensitive or oversized prompt content.")
      return { result: { description: target.description, messages } }
    }, name)),
  } : undefined
  let searchIndex
  function search(entries, query, steps) {
    const matches = rankEntries(entries, query ?? "")
      .map(({ label, keywords }) => ({ path: label, description: keywords }))
    steps.push({ server: "everyplace", tool: "search", status: matches.length ? "success" : "empty" })
    return json(matches)
  }
  const offered = manifest ? [...tools, skills(skillFiles)] : [...tools]
  if (workflows?.tools) offered.push(...workflows.tools)
  await serveTools(input, output, "everyplace-gateway", offered, observe(async (steps, { name }, args) => {
    if (workflows?.tools?.some(tool => tool.name === name)) return workflows.call(name, args)
    if (name === "skills") return profileSkills(manifest, args, { attachments: skillFiles })
    const batch = name === "execute"
    const calls = batch ? args.calls : [args]
    if (name === "search") {
      if (args.query !== undefined && typeof args.query !== "string") return invalid
      if (!allowed.length) return search([], args.query, steps)
      if (searchIndex?.expires > Date.now()) return search(searchIndex.entries, args.query, steps)
    } else if (!Array.isArray(calls) || !calls.length || calls.length > limit || !calls.every((call, position) => validCall(call, position, batch))) return invalid

    searchIndex = undefined
    const paths = name === "search" ? allowed : calls.map(call => call.path)
    const aliases = new Set(paths.map(path => path.split(".")[0]))
    const waitFor = aliases.size === 1 ? [...aliases][0] : undefined
    try {
      return await connect(waitFor, async (servers, invoke) => {
        const available = catalog(servers, allowed)
        if (lists) {
          for (const [path, target] of available) {
            const { httpOrigin, httpUrl, authStatus, pluginId } = target.server
            if (httpOrigin !== "https://mcp.netlify.com" || (httpUrl != null && httpUrl !== "https://mcp.netlify.com/mcp")
                || authStatus !== "oAuth" || pluginId != null) available.delete(path)
            else target.inputSchema = { type: "object", const: lists.get(path) }
          }
        }
        if (name === "search") {
          const entries = Array.from(available, ([label, { description }]) => ({ label, keywords: description }))
          if (entries.length === allowed.length) searchIndex = { entries, expires: Date.now() + 30_000 }
          return search(entries, args.query, steps)
        }
        if (name === "describe") steps.push({ server: "everyplace", tool: name, status: "skipped" })
        else for (const call of calls) steps.push(planned(available.get(call.path)))
        if (!calls.every(call => available.has(call.path))) return failure("Tool unavailable. Search this profile for allowed reads.")
        if (calls.some(call => call.expectedEndpoint !== undefined && call.expectedEndpoint !== available.get(call.path).server.httpUrl))
          return endpointMismatch
        if (name === "describe") {
          steps[0].status = "success"
          const { description, inputSchema } = available.get(args.path)
          return json({ path: args.path, description, inputSchema })
        }
        if (lists && calls.some(call => call.use !== undefined || !isDeepStrictEqual(call.input, lists.get(call.path))))
          return failure("Only the configured Netlify lists are available. No reads were made.")
        if (batch && calls.some(call => available.get(call.path).watch))
          return failure("Use call for the Drop watch prompt. No reads were made.")
        const results = []
        for (const call of calls) {
          const target = available.get(call.path)
          const input = plannedInput(call, results)
          if (!input) return failure(`Read ${results.length + 1} could not use the selected value. No further calls were made.`)
          const { content, structuredContent, isError } = await dispatch(invoke, target, input, steps[results.length])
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
  }), { prompts, instructions: workflows?.instructions })
  await closing
  return 0
}
