import { readFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { isRecord } from "skillrc/io"
import { createCodexMcpSession, isExecutorUrl, REQUEST_TIMEOUT_MS } from "./connections.mjs"
import { preparedSearch } from "./gateway-search.mjs"
import { MAX_READS, MAX_SOURCE, runScript } from "./gateway-code.mjs"
import { plannedInput, use, validUse } from "./gateway-plan.mjs"
import { serveTools } from "./mcp-stdio.mjs"
import { containsSecret } from "./redaction.mjs"
import { rankEntries, skillsTool } from "./gateway-data.mjs"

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
const script = tool("execute", "Read with a script", "Run a short JavaScript script that reads with `await call(path, input)` and returns one value as JSON. "
  + "Each call resolves to the call tool's result, `{content, structuredContent}`. Use it to page, filter or join reads so only the answer comes back. "
  + `Write every tool path as a quoted string. At most ${MAX_READS} reads, one at a time. A failed read stops the script. No writes, network or files.`, {
  type: "object", properties: {
    code: {
      type: "string", maxLength: MAX_SOURCE,
      description: "The body of an async function, such as: const list = await call(\"docs.list-pages\", { query: \"queue\" }); return list.structuredContent.pages.map(page => page.title)",
    },
    endpoints: {
      type: "object", additionalProperties: expectedEndpoint,
      description: "Optional. Maps a path in the script to the full HTTP(S) endpoint its live connection must match.",
    },
  }, required: ["code"], additionalProperties: false,
})
// Without --code, execute also takes the batch of calls in place of code until the batch is removed.
const scriptOrCalls = {
  ...script, description: script.description + " Or pass calls instead of code: up to ten reads in order, where a read can take a value from an earlier result with `use`.",
  inputSchema: { type: "object", properties: { ...script.inputSchema.properties, calls: {
    type: "array", description: "Between 1 and 10 reads.", items: step, minItems: 1, maxItems: limit,
  } }, additionalProperties: false },
}
const tools = (writable, code) => [
  tool("search", "Find tools", writable
    ? "Find tools by words in the path and description. Use write only for paths marked with method write."
    : "Find available read-only tools by words in the path and description. Omit query to list all.", {
    type: "object", properties: { query: { type: "string" } }, additionalProperties: false,
  }),
  tool("describe", "Tool details", "Get a tool's input schema before calling it.", {
    type: "object", properties: selection, required: ["path"], additionalProperties: false,
  }),
  tool("call", "Read from one tool", "Call a single selected tool. Use its input schema.", operation),
  code ? script : scriptOrCalls,
]

const invalid = { error: { code: -32602, message: "Invalid gateway arguments." } }
const failure = message => ({ result: { isError: true, content: [{ type: "text", text: message }] } })
const endpointMismatch = failure("Could not verify the expected endpoint for the selected tool. No calls were made.")
const unconfirmed = failure("Could not confirm the change. Verify the result before retrying.")
const sensitive = failure("Stopped before returning potentially sensitive data.")
const watchAlone = failure("Read the Drop watch prompt in a script of its own. No reads were made.")
const netlifyOnly = "Only the configured Netlify lists are available."
const json = value => ({ result: { content: [{ type: "text", text: JSON.stringify(value) }] } })
const skills = attachments => {
  const { description, inputSchema } = skillsTool(attachments)
  return tool("skills", "Gateway skills", description, inputSchema)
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

const D1_SECRET_COLUMN = /\b(?:api[_-]?key|secret|token|password|passwd|account[_-]?id)\b/i

function d1OutcomeContainsSecret(outcome) {
  if (!Array.isArray(outcome?.columns) || !Array.isArray(outcome.rows)) return false
  const indices = []
  for (let index = 0; index < outcome.columns.length; index++) {
    const column = outcome.columns[index]
    if (typeof column === "string" && D1_SECRET_COLUMN.test(column)) indices.push(index)
  }
  if (!indices.length) return false
  return outcome.rows.some(row => Array.isArray(row) && indices.some(index => {
    const value = row[index]
    return value != null && value !== "" && containsSecret(JSON.stringify({ [outcome.columns[index]]: value }))
  }))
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
    const text = JSON.stringify(preview)
    if (containsSecret(text)) return null
    return { result: { content: [{ type: "text", text }], structuredContent: d1 }, screened: true }
  }
  if (target.name === "read_drop" && isRecord(structuredContent) && Object.hasOwn(structuredContent, "watch")) {
    // Drop duplicates watch credentials in the text representation. Rebuild it from the document.
    const document = { ...structuredContent }
    delete document.watch
    const text = JSON.stringify(document)
    if (containsSecret(text)) return null
    return { result: { content: [{ type: "text", text }], structuredContent: document }, screened: true }
  }
  return { result: { content, structuredContent }, screened: false }
}

function isPlainTextBlock(block) {
  return isRecord(block) && block.type === "text" && typeof block.text === "string" && Object.keys(block).length === 2
}

// JSON escapes quotes and line breaks, which can hide a secret inside a string, so each string is screened as written too.
function valueContainsSecret(text) {
  if (containsSecret(text)) return true
  const pending = [JSON.parse(text)]
  while (pending.length) {
    const value = pending.pop()
    if (typeof value === "string" && containsSecret(value)) return true
    if (isRecord(value)) pending.push(...Object.keys(value), ...Object.values(value))
    else if (Array.isArray(value)) pending.push(...value)
  }
  return false
}

function resultContainsSecret({ content, structuredContent }) {
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isPlainTextBlock(block)) {
        if (containsSecret(block.text)) return true
      } else if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        if (containsSecret(block.text) || containsSecret(JSON.stringify({ ...block, text: "" }))) return true
      } else if (containsSecret(JSON.stringify(block))) {
        return true
      }
    }
  } else if (content !== undefined && containsSecret(JSON.stringify(content))) {
    return true
  }
  return structuredContent !== undefined && containsSecret(JSON.stringify(structuredContent))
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
  const read = readResult(target, input, content, structuredContent)
  const blocks = read?.result.content
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > MAX_BLOCKS) return
  if (!blocks.every(block => block?.type === "text" && typeof block.text === "string")) return
  if (blocks.reduce((total, block) => total + block.text.length, 0) > MAX_TEXT) return
  if (target.watch) {
    if (watchResult(target.server.httpOrigin, blocks).result.isError) return
  } else if (blocks.length === 1) {
    if (!read.screened && containsSecret(blocks[0].text)) return
  } else {
    const text = blocks.map(block => block.text)
    if (text.some(containsSecret) || containsSecret(text.join("")) || containsSecret(text.join("\n"))) return
  }
  return blocks.map(({ text }) => ({ role: "user", content: { type: "text", text } }))
}

