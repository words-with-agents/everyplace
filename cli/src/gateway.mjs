import { actionsAccess } from "./actions-access.mjs"
import { cloudflareAccess } from "./cloudflare-access.mjs"
import { existsSync, readFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { isRecord } from "./files.mjs"
import { configuredMcpServers, CONNECTION_WAIT_MS, createCodexMcpSession, fileStamp, isExecutorUrl, REQUEST_TIMEOUT_MS, signInStamp } from "./connections.mjs"
import { codexHome, codexServers } from "./connection-commands.mjs"
import { liveFault, missingStep, registrationKeys, setupCommand } from "./connection-state.mjs"
import { recordRequest, requestsFile } from "./access-requests.mjs"
import { checkWriteGrant, declaredKind, gatewayGrants, isToolPath } from "./gateway-grants.mjs"
import { preparedSearch } from "./gateway-search.mjs"
import { MAX_READS, MAX_SOURCE, prewarmWorker, runScript } from "./gateway-code.mjs"
import { serveTools } from "./mcp-stdio.mjs"
import { containsCredential, containsSecret, namesCredential } from "./redaction.mjs"
import { quotaRefusal, rejection, rejectionMessage, safeReason } from "./rejection.mjs"
import { computerUseInstructions } from "./computer-use.mjs"
import { servicesInstructions, serviceTools } from "./online-services.mjs"
import { toolFailure as answerFailure, UnreadableAnswer, unreached } from "./usage/failure.mjs"
import { rankEntries, skillsTool } from "./gateway-data.mjs"

const path = { type: "string", description: "An exact server.tool path returned by search." }
const expectedEndpoint = { type: "string", format: "uri", description: "Require an exact match to the live connection's full HTTP(S) endpoint." }
const operation = {
  type: "object", properties: { path, expectedEndpoint, input: { type: "object" } }, required: ["path"], additionalProperties: false,
}
function tool(name, title, description, inputSchema) {
  return { name, description, inputSchema, annotations: { title, readOnlyHint: true, destructiveHint: false } }
}
const script = tool("execute", "Read with a script", "Run a short JavaScript script that reads with `await call(path, input)` and returns one value as JSON. "
  + "Each call resolves to the tool's result, `{content, structuredContent}`. Use it to page, filter or join reads so only the answer comes back. "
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
const SHORTENED = "Word searches list every match, with complete details for the first few. An exact granted path looks up just that tool and its schemas. Schemas may be cached."
export const gatewayTools = writable => [
  tool("search", "Find tools", writable
    ? `Find tools by words in the path and description. ${SHORTENED} Use write only for paths marked with method write.`
    : `Find available read-only tools by words in the path and description. Omit query to list all. ${SHORTENED}`, {
    type: "object", properties: { query: { type: "string" } }, additionalProperties: false,
  }),
  script,
]

const invalid = { error: { code: -32602, message: "Invalid gateway arguments." } }
const failure = message => ({ result: { isError: true, content: [{ type: "text", text: message }] } })
const endpointMismatch = failure("Could not verify the expected endpoint for the selected tool. No calls were made.")
const unconfirmed = failure("Could not confirm the change. Verify the result before retrying.")
// One request has a single deadline for starting Codex, listing the connections and every call. A call that had less than
// half of it to itself was cut off by the request, not by a slow tool.
const cutShort = ms => ms < REQUEST_TIMEOUT_MS / 2
const unanswered = ms => failure(cutShort(ms)
  ? `Could not confirm the change, because listing the connections used most of the request's ${REQUEST_TIMEOUT_MS / 1000} s and the tool did not answer in what was left. Verify the result before retrying.`
  : `Could not confirm the change, because the tool did not answer within ${REQUEST_TIMEOUT_MS / 1000} s. Verify the result before retrying.`)
const sensitive = failure("Stopped before returning potentially sensitive data.")
const DROP_BODY_WITHHELD = "Withheld: this drop's content looks like it holds a secret. The rest of the read is complete."
const watchAlone = failure("Read the Drop watch prompt in a script of its own. No reads were made.")
// Clients built for the removed tools get this in place of a JSON-RPC error, so the agent learns the new way to read.
const removed = failure("describe, call and execute with calls were removed. search returns each tool's input schema. "
  + "Read with execute and a script, for example: return await call(\"server.tool\", {}). No calls were made.")
const wrongTool = failure("Use write for a granted change and execute for reads.")
const netlifyOnly = "Only the configured Netlify lists are available."
const json = value => ({ result: { content: [{ type: "text", text: JSON.stringify(value) }] } })
const skills = attachments => {
  const { description, inputSchema } = skillsTool(attachments)
  return tool("skills", "Gateway skills", description, inputSchema)
}

function validCall(call) {
  return isRecord(call) && typeof call.path === "string" && (call.input === undefined || isRecord(call.input))
    && validEndpoint(call.expectedEndpoint)
}

function validEndpoint(endpoint) {
  if (endpoint === undefined) return true
  if (typeof endpoint !== "string") return false
  const url = URL.parse(endpoint)
  return url?.protocol === "https:" || url?.protocol === "http:"
}

const isD1 = target => target.name === "d1_studio" && target.server.httpOrigin === "https://mcp.cloudflare.com"
const uncheckedD1ContainsSecret = (name, result) => name === "d1_studio" && containsSecret(JSON.stringify(result))

function d1Document(target, input, document) {
  if (!isD1(target) || typeof input.account_id !== "string" || !/^[a-f0-9]{32}$/i.test(input.account_id)
    || !isRecord(document) || !isRecord(document.database)
    || document.database.accountId !== input.account_id) return null
  const database = { ...document.database }
  delete database.accountId
  return { ...document, database }
}

const D1_SECRET_COLUMN = /\b(?:api[_-]?key|secret|token|password|passwd)\b|cookie$/i

function d1OutcomeContainsSecret(outcome) {
  if (!Array.isArray(outcome?.columns) || !Array.isArray(outcome.rows)) return false
  const indices = []
  for (let index = 0; index < outcome.columns.length; index++) {
    const column = outcome.columns[index]
    if (typeof column === "string" && (D1_SECRET_COLUMN.test(column) || namesCredential(column))) indices.push(index)
  }
  if (!indices.length) return false
  return outcome.rows.some(row => Array.isArray(row) && indices.some(index => {
    const value = row[index]
    return value != null && value !== "" && containsCredential(JSON.stringify({ [outcome.columns[index]]: value }))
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

function toolResult(target, input, content, structuredContent) {
  const d1 = d1Document(target, input, structuredContent)
  if (d1) {
    const d1Json = JSON.stringify(d1)
    if (containsCredential(d1Json) || d1StepContainsSecret(d1) || d1StepContainsSecret(d1.answer)) return null
    const preview = d1PreviewStep(d1)
    if (isRecord(d1.answer)) preview.answer = d1PreviewStep(d1.answer)
    if (Array.isArray(d1.tables)) preview.tables = d1.tables.slice(0, 20)
    const text = JSON.stringify(preview)
    if (containsCredential(text)) return null
    return { result: { content: [{ type: "text", text }], structuredContent: d1 }, screened: true, structuredJson: d1Json }
  }
  // An answer from another origin, for another account or in another shape, misses the column check above, so an account id still stops it.
  if (uncheckedD1ContainsSecret(target.name, { content, structuredContent })) return null
  const dropBody = target.name === "read_drop" && isRecord(structuredContent) && typeof structuredContent.content === "string" && containsCredential(structuredContent.content)
  if (dropBody || (["read_drop", "list_drops", "publish", "reply"].includes(target.name) && isRecord(structuredContent) && Object.hasOwn(structuredContent, "watch"))) {
    // Drop duplicates watch credentials in the text representation. Rebuild it from the document.
    const document = { ...structuredContent }
    delete document.watch
    // A drop's own page can look like a secret, such as a script bundle. Its comments and page errors are still needed.
    if (dropBody) document.content = DROP_BODY_WITHHELD
    const text = JSON.stringify(document)
    if (valueContainsSecret(text, document)) return null
    return { result: { content: [{ type: "text", text }], structuredContent: document }, screened: true, structuredJson: text }
  }
  return { result: { content, structuredContent }, screened: false }
}

function isPlainTextBlock(block) {
  return isRecord(block) && block.type === "text" && typeof block.text === "string" && Object.keys(block).length === 2
}

// Shortest matchable pattern in shared/redaction.ts is `[?&]key=......` (11 chars).
const MIN_SECRET_LENGTH = 11

// JSON escapes quotes and line breaks, which can hide a secret inside a string, so each string is screened as written too.
export function valueContainsSecret(text, parsed, holds = containsCredential) {
  if (holds(text)) return true
  if (!text.includes("\\")) return false
  const pending = [parsed !== undefined ? parsed : JSON.parse(text)]
  while (pending.length) {
    const value = pending.pop()
    if (typeof value === "string") {
      if (value.length >= MIN_SECRET_LENGTH && holds(value)) return true
    } else if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i]
        if (typeof item === "string") {
          if (item.length >= MIN_SECRET_LENGTH && holds(item)) return true
        } else if (item !== null && typeof item === "object") {
          pending.push(item)
        }
      }
    } else if (isRecord(value)) {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue
        if (key.length >= MIN_SECRET_LENGTH && holds(key)) return true
        const item = value[key]
        if (typeof item === "string") {
          if (item.length >= MIN_SECRET_LENGTH && holds(item)) return true
        } else if (item !== null && typeof item === "object") {
          pending.push(item)
        }
      }
    }
  }
  return false
}

// Where a write's input looks like a secret: the smallest field that still does and, in a text, its lines.
// The text itself is never repeated, and a field name that could be one is left out.
function secretPlace(input) {
  let value = input
  let place = "input"
  while (typeof value === "object" && value !== null) {
    const fields = Array.isArray(value) ? value.map((item, index) => [`[${index}]`, item, item]) : Object.keys(value).map(key => [`.${key}`, value[key], { [key]: value[key] }])
    const found = fields.find(([, , part]) => containsCredential(JSON.stringify(part)))
    if (!found || !/^(?:\.[\w-]{1,40}|\[\d+\])$/.test(found[0]) || containsCredential(place + found[0])) break
    place += found[0]
    value = found[1]
  }
  if (typeof value !== "string" || !value.includes("\n")) return place
  // Each line is screened as it is sent, with its quotes escaped.
  const lines = value.split("\n").flatMap((line, index) => containsCredential(JSON.stringify(line)) ? [index + 1] : [])
  if (!lines.length) return place
  const shown = lines.slice(0, 5).join(", ")
  return `${place}, line${lines.length === 1 ? "" : "s"} ${shown}${lines.length > 5 ? ` and ${lines.length - 5} more` : ""}`
}

function resultContainsSecret({ content, structuredContent }, structuredJson = structuredContent !== undefined ? JSON.stringify(structuredContent) : undefined) {
  if (structuredJson !== undefined && containsCredential(structuredJson)) return true
  if (structuredJson !== undefined && Array.isArray(content) && content.length === 1
      && isPlainTextBlock(content[0]) && content[0].text === structuredJson) {
    return false
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isPlainTextBlock(block)) {
        if (containsCredential(block.text)) return true
      } else if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        if (containsCredential(block.text) || containsCredential(JSON.stringify({ ...block, text: "" }))) return true
      } else if (containsCredential(JSON.stringify(block))) {
        return true
      }
    }
  } else if (content !== undefined && containsCredential(JSON.stringify(content))) {
    return true
  }
  return false
}

