#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs"

const MAX_QUERY = 200
const MAX_RESULTS = 25
const DEFAULT_RESULTS = 10
const FIELDS = { query: ["q", "query"], limit: ["limit", "max_results", "count"], subreddit: ["subreddit", "sr"], sort: ["sort"], time: ["t", "time", "time_filter"] }
const REQUEST_KEYS = new Set(Object.keys(FIELDS))
const WRITE_WORDS = /submit|post|reply|comment|vote|message|send|save|subscribe|delete|edit|create|report/i

/** Reads `describe` results and returns the one Reddit search contract it can bound, or what is missing. */
export function checkContract(metadata) {
  const items = Array.isArray(metadata?.items) ? metadata.items : []
  const candidates = items.filter((item) => {
    const [server, name] = String(item?.path ?? "").split(/\.(?=[^.]+$)/)
    return /reddit(?!ads)/i.test(server ?? "") && /search/i.test(name ?? "")
  })
  if (!candidates.length) return fail("no Reddit search tool in Everyplace: `search` found nothing to `describe`")
  if (candidates.length > 1) return fail(`more than one Reddit search tool: ${candidates.map(item => item.path).join(", ")}`)
  const [tool] = candidates
  const schema = tool.inputSchema
  const missing = []
  if (!schema || schema.type !== "object" || typeof schema.properties !== "object") return fail(`no input schema for ${tool.path}`)
  if (schema.additionalProperties !== false) missing.push("a closed input schema: the tool accepts undeclared fields")
  if (WRITE_WORDS.test(tool.path.split(".").pop().replace(/search/gi, ""))) missing.push("a read-only search: the tool name also names a write")
  const fields = {}
  for (const [role, names] of Object.entries(FIELDS)) {
    const name = names.find(key => Object.hasOwn(schema.properties, key))
    if (name) fields[role] = name
  }
  const required = new Set(schema.required ?? [])
  if (!fields.query || schema.properties[fields.query].type !== "string") missing.push("a text query field (q or query)")
  else if (!required.has(fields.query)) missing.push("a required query: the tool could list without one")
  const limit = fields.limit && schema.properties[fields.limit]
  if (!limit || !["integer", "number"].includes(limit.type)) missing.push("a result limit field (limit, max_results or count)")
  const extra = [...required].filter(key => !Object.values(fields).includes(key))
  if (extra.length) missing.push(`no other required inputs: ${extra.join(", ")}`)
  if (missing.length) return { ok: false, path: tool.path, missing }
  const enums = Object.fromEntries(["sort", "time"].filter(role => fields[role]).map(role => [role, schema.properties[fields[role]].enum ?? null]))
  const maxResults = Math.min(MAX_RESULTS, Number.isFinite(limit.maximum) ? limit.maximum : MAX_RESULTS)
  return { ok: true, path: tool.path, fields, enums, maxResults }
}