function writeGrants(file) {
  if (file === undefined) return new Map()
  if (!isAbsolute(file)) throw new Error("--writes-from requires an absolute path.")
  let grants
  try {
    grants = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    throw new Error("Cannot read the gateway write grants as JSON.")
  }
  if (!isRecord(grants) || !Object.keys(grants).length || containsSecret(JSON.stringify(grants)))
    throw new Error("Provide a non-empty map of write grants without secrets.")
  for (const grant of Object.values(grants)) {
    const url = typeof grant?.endpoint === "string" && URL.parse(grant.endpoint)
    if (url?.protocol !== "https:" || url.username || url.password || url.hash
        || !isRecord(grant.match) || !Object.keys(grant.match).length || Object.keys(grant).length !== 2)
      throw new Error("Each write grant needs an HTTPS endpoint and a non-empty match object.")
  }
  return new Map(Object.entries(grants))
}

const isExecutor = server => {
  const url = URL.parse(server.httpUrl || server.httpOrigin || "")
  return url !== null && isExecutorUrl(url)
}

// A name used by two servers resolves to neither.
function serversByName(servers) {
  const byName = new Map()
  for (const server of servers) byName.set(server.name, byName.has(server.name) ? null : server)
  return byName
}

// The cause class of a connector the catalog drops, from Codex's own status fields. The server's error text is never read.
function connectorFault(server) {
  if (!server || server.runtimeStatus === "disabled")
    return { why: "is not enabled in the selected Codex home", next: "Enable it there, then retry." }
  if (server.authStatus === "notLoggedIn" || server.runtimeStatus === "authenticationRequired")
    return { why: "is not signed in", next: "Sign in to that server in the selected Codex home, then retry." }
  if (server.runtimeStatus === "starting")
    return { why: "was still starting when the startup wait ended", next: "Retry once." }
  if (server.runtimeStatus !== "connected")
    return { why: "did not start", next: "Check that the server starts in the selected Codex home, then retry." }
  // Codex also fills toolsError when startup fails, so this only means a tools error once connected.
  if (server.toolsError)
    return { why: "answered an error when asked for its tools", next: "Retry once. If it repeats, check that server's connection in the selected Codex home." }
}