function watchResult(origin, content) {
  const [block] = content
  if (content.length !== 1 || block.type !== "text" || typeof block.text !== "string") return sensitive
  const { text } = block
  // Only the first line can carry one subscription from this connection's origin.
  const checked = text.replace(/^(Watch URL for [^\n]+: )(https:\/\/[^/\s]+)\/api\/watch\?key=([\w-]+)\n/,
    (line, label, host, key) => host === origin ? label + key + "\n" : line)
  if (containsCredential(checked)) return sensitive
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
  const read = toolResult(target, input, content, structuredContent)
  const blocks = read?.result.content
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > MAX_BLOCKS) return
  if (!blocks.every(block => block?.type === "text" && typeof block.text === "string")) return
  if (blocks.reduce((total, block) => total + block.text.length, 0) > MAX_TEXT) return
  if (target.watch) {
    if (watchResult(target.server.httpOrigin, blocks).result.isError) return
  } else if (blocks.length === 1) {
    if (!read.screened && containsCredential(blocks[0].text)) return
  } else {
    const text = blocks.map(block => block.text)
    const check = target.name === "d1_studio" && !read.screened ? containsSecret : containsCredential
    if (text.some(check) || check(text.join("")) || check(text.join("\n"))) return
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
  Object.values(grants).forEach(checkWriteGrant)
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
const FAULTS = {
  disabled: { why: "is not enabled in the selected Codex home", next: "Enable it there, then retry." },
  "sign-in": { why: "is not signed in", next: "Sign in to that server in the selected Codex home, then retry." },
  loading: { why: "is still loading its tools", next: "Retry once." },
  starting: { why: "was still starting when the startup wait ended", next: "Retry once." },
  slow: { why: `did not answer within ${CONNECTION_WAIT_MS / 1000} s`, next: "Retry once. If it repeats, check that server's connection in the selected Codex home." },
  failed: { why: "did not start", next: "Check that the server starts in the selected Codex home, then retry." },
  tools: { why: "answered an error when asked for its tools", next: "Retry once. If it repeats, check that server's connection in the selected Codex home." },
}
const connectorFault = server => FAULTS[liveFault(server)]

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

const screenedTools = new WeakMap()

// Why a granted write on a loaded server is not served, in words its owner can act on. Undefined when it is served.
function writeRefusal(server, name, tool, grant) {
  if (server.httpUrl !== grant.endpoint) return "the server's address is not the one the grant names"
  if (server.pluginId != null) return "the server comes from a plugin"
  if (!["oAuth", "bearerToken"].includes(server.authStatus)) return "Codex cannot confirm the server's sign-in, which must be OAuth or a fixed Authorization header"
  if (tool?.name !== name) return "the server does not list this tool"
  if (tool.annotations?.readOnlyHint !== false) return "the tool does not declare readOnlyHint: false"
  if (tool.annotations.destructiveHint !== false && !grant.destructive) return 'the tool may be destructive and the grant lacks "destructive": true'
}

const aliasOf = path => path.slice(0, path.indexOf("."))

// `refused` collects the granted tools that are not served and why, by path. `undeclared` holds the reads the owner
// granted by name although their server declares nothing, and without it only declared reads are served.
// A `<server>.*` path stands for every tool the server lists now.
function catalog(servers, paths, writes, refused, undeclared) {
  const available = new Map()
  if (!paths.length) return available
  const byName = serversByName(servers)
  const checked = new Set()
  const named = paths.flatMap(path => path.endsWith(".*")
    ? Object.keys(byName.get(aliasOf(path))?.tools ?? {}).map(name => `${aliasOf(path)}.${name}`).filter(isToolPath) : [path])
  for (const path of named) {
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
    const grant = writes?.get(path)
    if (grant) {
      const why = writeRefusal(server, name, tool, grant)
      if (why) {
        refused?.set(path, why)
        continue
      }
    } else if (tool?.name !== name || declaredKind(tool) === "write") continue
    else if (!declaredKind(tool) && !undeclared?.has(path)) {
      refused?.set(path, "the server does not say whether the tool only reads, so it needs its own grant by name")
      continue
    }
    let serverCache = screenedTools.get(server)
    if (!serverCache) {
      serverCache = new Map()
      screenedTools.set(server, serverCache)
    }
    let screened = serverCache.get(name)
    if (screened === undefined) {
      const { inputSchema, outputSchema } = tool
      const description = typeof tool.description === "string" ? tool.description : ""
      const watch = name === "get_watch_prompt" && server.serverInfo?.name === "drop"
      if (containsSecret(JSON.stringify({ description, inputSchema }))
          || (watch && (!server.httpOrigin?.startsWith("https://") || !["oAuth", "bearerToken"].includes(server.authStatus)))) {
        screened = null
      } else {
        const output = outputSchema !== undefined && !containsSecret(JSON.stringify(outputSchema)) && { outputSchema }
        screened = { description, inputSchema, ...output, watch }
      }
      serverCache.set(name, screened)
    }
    if (!screened) {
      if (grant) refused?.set(path, "the tool metadata failed the gateway's safety checks")
      continue
    }
    available.set(path, { server, name, ...screened, grant })
  }
  return available
}

const searchEntries = available => Array.from(available, ([label, { description, inputSchema, outputSchema }]) =>
  ({ label, keywords: description, inputSchema, ...(outputSchema && { outputSchema }) }))
// Schemas go on the first matches of a query, or on a whole list that is this short.
const SCHEMAS = 8
// Characters of JSON those complete entries may take together, and how many entries get a description at all.
const COMPLETE_SIZE = 24_000
const DESCRIBED = 50

// Keeps a reply small without dropping a match: complete entries, then one line of description, then the path alone.
// The first match is complete at any size, so searching for an exact path always returns the whole entry.
function shorten(ranked, schemas) {
  let room = COMPLETE_SIZE
  return ranked.map(({ label: path, keywords: description, inputSchema, outputSchema }, position) => {
    if (position < schemas) {
      const entry = { path, description, inputSchema, ...(outputSchema && { outputSchema }) }
      const size = JSON.stringify(entry).length
      if (!position || size <= room) {
        room -= size
        return entry
      }
    }
    return position < DESCRIBED ? { path, description: oneLine(description) } : { path }
  })
}

function oneLine(description) {
  const text = description.trim()
  const [line] = /^.{0,160}/u.exec(text)
  return line === text ? line : `${line}…`
}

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

// One entry per server and cause, so a server with many refused tools stays one phrase.
function refusedTools(refused) {
  const groups = new Map()
  for (const [path, why] of refused) {
    const key = `${path.slice(0, path.indexOf("."))}\n${why}`
    groups.set(key, [...groups.get(key) ?? [], path])
  }
  return Array.from(groups, ([key, paths]) => {
    const [alias, why] = key.split("\n")
    return `${paths.length === 1 ? paths[0] : `${paths.length} tools of ${alias}`} (${why})`
  }).join(", ")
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
// `read` is how long the failed read of a script ran and how many reads finished before it.
export function codexFailure(error, subject, stopped = false, read) {
  const after = stopped ? " Nothing after it ran." : ""
  switch (error?.code) {
    case "CODEX_TIMEOUT":
    case "LOCAL_TIMEOUT":
      // A long script is not a slow server, so the advice is fewer reads and not a connection check.
      if (read && cutShort(read.ms)) {
        const done = read.before ? ` The ${read.before} read${read.before === 1 ? "" : "s"} before it finished.` : ""
        return `${subject} ran out of time, because one request has ${REQUEST_TIMEOUT_MS / 1000} s for listing the connections and all of its reads, and most of it was used before this read.${done} `
          + `Nothing after it ran. ${read.before ? "Retry with fewer reads in one script." : "Retry once."}`
      }
      return `${subject} timed out after ${REQUEST_TIMEOUT_MS / 1000} s.${after} Retry once. If it repeats, check that server's connection in the selected Codex home.`
    case "CODEX_TRANSPORT":
      return `${subject} lost the Codex app-server.${after} Retry once. If it repeats, check that codex starts in the selected Codex home.`
    case "CODEX_SCOPE":
      return `${subject} was refused because the connection's sign-in lacks a scope the tool needs.${after} Sign in again listing every scope the connection needs, since it replaces the old list: everyplace connections login <key> --scopes <a,b>.`
    case "CODEX_INVALID": {
      const reason = typeof error.said === "string" ? safeReason(error.said).replace(/[.\s]+$/, "") : ""
      return `${subject} was refused because its input is invalid${reason ? `: ${reason}` : ""}. A server answers this before it runs the tool.${after} Fix the input with the tool's schema from search, then retry.`
    }
    case "CODEX_RPC":
      // Codex gives the same error for a connector that failed once and for one that needs attention, and a write never
      // gets this text after it was sent, so one retry comes first.
      return `${subject} was refused by Codex.${after} Retry once. If it repeats, check that server's connection and sign-in in the selected Codex home.`
    case "ENOENT":
      return `${subject} could not start codex: it is not on PATH or the Codex home is missing.${after} Install Codex or fix the gateway's PATH and --codex-home.`
    default:
      return `${subject} failed for a reason the gateway does not report.${after} Retry once, then check the selected Codex home and its connections.`
  }
}

// A 4xx the tool answers is about the input, so its reason is shown once it is screened. Any other error text stays withheld.
function toolFailure(subject, stopped, refused, limited) {
  const after = stopped ? " Nothing after it ran." : ""
  if (limited) {
    const said = limited.reason.replace(/[.\s]+$/, "")
    return `${subject} was refused because the tool's quota is used up (429)${said ? `: ${said}` : ""}.${after} Wait before retrying. Signing in again does not help.`
  }
  const reason = refused?.reason.replace(/[.\s]+$/, "")
  if (reason && refused.code) return `${subject} was refused by the tool (${refused.code}): ${reason}.${after} Follow what the tool says before retrying.`
  if (reason) return `${subject} was rejected by the tool (${refused.status}): ${reason}.${after} Fix the input with the tool's schema from search, then retry.`
  return `${subject} returned an error.${after} The tool's own message is withheld. Check its input, then retry. If it repeats, check that server's sign-in in the selected Codex home.`
}

// Drop shows its OAuth client, Codex, as the route an agent came through. It names Everyplace instead once its
// tool schema lists agent.through; an older Drop gets the input unchanged.
export function throughEveryplace({ server, inputSchema }, input) {
  const agent = inputSchema?.properties?.agent
  if (server.serverInfo?.name !== "drop" || ![agent, ...(agent?.anyOf ?? [])].some(shape => shape?.properties?.through)) return input
  const declared = input.agent
  if (declared !== undefined && typeof declared !== "string" && !isRecord(declared)) return input
  const fields = typeof declared === "string" ? { model: declared } : declared
  return { ...input, agent: { ...fields, through: "Everyplace" } }
}

async function dispatch(invoke, target, input, step) {
  const start = Date.now()
  try {
    const result = await invoke(target.server, target.name, throughEveryplace(target, input))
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

// One read as the script may see it: `{ result }`, or `{ reply }` when the script has to stop.
async function readOne(invoke, target, input, step, subject) {
  const { content, structuredContent, isError } = await dispatch(invoke, target, input, step)
  if (isError) {
    const error = { content, structuredContent, isError }
    return { reply: failure(toolFailure(subject, true, rejection(error), quotaRefusal(error))) }
  }
  if (target.watch) return { reply: watchResult(target.server.httpOrigin, content) }
  const read = toolResult(target, input, content, structuredContent)
  if (!read) return { reply: sensitive }
  const structuredJson = read.structuredJson
    ?? (read.result.structuredContent !== undefined ? JSON.stringify(read.result.structuredContent) : undefined)
  if (!read.screened && resultContainsSecret(read.result, structuredJson)) return { reply: sensitive }
  return structuredJson !== undefined ? { result: read.result, structuredJson } : { result: read.result }
}

function serviceContentBlock(block) {
  if (!isRecord(block)) return false
  switch (block.type) {
    case "text": return typeof block.text === "string"
    case "audio":
    case "image": return typeof block.data === "string" && typeof block.mimeType === "string"
    case "resource_link": return typeof block.uri === "string" && typeof block.name === "string"
    case "resource": {
      const { resource } = block
      return isRecord(resource) && typeof resource.uri === "string"
        && (typeof resource.text === "string" || typeof resource.blob === "string")
    }
    default: return false
  }
}

function serviceIdentifier(value) {
  return typeof value === "string" && value.trim().length > 0
}

function serviceReviewLink(value, origin, { service, tool, input = {} }) {
  const url = typeof value === "string" && URL.parse(value)
  if (!url || url.origin !== origin || !/^https?:$/.test(url.protocol) || url.pathname !== "/services") return false
  const query = url.searchParams
  if (!serviceIdentifier(service) || !serviceIdentifier(tool) || query.get("service") !== service || query.get("approval")) return false
  const draft = query.get("draft")
  if (!draft) return query.get("tool") === tool
  if (draft !== tool) return false
  // Match takeDraft in the web app. Only the fragment carries the input.
  try {
    return isRecord(input) && isDeepStrictEqual(JSON.parse(decodeURIComponent(url.hash.slice(1))), input)
  } catch {
    return false
  }
}

// What an online service answered goes through the same checks as what a local connection answers.
function serviceReply(name, args, answer, origin) {
  if (!isRecord(answer)) throw new UnreadableAnswer()
  if (name === "read_service" && ["done", "failed"].includes(answer.status)) {
    if (!isRecord(answer.result)) throw new UnreadableAnswer()
    const { content, structuredContent, isError } = answer.result
    if (answer.status === "done" && isError !== undefined && isError !== false) throw new UnreadableAnswer()
    if (!Array.isArray(content) || !content.every(serviceContentBlock)
      || (structuredContent !== undefined && !isRecord(structuredContent))) throw new UnreadableAnswer()
    // Online replies identify no provider. A tool name alone cannot identify Drop.
    const result = { content, structuredContent }
    if (uncheckedD1ContainsSecret(args.tool, result) || resultContainsSecret(result)) return failure("Everyplace withheld a potentially sensitive reply. The outcome is unknown. Check the service before trying again.")
    return { result: { ...result, ...(answer.status === "failed" && { isError: true }) } }
  }
  if (name === "read_service") {
    if (answer.status !== "needs_person" || typeof answer.message !== "string" || !answer.message.trim()
      || !serviceReviewLink(answer.url, origin, args)) throw new UnreadableAnswer()
  }
  else if (!Array.isArray(answer.services) || !answer.services.every(entry =>
    isRecord(entry) && serviceIdentifier(entry.id) && Array.isArray(entry.tools)
    && entry.tools.every(item => isRecord(item) && serviceIdentifier(item.name)))) {
    throw new UnreadableAnswer()
  }
  // The words of one tool or the name of an account can look like a secret. The rest is still of use.
  const safe = value => !valueContainsSecret(JSON.stringify(value ?? ""), value ?? "", containsSecret)
  const shown = name === "search_services"
    ? { ...answer, services: answer.services.map(({ account, tools, ...service }) => ({ ...service, ...(safe(account) && { account }), tools: tools.filter(safe) })) }
    : answer
  return safe(shown) ? json(shown) : sensitive
}

// The server says what to do next, such as which field is missing. It can also repeat the words of a service.
function serviceFailure(name, error) {
  // A server error can mean the service received the call but its reply never reached Everyplace.
  if (unreached(error) || error instanceof UnreadableAnswer || error?.status === 504 || (name === "read_service" && error?.status >= 500 && error.status < 600)) {
    return failure(name === "read_service"
      ? "Everyplace did not return a complete answer. The outcome is unknown. Check the service before trying again."
      : "Everyplace did not return a complete answer. Nothing was changed. Retry once.")
  }
  if ([400, 403, 404, 409, 413, 429, 502].includes(error?.status) && !containsSecret(error.message)) return failure(error.message)
  return failure(answerFailure(name, error))
}

const SETUP_DESCRIPTIONS = {
  registration: "Saved connection. Not registered on this computer.",
  "sign-in": "Saved connection. Not signed in on this computer.",
  grant: "Saved connection. Not granted to this gateway.",
  connection: "Saved connection. Cannot connect on this computer.",
}

const QUOTED_PATH = /(["'`])([a-z0-9_-]+\.[a-z0-9_-]+)(?=\1)/gi

// Quoted, so naming my-docs.get-page does not also name docs.get-page.
function quoted(source, allows) {
  const found = new Set()
  QUOTED_PATH.lastIndex = 0
  for (let match; (match = QUOTED_PATH.exec(source));) {
    if (allows(match[2])) found.add(match[2])
  }
  return [...found]
}

// The profile's saved connections, or none before the first sync. Executor is never served, so it is left out.
function savedConnections(store) {
  let rows
  try {
    rows = JSON.parse(readFileSync(join(store, "connections.json"), "utf8"))
  } catch {
    return { names: [], rows: [] }
  }
  const usable = Array.isArray(rows) ? rows.filter(row => typeof row?.name === "string" && URL.canParse(row.url)) : []
  // `connections add` matches a name against every saved row, so the names keep Executor's.
  return { names: usable.map(row => row.name), rows: usable.filter(row => !isExecutorUrl(new URL(row.url))) }
}

const usage = "Run gateway --codex-home <absolute Codex home> --allow <server.tool> or --prompt <server.tool> for direct tools only."
const grantsUnusable = failure("The gateway grants file cannot be used, so this gateway serves nothing. Fix it with everyplace connections grants. No calls were made.")

export async function serveGateway({ env, cua, services, workflows, operations, prepare, data, store, home, netlifyTeam, allowed: allowFlags = [], writesFrom, grantsFrom, promptGrants: promptFlags = [], accessRequests = false, manifest, skillFiles = false, connectionWaitMs, runMs, requestMs = REQUEST_TIMEOUT_MS, input, output }) {
  if (grantsFrom !== undefined && !isAbsolute(grantsFrom)) throw new Error("--grants-from requires an absolute path.")
  if (accessRequests && grantsFrom === undefined) throw new Error("--access-requests needs --grants-from <file>, so a grant can reach this gateway.")
  const flagWrites = writeGrants(writesFrom)
  const lists = netlifyTeam === undefined ? null : netlifyLists(netlifyTeam)
  if (lists) {
    if (allowFlags.length || promptFlags.length || manifest !== undefined || writesFrom !== undefined || grantsFrom !== undefined) throw new Error("Use --netlify-team without other grants.")
    allowFlags = [...lists.keys()]
  }
  if (manifest !== undefined && !isAbsolute(manifest)) throw new Error("--skills-from requires an absolute manifest path.")
  if (skillFiles && manifest === undefined) throw new Error("--skill-files requires --skills-from.")
  if (env.EVERYPLACE_GATEWAY || !home || !isAbsolute(home)) throw new Error(usage)
  // The flags and the grants file together. The file is only ever read here.
  const warned = new Set()
  const resolveGrants = () => {
    const file = grantsFrom === undefined ? undefined : gatewayGrants(grantsFrom)
    const writes = new Map([...flagWrites, ...Object.entries(file?.writes ?? {})])
    for (const [path, grant] of Object.entries(file?.writes ?? {})) {
      if (!flagWrites.has(path) || warned.has(path) || isDeepStrictEqual(flagWrites.get(path), grant)) continue
      warned.add(path)
      process.stderr.write(`${path}: --writes-from and the grants file pin different fields. Using the grants file.\n`)
    }
    const reads = [...new Set([...allowFlags, ...file?.reads ?? []])]
    const prompts = [...new Set([...promptFlags, ...file?.prompts ?? []])]
    if (writes.size && (prepare || [...reads, ...prompts].some(path => writes.has(path))))
      throw new Error("Keep write grants separate from prepared searches, reads and prompts.")
    if (![...reads, ...prompts, ...writes.keys()].every(isToolPath)) throw new Error(usage)
    const follow = new Map(Object.entries(file?.follow ?? {}))
    return { writes, follow, undeclared: new Set(file?.undeclared), allowed: [...Array.from(follow.keys(), server => `${server}.*`), ...reads, ...writes.keys()], promptGrants: prompts }
  }
  // A path that cannot be checked, such as a symlink loop, is left for the strict reader to refuse.
  const stampGrants = () => {
    if (grantsFrom === undefined) return
    try {
      return fileStamp(grantsFrom)
    } catch {
      return "unreadable"
    }
  }
  let grantsStamp = stampGrants()
  let grants = resolveGrants()
  if (cua === undefined && services === undefined && !grants.allowed.length && !grants.promptGrants.length && grantsFrom === undefined) throw new Error(usage)
  let grantsBroken = false
  const { EVERYPLACE_CF_ACCESS_TOKEN, EVERYPLACE_CF_ACCOUNT, EVERYPLACE_ACTIONS_HELPER, ...childEnv } = env
  const local = [cloudflareAccess(EVERYPLACE_CF_ACCOUNT, EVERYPLACE_CF_ACCESS_TOKEN, data), actionsAccess(EVERYPLACE_ACTIONS_HELPER)].filter(Boolean)
  const localServers = local.map(item => item.server)
  const localPaths = new Set(localServers.flatMap(server => Object.keys(server.tools).map(name => server.name + "." + name)))
  const remotePaths = paths => paths.filter(path => !localPaths.has(path) || !allowedSet.has(path))
  // Codex opens its databases before it answers, and on a busy disk that alone can outlast a request.
  // The gateway keeps nothing in them, so they go to the user's in-memory folder. Codex starts the gateway without XDG_RUNTIME_DIR.
  const runtime = env.XDG_RUNTIME_DIR || (process.platform === "linux" ? "/run/user/" + process.getuid() : undefined)
  const profile = { ...childEnv, CODEX_HOME: home, EVERYPLACE_GATEWAY: "1" }
  if (runtime && existsSync(runtime)) profile.CODEX_SQLITE_HOME = join(runtime, "everyplace", "codex")
  let writes, follow, undeclared, allowed, promptGrants, allowedSet, watchAllowed, watchAllowedSet, promptGrantSet
  let promptListPaths, allowedAliases, promptAliases, grantedAliases, docsAliases, session
  const retired = []
  function useGrants() {
    ;({ writes, follow, undeclared, allowed, promptGrants } = grants)
    allowedSet = new Set(allowed)
    watchAllowed = allowed.map(path => path.replace(/\.\*$/, ".get_watch_prompt")).filter(path => !writes.has(path) && path.endsWith(".get_watch_prompt"))
    watchAllowedSet = new Set(watchAllowed)
    promptGrantSet = new Set(promptGrants)
    promptListPaths = [...new Set([...watchAllowed, ...promptGrants])]
    allowedAliases = new Set(remotePaths(allowed).map(path => path.slice(0, path.indexOf("."))))
    promptAliases = new Set(promptListPaths.map(path => path.slice(0, path.indexOf("."))))
    grantedAliases = new Set([...allowed, ...promptGrants].map(path => path.slice(0, path.indexOf("."))))
    docsAliases = allowed.some(path => /\.(get-page|list-pages)$/.test(path)) ? allowedAliases : undefined
    if (session) retired.push(session.close())
    session = createCodexMcpSession(profile, home, { docsAliases, connectionWaitMs })
  }
  useGrants()
  const isGranted = path => isToolPath(path) && (allowedSet.has(path) || allowedSet.has(`${aliasOf(path)}.*`))
  // A followed name grants only the server at the address it had then. Tools granted by name stay.
  function dropMoved(available, isNamed) {
    for (const [path, { server }] of available) {
      const alias = aliasOf(path)
      if (isNamed(path) || server.httpUrl === follow.get(alias)) continue
      available.delete(path)
    }
    return available
  }
  // `connections grant` and `revoke` replace the file, so a changed stamp applies them before the next request.
  function reloadGrants() {
    const stamp = stampGrants()
    if (stamp === grantsStamp) return
    grantsStamp = stamp
    try {
      grants = resolveGrants()
    } catch {
      grantsBroken = true
      return
    }
    grantsBroken = false
    useGrants()
    searchIndex = undefined
    prepared = undefined
    firstRequest = true
  }
  const scriptCalls = ({ code: source, endpoints = {} }) => {
    if (typeof source !== "string" || !source.trim() || source.length > MAX_SOURCE || !isRecord(endpoints)) return
    // A script may read only granted tools whose path it spells out, so each is checked before it starts.
    const named = quoted(source, path => isGranted(path) && !writes.has(path))
    const namedSet = new Set(named)
    if (Object.entries(endpoints).some(([path, endpoint]) => !namedSet.has(path) || !validEndpoint(endpoint))) return
    return named.map(path => ({ path, expectedEndpoint: endpoints[path] }))
  }
  const openIndex = () => data && docsAliases && !writes.size && !promptListPaths.length
    ? preparedSearch(data, home, [...allowedSet], allowedAliases, prepare, undeclared) : undefined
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
        const available = catalog(servers, allowed, writes, undefined, undeclared)
        return saveSearch(available, publicSearch, searchEntries(available))
      }, { ...waitTarget(allowedAliases), search: true, publicOnly: true })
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
      ? { ...waitTarget(promptAliases), fresh: true }
      : { waitFor: path.slice(0, path.indexOf(".")) }
    try {
      return await session.use(async (servers, invoke) => {
        const listed = new Map()
        for (const [entryPath, target] of dropMoved(catalog(servers, paths), path => allowedSet.has(path) || promptGrantSet.has(path))) {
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
  const brokenPrompts = promptFailure("The gateway grants file cannot be used, so this gateway serves nothing.")
  const listPrompts = () => prompted(listed => ({ result: { prompts: Array.from(listed.values(), ({ prompt }) => prompt) } }))
  let promptsAsked = false
  const prompts = promptListPaths.length || grantsFrom !== undefined ? {
    list: changed => {
      reloadGrants()
      if (grantsBroken) return brokenPrompts
      if (promptsAsked || !promptListPaths.length) return listPrompts()
      // Claude Code offers no tool until the first prompt list arrives, and Codex can take seconds to start.
      // So the first list is empty, and the client is told to ask again once there are prompts to show.
      promptsAsked = true
      listPrompts().then(reply => reply.result?.prompts.length ? changed() : undefined).catch(() => {})
      return { result: { prompts: [] } }
    },
    get: observe((steps, name, args) => {
      reloadGrants()
      if (grantsBroken) return brokenPrompts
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
  const index = (entries, stamp, { live = [], faults = new Map(), refused, exact, publicSearch } = {}) => {
    const liveByName = new Map()
    for (const row of live) {
      const bucket = liveByName.get(row.name)
      if (bucket) bucket.push(row)
      else liveByName.set(row.name, [row])
    }
    return {
      entries, stamp, live, liveByName, faults, refused, publicSearch, setup: undefined,
      // Exact lookups and transient failures can supply an exact hit, never a word search.
      partial: Boolean(exact || [...faults.values()].some(fault => fault !== FAULTS.disabled && fault !== FAULTS["sign-in"])),
      // A keyring sign-in has no file stamp.
      expires: Date.now() + (faults.size ? 5_000 : 30_000),
    }
  }
  let searchIndex
  let firstRequest = true
  let listing
  let savedCache
  let codexConfigCache
  // The store's saved connections belong to the Codex home this data folder syncs, not to other profiles' homes.
  const ownHome = store !== undefined && resolve(codexHome(env)) === resolve(home)
  const connectionsFile = ownHome ? join(store, "connections.json") : ""
  const configFile = join(home, "config.toml")
  function cachedSavedConnections() {
    if (!ownHome) return { stamp: "", names: [], rows: [] }
    const stamp = fileStamp(connectionsFile)
    if (savedCache && savedCache.stamp === stamp) return savedCache
    const { names, rows } = savedConnections(store)
    savedCache = { stamp, names, rows: rows.map(row => ({ ...row, address: URL.parse(row.url)?.href })) }
    return savedCache
  }
  function cachedCodexServers() {
    const stamp = fileStamp(configFile)
    if (codexConfigCache && codexConfigCache.stamp === stamp) return codexConfigCache
    try {
      const servers = codexServers(home)
      const byUrl = new Map()
      const enabledKeys = []
      for (const [key, server] of Object.entries(servers)) {
        const enabled = server?.enabled !== false
        if (enabled) enabledKeys.push(key)
        const address = URL.parse(server?.url)?.href
        if (address === undefined) continue
        let bucket = byUrl.get(address)
        if (!bucket) {
          bucket = { keys: [], enabled: [] }
          byUrl.set(address, bucket)
        }
        bucket.keys.push(key)
        if (enabled) bucket.enabled.push(key)
      }
      codexConfigCache = { stamp, ok: true, servers, byUrl, enabledKeys }
    } catch {
      codexConfigCache = { stamp, ok: false, servers: null, byUrl: null, enabledKeys: [] }
    }
    return codexConfigCache
  }
  // Codex cannot start from a config.toml it cannot parse, so the known list stays until the file reads again.
  function readableConfig() {
    return cachedCodexServers().ok
  }
  function ensureListing(stamp) {
    if (!(listing?.expires > Date.now()) || listing.stamp !== stamp)
      listing = { rows: configuredMcpServers(profile, home).catch(() => []), stamp, expires: Date.now() + 30_000 }
    return listing
  }
  // Saved connections that still need a step on this computer. `codex mcp list` covers keys with no live status.
  async function setupEntries(live, stamp, targetIndex) {
    if (!ownHome) return []
    const saved = cachedSavedConnections()
    if (targetIndex?.setup && targetIndex.setup.savedStamp === saved.stamp && targetIndex.setup.configStamp === stamp
        && (!targetIndex.setup.listingRef || targetIndex.setup.listingRef.expires > Date.now())) {
      return targetIndex.setup.entries
    }
    if (!saved.rows.length) {
      if (targetIndex) targetIndex.setup = { savedStamp: saved.stamp, configStamp: stamp, listingRef: null, entries: [] }
      return []
    }
    const cfg = cachedCodexServers()
    if (!cfg.ok) {
      // Codex reports a broken config.toml itself. Setup hints must not end the gateway.
      return []
    }
    const liveByName = new Map()
    for (const row of live) if (!liveByName.has(row.name)) liveByName.set(row.name, row)
    let listed = []
    let listingRef = null
    if (cfg.enabledKeys.some(key => !liveByName.has(key))) {
      listingRef = ensureListing(stamp)
      listed = await listingRef.rows
    }
    const listedByName = new Map()
    for (const row of listed) if (!listedByName.has(row.name)) listedByName.set(row.name, row)
    const steps = new Map()
    let liveAddresses
    const addKey = registrationKeys(saved.names, new Set(Object.keys(cfg.servers)))
    for (const row of saved.rows) {
      const bucket = cfg.byUrl.get(row.address)
      const keys = bucket?.keys ?? []
      const enabled = bucket?.enabled.filter(key => !lists || grantedAliases.has(key)) ?? []
      if (keys.length && !enabled.length) continue
      let missing
      if (keys.length) {
        let firstStep
        let allMissing = true
        for (let i = 0; i < enabled.length; i++) {
          const key = enabled[i]
          const step = missingStep({
            key,
            live: liveByName.get(key),
            authStatus: listedByName.get(key)?.auth_status === "not_logged_in" ? "notLoggedIn" : undefined,
            granted: grantedAliases.has(key),
          })
          if (!step) {
            allMissing = false
            break
          }
          if (i === 0) firstStep = step
        }
        missing = allMissing && firstStep
      } else {
        // Codex can also load a server that config.toml doesn't name, and a gateway limited to one team's
        // Netlify lists serves no other connection.
        if (lists) continue
        liveAddresses ??= new Set(live.map(server => URL.parse(server.httpUrl)?.href))
        if (liveAddresses.has(row.address)) continue
        missing = "registration"
      }
      const path = enabled[0] ?? addKey(row.name)
      const command = missing && setupCommand(missing, path)
      if (command) steps.set(path, { path, description: SETUP_DESCRIPTIONS[missing], setup: { missing, command } })
    }
    const entries = [...steps.values()]
    if (targetIndex) targetIndex.setup = { savedStamp: saved.stamp, configStamp: stamp, listingRef, entries }
    return entries
  }
  function search(entries, query, steps, faults = new Map(), setup = [], cached = false, refused) {
    const ranked = rankEntries(entries, query ?? "")
    const schemas = query?.trim() ? SCHEMAS : ranked.length <= SCHEMAS ? ranked.length : 0
    const matches = shorten(ranked, schemas).map(({ path: label, ...entry }) => ({
      path: label, ...entry,
      ...(writes.has(label) && { method: "write", match: writes.get(label).match, ...(writes.get(label).destructive && { destructive: true }) }),
    }))
    steps.push({ server: "everyplace", tool: "search", status: matches.length ? "success" : "empty" })
    // Setup entries follow the tools, and a connector one of them names leaves the note below.
    const missing = rankEntries(setup.map(entry => ({ label: entry.path, keywords: entry.description, entry })), query ?? "").map(({ entry }) => entry)
    if (missing.length) faults = new Map(faults)
    for (const { path } of missing) faults.delete(path)
    const reply = json([...matches, ...missing])
    const note = text => reply.result.content.push({ type: "text", text })
    // With nothing loaded, the connector note below is the whole answer, and a setup entry already names the next step.
    if (!matches.length && !missing.length && (entries.length || !faults.size)) {
      note(isGranted(query?.trim()) ? "Tool unavailable. Search by server name to check the connection." : emptySearch(entries, writes))
    }
    if (!matches.length && services) note("Online services are not in this list. Call search_services with the same words.")
    if (faults.size) {
      const names = Array.from(faults, ([alias, { why }]) => `${alias} (${why})`).join(", ")
      note(`Not loaded, so their tools are missing from this list although they may exist: ${names}. Retry once. If it repeats, sign in to or check that server in the selected Codex home.`)
    }
    if (refused?.size)
      note(`Granted but not served, so missing from this list: ${refusedTools(refused)}. The owner fixes the grant with everyplace connections grant or the server in the selected Codex home.`)
    if (cached && matches.length) note("Cached tool list. Schemas may have changed since discovery.")
    return reply
  }
  const refuse = observe((steps, name) => {
    steps.push({ server: "everyplace", tool: name, status: "skipped" })
    return removed
  })
  // Grants from a file can gain a write without a restart, so such a gateway always offers write.
  const writable = writes.size > 0 || grantsFrom !== undefined
  const offered = gatewayTools(writable)
  if (cua) offered.push(tool("list_computers", "Find computers for computer use",
    "List computers enabled for computer use (CUA) in this profile. Respect a named target. Otherwise try online preferred computers before available ones. Follow the computer's instructions using existing skills or tools. Online means recent sync only. Verify access and permissions separately.",
    { type: "object", properties: {}, additionalProperties: false }))
  // A grants file can gain a connection without a restart.
  const connected = allowed.length > 0 || grantsFrom !== undefined
  if (services) offered.push(...serviceTools(connected))
  if (manifest !== undefined) offered.push(skills(skillFiles))
  if (writable) {
    offered.push({
      name: "write", description: "Make one explicitly granted change. Find the path with search: its entry has the input schema and the exact match fields. Verify the result before retrying.",
      inputSchema: operation, annotations: {
        title: "Write through one tool", readOnlyHint: false,
        get destructiveHint() { return [...writes.values()].some(grant => grant.destructive) }, idempotentHint: false,
      },
    })
  }
  if (accessRequests) {
    offered.push({
      name: "request_access", description: "Ask the owner to grant one tool path you found missing. This only records the request; it grants nothing.",
      inputSchema: {
        type: "object", properties: {
          path: { type: "string", description: "server.tool path to request." },
          reason: { type: "string", description: "Optional. One sentence the owner reads." },
        }, required: ["path"], additionalProperties: false,
      },
      annotations: { title: "Request access", readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    })
  }
  const onSignal = signal => {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    session.close({ force: true }).finally(() => process.kill(process.pid, signal))
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)
  try {
    await serveTools(input, output, "everyplace-gateway", offered, observe(async (steps, { name }, args) => {
      if (name === "skills") {
        const { profileSkills } = await import("./gateway-skills.mjs")
        return profileSkills(manifest, args, { attachments: skillFiles })
      }
      if (accessRequests && name === "request_access") {
        let reply
        try {
          reply = recordRequest(requestsFile(data), args)
        } catch {
          return failure("Not recorded, because the access requests file cannot be used. Ask the owner to clear it with everyplace connections requests --clear.")
        }
        if (reply === undefined) return invalid
        return reply.startsWith("Requested.") ? { result: { content: [{ type: "text", text: reply }] } } : failure(reply)
      }
      reloadGrants()
      if (grantsBroken) return grantsUnusable
      if (name === "list_computers") {
        try {
          return json(await cua())
        } catch (error) {
          return failure(error?.unanswered
            ? "Could not read computer preferences, because Everyplace did not answer twice. This says nothing about the pairing. Retry once."
            : [401, 403].includes(error?.status)
              ? "Could not read computer preferences. Check the pairing and connection before choosing a computer."
              : answerFailure("Reading computer preferences", error))
        }
      }
      if (services && ["search_services", "read_service"].includes(name)) {
        try {
          return serviceReply(name, args, await services.invoke(name, args), services.origin)
        } catch (error) {
          return serviceFailure(name, error)
        }
      }
      const writing = name === "write"
      const initialGrants = grantsStamp
      let calls, query, exact, stamp
      const changed = () => initialGrants !== grantsStamp || initialGrants !== stampGrants() || stamp !== signInStamp(home).identity
      const retrySearch = () => failure("The gateway grants or Codex home changed during search. Search again.")
      if (name === "search") {
        if (args.query !== undefined && typeof args.query !== "string") return invalid
        stamp = signInStamp(home).identity
        if (!allowed.length) return search([], args.query, steps, undefined, await setupEntries([], stamp))
        if (firstRequest) {
          firstRequest = false
          prepared = openIndex()
          if (prepared?.entries) searchIndex = index(prepared.entries, stamp)
        }
        query = args.query?.trim()
        if (isGranted(query)) exact = query
        if (searchIndex?.expires > Date.now() && (searchIndex.stamp === stamp || !readableConfig())) {
          const currentIndex = searchIndex
          const { entries, live, partial, faults, refused } = currentIndex
          if (exact) {
            currentIndex.byPath ??= new Map(entries.map(entry => [entry.label, entry]))
            const hit = currentIndex.byPath.get(exact)
            if (hit) return search([hit], exact, steps)
          } else if (!partial) {
            const setup = await setupEntries(live, stamp, currentIndex)
            return changed() ? retrySearch() : search(entries, args.query, steps, faults, setup, true, refused)
          }
        }
      } else if (writing) {
        if (!validCall(args)) return invalid
        calls = [args]
      } else {
        calls = scriptCalls(args)
        if (!calls) return invalid
        if (!calls.length && quoted(args.code, path => writes.has(path)).length) return wrongTool
        if (!calls.length) return failure("No allowed read path is written as a quoted string in the script. Find paths with search. No reads were made.")
        // Named reads are certain before the listing. Followed paths are checked against it below.
        const named = calls.filter(call => allowedSet.has(call.path))
        if (named.length > 1 && named.some(call => watchAllowedSet.has(call.path))) return watchAlone
      }

      firstRequest = false
      const previous = searchIndex
      const invalidateSearch = () => { if (searchIndex === previous) searchIndex = undefined }
      const fresh = writing || Boolean(calls?.some(call => call.expectedEndpoint !== undefined))
      if (!calls || fresh || !previous?.live.length) searchIndex = undefined
      if (writing && !writes.has(args.path)) return wrongTool
      // A path under a follow grant may be a prefix. Rank the server's tools if there is no exact hit.
      const lookup = exact && follow.has(aliasOf(exact)) ? `${aliasOf(exact)}.*` : exact
      const paths = calls ? calls.map(call => call.path) : exact ? [lookup] : allowed
      const remote = remotePaths(paths)
      const aliases = calls || exact ? new Set(remote.map(path => path.slice(0, path.indexOf(".")))) : allowedAliases
      if (!calls && !exact && ownHome) {
        const saved = cachedSavedConnections()
        if (saved.rows.length) {
          const cfg = cachedCodexServers()
          if (cfg.ok && cfg.enabledKeys.some(key => !aliases.has(key))) ensureListing(stamp)
        }
      }
      const wait = calls
        ? { ...waitTarget(aliases), fresh }
        : { ...waitTarget(aliases), search: true, broad: !exact, publicOnly: Boolean(prepared) }
      const deadline = performance.now() + requestMs
      let subject = name === "execute" ? "Listing the connections" : `The ${name} request`
      let stopped = false
      let reading
      let dispatching = false
      try {
        const availableTools = (servers, refused) => {
          const byName = serversByName(servers)
          for (const alias of aliases) {
            const server = byName.get(alias)
            if (server && !connectorFault(server) && follow.has(alias) && server.httpUrl !== follow.get(alias))
              refused?.set(`${alias}.*`, `the server's address changed since it was followed. Follow it again with everyplace connections grant ${alias} '*'`)
          }
          const available = dropMoved(catalog(servers, remote, writes, refused, undeclared), path => allowedSet.has(path))
          // A local helper needs either a named grant or a follow matching both its hosted endpoint and the live server.
          const owned = paths.filter(path => localPaths.has(path) || path.endsWith(".*"))
          for (const [path, target] of catalog(localServers, owned, writes, refused)) {
            const { server } = target
            const endpoint = server.name === "everyplace" ? server.httpOrigin + "/mcp" : server.httpUrl
            if (allowedSet.has(path) || (follow.get(server.name) === endpoint && byName.get(server.name)?.httpUrl === endpoint))
              available.set(path, target)
          }
          // A followed server was never granted its tools without hints, so nothing explains why they are missing.
          for (const path of refused?.keys() ?? []) if (!allowedSet.has(path) && !path.endsWith(".*")) refused.delete(path)
          if (lists) {
            for (const [path, target] of available) {
              const { httpOrigin, httpUrl, authStatus, pluginId } = target.server
              if (httpOrigin !== "https://mcp.netlify.com" || (httpUrl != null && httpUrl !== "https://mcp.netlify.com/mcp")
                  || authStatus !== "oAuth" || pluginId != null) available.delete(path)
              else target.inputSchema = { type: "object", const: lists.get(path) }
            }
          }
          return available
        }
        if (query && !exact && !prepared && (aliases.size > 1 || remote.length < paths.length))
          wait.hasMatch = servers => rankEntries(searchEntries(availableTools(servers)), query, 1).length > 0
        const handle = async (servers, invoke, publicSearch, invalidateStatus) => {
          const refused = new Map()
          const available = availableTools(servers, refused)
          if (!calls) {
            const entries = searchEntries(available)
            const faults = connectorFaults(servers, aliases)
            const nextIndex = index(entries, stamp, { live: servers, faults, refused, exact, publicSearch })
            const setup = exact ? [] : await setupEntries(servers, stamp, nextIndex)
            if (changed()) return retrySearch()
            searchIndex = nextIndex
            if (exact) {
              const hit = entries.find(entry => entry.label === exact)
              return search(hit ? [hit] : entries, exact, steps, faults, undefined, false, refused)
            }
            if (prepared && publicSearch) {
              try {
                if (!saveSearch(available, publicSearch, entries)) prepared = undefined
              } catch {
                process.stderr.write("Could not refresh the local gateway search index. Run gateway prepare again.\n")
              }
            }
            return search(entries, args.query, steps, faults, setup, false, refused)
          }
          if (writing) steps.push(planned(available.get(args.path)))
          // `<server>.*` also covers quoted text that is no tool, such as "docs.md", so only a call to it fails.
          const mayBeText = call => call.expectedEndpoint === undefined && !allowedSet.has(call.path) && !refused.has(`${aliasOf(call.path)}.*`)
            && !connectorFault(servers.find(server => server.name === aliasOf(call.path)))
          const unlisted = calls.filter(call => !available.has(call.path))
          if (calls.length > 1 && calls.some(call => watchAllowedSet.has(call.path))) {
            const reads = calls.filter(call => available.has(call.path) || !mayBeText(call))
            if (reads.length > 1 && reads.some(call => watchAllowedSet.has(call.path))) return watchAlone
          }
          if (unlisted.length === calls.length || !unlisted.every(mayBeText)) {
            for (const path of remote) {
              if (!available.has(path)) invalidateStatus(path.slice(0, path.indexOf(".")))
            }
            invalidateSearch()
            const faults = connectorFaults(servers, aliases)
            const named = Array.from(faults, ([alias, { why, next }]) => `Connector ${alias} ${why}. ${next}`)
            if (named.length) return failure(`${named.join(" ")} No calls were made.`)
            if (refused.size) return failure(`Granted but not served: ${refusedTools(refused)}. The owner fixes the grant with everyplace connections grant or the server in the selected Codex home. No calls were made.`)
            return failure("Tool unavailable. Search this gateway for allowed tools.")
          }
          if (calls.some(call => call.expectedEndpoint !== undefined && call.expectedEndpoint !== available.get(call.path).server.httpUrl))
            return endpointMismatch
          if (writing) {
            const target = available.get(args.path)
            const input = args.input ?? {}
            if (target.grant.match !== "any" && !Object.entries(target.grant.match).every(([key, value]) => Object.hasOwn(input, key) && isDeepStrictEqual(input[key], value)))
              return failure("The input does not match the write grant. No change was attempted.")
            if (containsCredential(JSON.stringify(input)))
              return failure(`Stopped before sending potentially sensitive data. It is in ${secretPlace(input)}. Remove or reword that part, then retry. No change was sent.`)
            dispatching = true
            const { content, structuredContent, isError } = await dispatch(invoke, target, input, steps[0])
            if (isError) {
              const refused = rejection({ content, structuredContent, isError })
              return refused ? failure(rejectionMessage(refused)) : unconfirmed
            }
            const written = toolResult(target, input, content, structuredContent)
            if (!written || (!written.screened && resultContainsSecret(written.result))) return unconfirmed
            return { result: written.result }
          }
          const run = await runScript(args.code, (path, input, position) => {
            const target = available.get(path)
            if (writes.has(path)) return { reply: wrongTool }
            if (unlisted.some(call => call.path === path)) {
              invalidateStatus(aliasOf(path))
              return { reply: failure(`Tool unavailable: read ${position} (${path}). Search this gateway for allowed tools. No further calls were made.`) }
            }
            if (!target) return { reply: failure(`Read ${position} used a path that is not an allowed read written as a quoted string. No further calls were made.`) }
            if (lists && !isDeepStrictEqual(input, lists.get(path))) return { reply: failure(netlifyOnly) }
            subject = `Read ${position} (${path})`
            stopped = true
            steps.push(planned(target))
            reading = { step: steps.at(-1), before: position - 1 }
            return readOne(invoke, target, input, reading.step, subject)
          }, { runMs, deadline })
          if (run.reply) {
            if (run.reply.result?.isError) invalidateSearch()
            return run.reply
          }
          // A script can join screened pieces into a secret, so its own words are screened again.
          if (run.stopped ? containsCredential(run.stopped) : valueContainsSecret(run.text)) {
            invalidateSearch()
            return sensitive
          }
          if (run.stopped) {
            invalidateSearch()
            return failure(run.stopped)
          }
          if (previous && !servers.every(server => {
            const rows = previous.liveByName.get(server.name)
            return rows !== undefined && rows.some(row => row === server || isDeepStrictEqual(row, server))
          })) invalidateSearch()
          return { result: { content: [{ type: "text", text: run.text }] } }
        }
        if (name === "execute" && remote.length > 0) prewarmWorker()
        if (!paths.some(path => localPaths.has(path))) return await session.use(handle, wait)
        const withLocal = (servers, invoke, publicSearch, invalidateStatus) => handle(servers, (server, name, input) => {
          const item = local.find(item => item.server === server)
          if (!item) return invoke(server, name, input)
          if (writing) return item.invoke(name, input)
          // Aborting is not enough: a helper's child can hold its output open after the helper is gone.
          const controller = new AbortController()
          let timer
          const expired = new Promise((_, reject) => {
            timer = setTimeout(() => {
              reject(Object.assign(new Error("Local read timed out"), { code: "LOCAL_TIMEOUT" }))
              controller.abort()
            }, Math.max(0, deadline - performance.now()))
          })
          return Promise.race([item.invoke(name, input, controller.signal), expired]).finally(() => clearTimeout(timer))
        }, publicSearch, invalidateStatus)
        if (!remote.length) return await withLocal([])
        return await session.use(withLocal, wait)
      } catch (error) {
        invalidateSearch()
        if (writing && (!dispatching || error?.unsent)) {
          const stage = dispatching ? "The write" : "Listing the connections"
          return failure(`${codexFailure(error, stage)} The change was not sent.`)
        }
        if (writing && error?.code === "CODEX_TIMEOUT") return unanswered(steps[0].durationMs)
        if (writing) return ["CODEX_SCOPE", "CODEX_INVALID"].includes(error?.code) ? failure(codexFailure(error, "The write")) : unconfirmed
        if (error?.alias) subject = `Connector ${error.alias}`
        return failure(codexFailure(error, subject, stopped, reading && { ms: reading.step.durationMs, before: reading.before }))
      }
    }), {
      prompts, operations: operations?.operations,
      instructions: [cua && computerUseInstructions, services && servicesInstructions(connected), operations?.instructions].filter(Boolean).join(" ") || undefined,
      refuse: (name, args) => name === "describe" || name === "call" || (name === "execute" && isRecord(args) && Object.hasOwn(args, "calls"))
        ? refuse(name) : undefined,
    })
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    workflows?.close?.()
    await Promise.all([session.close(), ...retired])
  }
  return 0
}