/** Turns a request into one bounded `call`, or refuses. Never adds an author filter or another tool. */
export function planSearch(contract, request) {
  if (!contract?.ok) return deny(`Reddit search is unavailable. Missing: ${(contract?.missing ?? ["a checked contract"]).join("; ")}`)
  const extra = Object.keys(request ?? {}).filter(key => !REQUEST_KEYS.has(key))
  if (extra.length) return deny(`Unsupported fields: ${extra.join(", ")}`)
  const query = typeof request.query === "string" ? request.query.trim() : ""
  if (!query || query.length > MAX_QUERY) return deny(`query must be 1 to ${MAX_QUERY} characters.`)
  if (/\bauthor:/i.test(query) || /(^|\s)u\/\w/i.test(query)) return deny("Searching for a person's posts is out of scope.")
  const limit = request.limit ?? Math.min(DEFAULT_RESULTS, contract.maxResults)
  if (!Number.isInteger(limit) || limit < 1 || limit > contract.maxResults) return deny(`limit must be 1 to ${contract.maxResults}.`)
  const input = { [contract.fields.query]: query, [contract.fields.limit]: limit }
  if (request.subreddit !== undefined) {
    if (!contract.fields.subreddit) return deny("This tool can't restrict a search to one subreddit.")
    const name = typeof request.subreddit === "string" ? request.subreddit.replace(/^\/?r\//i, "") : ""
    if (!/^[A-Za-z0-9][A-Za-z0-9_]{1,20}$/.test(name)) return deny("subreddit must be a subreddit name such as `vuejs`.")
    input[contract.fields.subreddit] = name
  }
  for (const role of ["sort", "time"]) {
    if (request[role] === undefined) continue
    const allowed = contract.enums[role]
    if (!allowed) return deny(`This tool has no listed ${role} values.`)
    if (!allowed.includes(request[role])) return deny(`${role} must be one of ${allowed.join(", ")}.`)
    input[contract.fields[role]] = request[role]
  }
  return { ok: true, path: contract.path, input, limit }
}

const LOGIN = /\/(?:account\/)?login\b|\bsign[ -]?in\b|\blog[ -]?in\b|\b(?:30[1278]|redirect(?:ed)?)\b.*reddit\.com/i
const DENIED = /\b(?:401|403|429|unauthori[sz]ed|forbidden|access denied|blocked|not allowed|rate limit(?:ed)?|quarantined|private)\b/i

/** Reads one `call` result. Stops on a login redirect, a denial or a page; keeps only public post fields. */
export function readResult(plan, result, retrievedAt = new Date().toISOString()) {
  const text = Array.isArray(result?.content) ? result.content.filter(part => part?.type === "text").map(part => part.text).join("\n") : ""
  let body = result?.structuredContent
  if (body === undefined && !result?.isError) {
    try { body = JSON.parse(text) } catch {}
  }
  const halt = refusal(result) ?? refusal(body) ?? (body === undefined ? refusal({ text }) : null)
  if (halt) return halt
  if (result?.isError) return stop("error", "The search failed.")
  if (/^\s*<(?:!doctype|html)/i.test(text)) return stop("page", "The tool returned a web page, not search results.")
  const rows = body?.data?.children ?? body?.posts ?? body?.results ?? (Array.isArray(body) ? body : null)
  if (!Array.isArray(rows)) return stop("error", "The result has no list of posts.")
  const posts = []
  let dropped = 0
  for (const row of rows) {
    const post = publicPost(row?.kind === "t3" ? row.data : row?.kind ? null : row)
    if (post) posts.push(post)
    else dropped++
  }
  return {
    ok: true,
    provenance: { source: "Reddit, through Everyplace", tool: plan.path, input: plan.input, retrievedAt },
    posts: posts.slice(0, plan.limit),
    dropped,
    truncated: Math.max(0, posts.length - plan.limit),
  }
}

function refusal(value) {
  if (!value || typeof value !== "object") return null
  const status = Number(value.status ?? value.statusCode)
  const location = String(value.location ?? value.url ?? "")
  if (status >= 300 && status < 400 || LOGIN.test(location)) return stop("login", "Reddit redirected the search to its login page.")
  if ([401, 403, 429].includes(status)) return stop("denied", `Reddit refused the search (${status}).`)
  if (!value.isError && typeof value.text !== "string") return null
  const text = value.text ?? value.content?.map?.(part => part?.text ?? "").join("\n") ?? ""
  if (LOGIN.test(text)) return stop("login", "Reddit redirected the search to its login page.")
  if (DENIED.test(text)) return stop("denied", "Reddit or the connection denied the search.")
  return null
}

function publicPost(data) {
  if (!data || data.over_18 === true || typeof data.title !== "string" || typeof data.permalink !== "string") return null
  const url = URL.parse(data.permalink, "https://www.reddit.com")
  if (url?.protocol !== "https:" || !["www.reddit.com", "reddit.com", "old.reddit.com"].includes(url.hostname)) return null
  const match = url.pathname.match(/^\/r\/([A-Za-z0-9_]{2,21})\/comments\/([a-z0-9]+)(?:\/[^/]*)?\/?$/i)
  if (!match) return null
  const created = Number(data.created_utc)
  return {
    title: data.title.slice(0, 300),
    subreddit: match[1],
    url: `https://www.reddit.com${url.pathname}`,
    created: Number.isFinite(created) && created > 0 ? new Date(created * 1000).toISOString().slice(0, 10) : null,
    score: Number.isInteger(data.score) ? data.score : null,
    comments: Number.isInteger(data.num_comments) ? data.num_comments : null,
  }
}

function fail(reason) {
  return { ok: false, missing: [reason] }
}

function deny(reason) {
  return { ok: false, reason }
}

function stop(kind, reason) {
  return { ok: false, stop: kind, reason: `${reason} Stop here: don't retry, sign in, or fetch Reddit another way.` }
}

function isEntryPoint() {
  if (import.meta.main !== undefined) return import.meta.main
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === import.meta.filename
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  const [command, metadataFile, request, resultFile] = process.argv.slice(2)
  const usage = "Usage: node reddit-search.mjs check <describe.json> | plan <describe.json> '<request>' | read <describe.json> '<request>' <result.json>"
  if (!["check", "plan", "read"].includes(command) || !metadataFile || (command !== "check" && !request) || (command === "read" && !resultFile)) {
    console.error(usage)
    process.exit(2)
  }
  const contract = checkContract(JSON.parse(readFileSync(metadataFile, "utf8")))
  let output = contract
  if (command !== "check") output = planSearch(contract, JSON.parse(request))
  if (command === "read" && output.ok) output = readResult(output, JSON.parse(readFileSync(resultFile, "utf8")))
  console.log(JSON.stringify(output, null, 2))
  process.exitCode = output.ok ? 0 : 1
}