// Only a granted alias can be named. A duplicated name or an executor connection stays anonymous.
function connectorFaults(servers, aliases) {
  const byName = serversByName(servers)
  const faults = new Map()
  for (const alias of aliases) {
    const server = byName.get(alias)
    if (server === null || (server && isExecutor(server))) continue
    const fault = connectorFault(server)
    if (fault) faults.set(alias, fault)
  }
  return faults
}

function catalog(servers, paths, writes) {
  const available = new Map()
  if (!paths.length) return available
  const byName = serversByName(servers)
  const checked = new Set()
  for (const path of paths) {
    if (available.has(path)) continue
    const dot = path.indexOf(".")
    const alias = path.slice(0, dot)
    const name = path.slice(dot + 1)
    const server = byName.get(alias)
    if (!server) continue
    if (!checked.has(alias)) {
      checked.add(alias)
      if (connectorFault(server) || isExecutor(server)) {
        byName.set(alias, null)
        continue
      }
    }
    const tool = server.tools?.[name]
    if (tool?.name !== name) continue
    const grant = writes?.get(path)
    if (grant) {
      if (server.httpUrl !== grant.endpoint || server.pluginId != null || !["oAuth", "bearerToken"].includes(server.authStatus)
          || tool.annotations?.readOnlyHint !== false || tool.annotations.destructiveHint !== false) continue
    } else if (tool.annotations?.readOnlyHint !== true || tool.annotations.destructiveHint) continue
    const { description = "", inputSchema, outputSchema } = tool
    if (containsSecret(JSON.stringify({ description, inputSchema }))) continue
    const watch = name === "get_watch_prompt" && server.serverInfo?.name === "drop"
    if (watch && (!server.httpOrigin?.startsWith("https://") || !["oAuth", "bearerToken"].includes(server.authStatus))) continue
    const output = outputSchema !== undefined && !containsSecret(JSON.stringify(outputSchema)) && { outputSchema }
    available.set(path, { server, name, description, inputSchema, ...output, watch, grant })
  }
  return available
}

const searchEntries = available => Array.from(available, ([label, { description, inputSchema, outputSchema }]) =>
  ({ label, keywords: description, inputSchema, ...(outputSchema && { outputSchema }) }))
// Schemas go on the first matches of a query, or on a whole list that is this short.
const SCHEMAS = 8

const counted = (count, word) => count ? [`${count} ${word}${count === 1 ? "" : "s"}`] : []

// What the gateway holds, said when a search finds nothing, so a tool it does not grant is not taken for one that failed to load.
function emptySearch(entries, writes) {
  if (!entries.length) return "This gateway has no tools to search."
  const servers = new Map()
  for (const { label } of entries) {
    const alias = label.slice(0, label.indexOf("."))
    const tally = servers.get(alias) ?? { reads: 0, writes: 0 }
    tally[writes.has(label) ? "writes" : "reads"]++
    servers.set(alias, tally)
  }
  const held = Array.from(servers, ([alias, tally]) => `${alias} (${[...counted(tally.reads, "read"), ...counted(tally.writes, "write")].join(", ")})`)
  return `No tool here has every word of the query. This gateway offers only: ${held.join(", ")}. Search with fewer words to list them. Any other server or tool, such as a change with no write grant, is not available through this gateway.`
}

const waitTarget = aliases => aliases.size === 1 ? { waitFor: [...aliases][0] } : { waitForSet: aliases }

// Netlify groups lists with operations that expose environment variables and forms.
// A scoped gateway accepts exactly these two inputs, including the selected team slug.
function netlifyLists(scope) {
  const match = /^(netlify-[a-z0-9_-]+):([a-z0-9][a-z0-9-]*)$/.exec(scope)
  if (!match) throw new Error("Provide a distinct netlify-<name> alias and team slug as --netlify-team <alias>:<slug>.")
  const [, alias, teamSlug] = match
  return new Map([
    [`${alias}.netlify-team-services-reader`, { selectSchema: { operation: "get-teams" } }],
    [`${alias}.netlify-project-services-reader`, { selectSchema: { operation: "get-projects", params: { teamSlug } } }],
  ])
}

// Only resolved catalog entries can supply a name. An unavailable path stays anonymous.
const planned = target => ({ server: target?.server.name ?? "unknown", tool: target?.name ?? "unknown", status: "skipped" })

// Name the cause class from Codex's own error codes. Codex and upstream text can hold account details, so it is never echoed.
export function codexFailure(error, subject, stopped = false) {
  const after = stopped ? " Nothing after it ran." : ""
  switch (error?.code) {
    case "CODEX_TIMEOUT":
      return `${subject} timed out after ${REQUEST_TIMEOUT_MS / 1000} s.${after} Retry once. If it repeats, check that server's connection in the selected Codex home.`
    case "CODEX_TRANSPORT":
      return `${subject} lost the Codex app-server.${after} Retry once. If it repeats, check that codex starts in the selected Codex home.`
    case "CODEX_RPC":
      return `${subject} was refused by Codex, for example when the connector is offline or signed out.${after} Check that server's sign-in in the selected Codex home, then retry.`
    case "ENOENT":
      return `${subject} could not start codex: it is not on PATH or the Codex home is missing.${after} Install Codex or fix the gateway's PATH and --codex-home.`
    default:
      return `${subject} failed for a reason the gateway does not report.${after} Retry once, then check the selected Codex home and its connections.`
  }
}

const toolFailure = (subject, stopped) =>
  `${subject} returned an error.${stopped ? " Nothing after it ran." : ""} The tool's own message is withheld. Check its input, then retry. If it repeats, check that server's sign-in in the selected Codex home.`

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

// One read as the client may see it: `{ result }`, or `{ reply }` when the batch or script has to stop.
async function readOne(invoke, target, input, step, subject, stopped) {
  const { content, structuredContent, isError } = await dispatch(invoke, target, input, step)
  if (isError) return { reply: failure(toolFailure(subject, stopped)) }
  if (target.watch) return { reply: watchResult(target.server.httpOrigin, content) }
  const read = readResult(target, input, content, structuredContent)
  if (!read || (!read.screened && resultContainsSecret(read.result))) return { reply: sensitive }
  return { result: read.result }
}

export async function serveGateway({ env, workflows, prepare, data, home, netlifyTeam, code = false, allowed = [], writesFrom, promptGrants = [], manifest, skillFiles = false, input, output }) {
  const writes = writeGrants(writesFrom)
  if (writes.size) {
    if (prepare || [...allowed, ...promptGrants].some(path => writes.has(path)))
      throw new Error("Keep write grants separate from prepared searches, reads and prompts.")
    allowed = [...allowed, ...writes.keys()]
  }
  const lists = netlifyTeam === undefined ? null : netlifyLists(netlifyTeam)
  if (lists) {
    if (allowed.length || promptGrants.length || manifest !== undefined || code) throw new Error("Use --netlify-team without other grants.")
    allowed = [...lists.keys()]
  }
  if (manifest !== undefined && !isAbsolute(manifest)) throw new Error("--skills-from requires an absolute manifest path.")
  if (skillFiles && manifest === undefined) throw new Error("--skill-files requires --skills-from.")
  if (env.EVERYPLACE_GATEWAY || !home || !isAbsolute(home) || (!allowed.length && !promptGrants.length) ||
      [...allowed, ...promptGrants].some(path => !/^[a-z0-9_-]+\.[a-z0-9_-]+$/i.test(path) || /^executor\./i.test(path) || containsSecret(path))) {
    throw new Error("Run gateway --codex-home <absolute Codex home> --allow <server.tool> or --prompt <server.tool> for direct tools only.")
  }
  const profile = { ...env, CODEX_HOME: home, EVERYPLACE_GATEWAY: "1" }
  const allowedSet = new Set(allowed)
  const watchAllowed = allowed.filter(path => !writes.has(path) && path.endsWith(".get_watch_prompt"))
  const watchAllowedSet = new Set(watchAllowed)
  const promptGrantSet = new Set(promptGrants)
  // A script may read only granted tools whose path it spells out, so each is checked before it starts.
  // --code keeps its old rule until it is removed: the Drop watch prompt is never read in a script.
  const readable = allowed.filter(path => !writes.has(path) && !(code && watchAllowedSet.has(path)))
  const scriptCalls = ({ code: source, endpoints = {} }) => {
    if (typeof source !== "string" || !source.trim() || source.length > MAX_SOURCE || !isRecord(endpoints)) return
    // Quoted, so naming my-docs.get-page does not also name docs.get-page.
    const named = [...new Set(readable)].filter(path => [`"`, "'", "`"].some(quote => source.includes(quote + path + quote)))
    if (Object.keys(endpoints).some(path => !named.includes(path))) return
    return named.map(path => ({ path, expectedEndpoint: endpoints[path] }))
  }
  const promptListPaths = [...new Set([...watchAllowed, ...promptGrants])]
  const allowedAliases = new Set(allowed.map(path => path.slice(0, path.indexOf("."))))
  const promptAliases = new Set(promptListPaths.map(path => path.slice(0, path.indexOf("."))))
  const docsAliases = allowed.some(path => /\.(get-page|list-pages)$/.test(path)) ? allowedAliases : undefined
  const session = createCodexMcpSession(profile, home, { docsAliases })
  const openIndex = () => data && docsAliases && !writes.size && !promptListPaths.length
    ? preparedSearch(data, home, [...allowedSet], allowedAliases, prepare) : undefined
  let prepared
  function saveSearch(available, publicSearch, entries) {
    const complete = publicSearch && available.size === allowedSet.size && [...available.values()].every(target =>
      target.server.authStatus === "unsupported" && typeof target.description === "string")
    prepared.save(complete ? entries : undefined)
    return complete
  }
  if (prepare) {
    try {
      prepared = openIndex()
      const saved = prepared && await session.use((servers, _, publicSearch) => {
        const available = catalog(servers, allowed)
        return saveSearch(available, publicSearch, searchEntries(available))
      }, { ...waitTarget(allowedAliases), search: true })
      if (!saved) throw new Error("Cannot prepare search. Check all grants and use public docs with optional local Node servers.")
      return 0
    } finally {
      await session.close()
    }
  }
  // MCP prompts are served from tool calls: Drop's watch tool under --allow, any other tool only under --prompt.
  const prompted = async (read, path) => {
    const paths = path === undefined
      ? promptListPaths
      : watchAllowedSet.has(path) || promptGrantSet.has(path) ? [path] : []
    if (!paths.length) return await read(new Map())
    const wait = path === undefined
      ? waitTarget(promptAliases)
      : { waitFor: path.slice(0, path.indexOf(".")) }
    try {
      return await session.use(async (servers, invoke) => {
        const listed = new Map()
        for (const [entryPath, target] of catalog(servers, paths)) {
          if (!target.watch && !promptGrantSet.has(entryPath)) continue
          const prompt = toolPrompt(entryPath, target)
          if (prompt) listed.set(entryPath, { target, prompt })
        }
        return await read(listed, invoke)
      }, wait)
    } catch (error) {
      return promptFailure(codexFailure(error, "The prompt request"))
    }
  }
  const observe = read => async (...args) => {
    const steps = []
    const at = Date.now()
    const reply = await read(steps, ...args)
    if (steps.length && workflows?.record) {
      for (const step of steps) step.clientStatus = reply.error || reply.result.isError ? "failure" : "success"
      return { ...reply, afterReply: () => workflows.record(at, steps) }
    }
    return reply
  }
  const prompts = promptListPaths.length ? {
    list: () => prompted(listed => ({ result: { prompts: Array.from(listed.values(), ({ prompt }) => prompt) } })),
    get: observe((steps, name, args) => {
      if (!watchAllowedSet.has(name) && !promptGrantSet.has(name))
        return promptError("Prompt unavailable. List this gateway's prompts.")
      if (Object.values(args).some(value => value.length > MAX_ARGUMENT))
        return promptError("Unknown prompt or invalid arguments")
      return prompted(async (listed, invoke) => {
        const entry = listed.get(name)
        if (!entry) return promptError("Prompt unavailable. List this gateway's prompts.")
        const { target, prompt: { arguments: fields } } = entry
        if (Object.keys(args).some(key => !fields.some(field => field.name === key))
            || fields.some(field => field.required && !Object.hasOwn(args, field.name))) return promptError("Unknown prompt or invalid arguments")
        steps.push(planned(target))
        const { content, structuredContent, isError } = await dispatch(invoke, target, args, steps[0])
        if (isError) return promptFailure(toolFailure(`Prompt ${name}`))
        const messages = promptMessages(target, args, content, structuredContent)
        if (!messages) return promptFailure("Stopped before returning potentially sensitive or oversized prompt content.")
        return { result: { description: target.description, messages } }
      }, name)
    }),
  } : undefined
  const index = entries => ({ entries, expires: Date.now() + 30_000 })
  let searchIndex
  let firstRequest = true
  function search(entries, query, steps, faults = new Map()) {
    const ranked = rankEntries(entries, query ?? "")
    const schemas = query?.trim() ? SCHEMAS : ranked.length <= SCHEMAS ? ranked.length : 0
    const matches = ranked.map(({ label, keywords, inputSchema, outputSchema }, position) => ({
      path: label, description: keywords, ...(position < schemas && { inputSchema, ...(outputSchema && { outputSchema }) }),
      ...(writes.has(label) && { method: "write", match: writes.get(label).match }),
    }))
    steps.push({ server: "everyplace", tool: "search", status: matches.length ? "success" : "empty" })
    const reply = json(matches)
    const note = text => reply.result.content.push({ type: "text", text })
    // With nothing loaded, the connector note below is the whole answer.
    if (!matches.length && (entries.length || !faults.size)) note(emptySearch(entries, writes))
    if (!faults.size) return reply
    const names = Array.from(faults, ([alias, { why }]) => `${alias} (${why})`).join(", ")
    note(`Not loaded, so their tools are missing from this list although they may exist: ${names}. Retry once. If it repeats, sign in to or check that server in the selected Codex home.`)
    return reply
  }
  const offered = tools(writes.size, code)
  if (manifest !== undefined) offered.push(skills(skillFiles))
  if (writes.size) {
    offered.push({
      name: "write", description: "Make one explicitly granted change. Use describe first and include the exact match fields. Verify the result before retrying.",
      inputSchema: operation, annotations: { title: "Write through one tool", readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    })
  }
  if (workflows?.tools) offered.push(...workflows.tools)
  const onSignal = signal => {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    session.close({ force: true }).finally(() => process.kill(process.pid, signal))
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)
  try {
    await serveTools(input, output, "everyplace-gateway", offered, observe(async (steps, { name }, args) => {
      if (workflows?.tools?.some(tool => tool.name === name)) return workflows.call(name, args)
      if (name === "skills") {
        const { profileSkills } = await import("./gateway-skills.mjs")
        return profileSkills(manifest, args, { attachments: skillFiles })
      }
      const scripted = name === "execute" && (code || args.calls === undefined)
      const batch = name === "execute" && !scripted
      if (batch && (args.code !== undefined || args.endpoints !== undefined)) return invalid
      const calls = scripted ? scriptCalls(args) : batch ? args.calls : [args]
      if (scripted && calls?.length === 0) return failure("Write at least one allowed read path as a quoted string in the script. No reads were made.")
      if (scripted && calls?.length > 1 && calls.some(call => watchAllowedSet.has(call.path))) return watchAlone
      if (name === "search") {
        if (args.query !== undefined && typeof args.query !== "string") return invalid
        if (!allowed.length) return search([], args.query, steps)
        if (firstRequest) {
          firstRequest = false
          prepared = openIndex()
          if (prepared?.entries) searchIndex = index(prepared.entries)
        }
        if (searchIndex?.expires > Date.now()) return search(searchIndex.entries, args.query, steps)
      } else if (!Array.isArray(calls) || !calls.length || (!scripted && calls.length > limit) || !calls.every((call, position) => validCall(call, position, batch))) return invalid

      firstRequest = false
      searchIndex = undefined
      const writing = name === "write"
      if ((writing || name === "call" || batch) && calls.some(call => writes.has(call.path) !== writing))
        return failure("Use write for a granted change and call or execute for reads.")
      const paths = name === "search" ? allowed : calls.map(call => call.path).filter(callPath => allowedSet.has(callPath))
      if (name !== "search" && paths.length < calls.length && (paths.length === 0 || !workflows?.record)) {
        if (name === "describe") steps.push({ server: "everyplace", tool: name, status: "skipped" })
        else for (const _call of calls) steps.push(planned(undefined))
        return failure("Tool unavailable. Search this gateway for allowed tools.")
      }
      const wait = name === "search"
        ? { ...waitTarget(allowedAliases), search: true, publicOnly: Boolean(prepared) }
        : waitTarget(new Set(paths.map(callPath => callPath.slice(0, callPath.indexOf(".")))))
      let subject = name === "call" || name === "execute" ? "Listing the connections" : `The ${name} request`
      let stopped = false
      try {
        return await session.use(async (servers, invoke, publicSearch) => {
          const available = catalog(servers, paths, writes)
          if (lists) {
            for (const [path, target] of available) {
              const { httpOrigin, httpUrl, authStatus, pluginId } = target.server
              if (httpOrigin !== "https://mcp.netlify.com" || (httpUrl != null && httpUrl !== "https://mcp.netlify.com/mcp")
                  || authStatus !== "oAuth" || pluginId != null) available.delete(path)
              else target.inputSchema = { type: "object", const: lists.get(path) }
            }
          }
          if (name === "search") {
            const entries = searchEntries(available)
            if (entries.length === allowedSet.size) searchIndex = index(entries)
            if (prepared) {
              try {
                if (!saveSearch(available, publicSearch, entries)) prepared = undefined
              } catch {
                process.stderr.write("Could not refresh the local gateway search index. Run gateway prepare again.\n")
              }
            }
            return search(entries, args.query, steps, connectorFaults(servers, allowedAliases))
          }
          if (name === "describe") steps.push({ server: "everyplace", tool: name, status: "skipped" })
          else if (!scripted) for (const call of calls) steps.push(planned(available.get(call.path)))
          if (!calls.every(call => available.has(call.path))) {
            const faults = connectorFaults(servers, new Set(paths.map(callPath => callPath.slice(0, callPath.indexOf(".")))))
            const named = Array.from(faults, ([alias, { why, next }]) => `Connector ${alias} ${why}. ${next}`)
            return failure(named.length ? `${named.join(" ")} No calls were made.` : "Tool unavailable. Search this gateway for allowed tools.")
          }
          if (calls.some(call => call.expectedEndpoint !== undefined && call.expectedEndpoint !== available.get(call.path).server.httpUrl))
            return endpointMismatch
          if (name === "describe") {
            steps[0].status = "success"
            const { description, inputSchema, grant } = available.get(args.path)
            return json({ path: args.path, description, inputSchema, ...(grant && { method: "write", match: grant.match }) })
          }
          if (writing) {
            const target = available.get(args.path)
            const input = args.input ?? {}
            if (!Object.entries(target.grant.match).every(([key, value]) => Object.hasOwn(input, key) && isDeepStrictEqual(input[key], value)))
              return failure("The input does not match the write grant. No change was attempted.")
            if (containsSecret(JSON.stringify(input))) return failure("Stopped before sending potentially sensitive data.")
            const { content, structuredContent, isError } = await dispatch(invoke, target, input, steps[0])
            if (isError || resultContainsSecret({ content, structuredContent })) return unconfirmed
            return { result: { content, structuredContent } }
          }
          if (lists && !scripted && calls.some(call => call.use !== undefined || !isDeepStrictEqual(call.input, lists.get(call.path))))
            return failure(netlifyOnly + " No reads were made.")
          if (batch && calls.some(call => available.get(call.path).watch))
            return failure("Use call for the Drop watch prompt. No reads were made.")
          if (scripted) {
            const run = await runScript(args.code, (path, input, position) => {
              const target = available.get(path)
              if (!target) return { reply: failure(`Read ${position} used a path that is not an allowed read written as a quoted string. No further calls were made.`) }
              if (lists && !isDeepStrictEqual(input, lists.get(path))) return { reply: failure(netlifyOnly) }
              subject = `Read ${position} (${path})`
              stopped = true
              steps.push(planned(target))
              return readOne(invoke, target, input, steps.at(-1), subject, stopped)
            })
            if (run.reply) return run.reply
            // A script can join screened pieces into a secret, so its own words are screened again.
            if (run.stopped ? containsSecret(run.stopped) : valueContainsSecret(run.text)) return sensitive
            if (run.stopped) return failure(run.stopped)
            return { result: { content: [{ type: "text", text: run.text }] } }
          }
          const results = []
          for (const call of calls) {
            const input = plannedInput(call, results)
            if (!input) return failure(`Read ${results.length + 1} could not use the selected value. No further calls were made.`)
            subject = batch ? `Read ${results.length + 1} (${call.path})` : `Read of ${call.path}`
            stopped = batch
            const { reply, result } = await readOne(invoke, available.get(call.path), input, steps[results.length], subject, stopped)
            if (reply) return reply
            results.push(result)
          }
          return name === "call" ? { result: results[0] } : json(results)
        }, wait)
      } catch (error) {
        return writing ? unconfirmed : failure(codexFailure(error, subject, stopped))
      }
    }), { prompts, instructions: workflows?.instructions })
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    await session.close()
  }
  return 0
}
