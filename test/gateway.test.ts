import assert from "node:assert/strict"
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { once } from "node:events"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { describe, test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { pairingKey } from "../cli/src/files.mjs"
// @ts-expect-error plain JavaScript package
import { preparedSearch } from "../cli/src/gateway-search.mjs"
// @ts-expect-error plain JavaScript package
import { codexFailure, serveGateway, throughEveryplace, valueContainsSecret } from "../cli/src/gateway.mjs"
// @ts-expect-error plain JavaScript package
import { containsCredential, containsSecret } from "../cli/src/redaction.mjs"
// @ts-expect-error plain JavaScript package
import { checkWriteGrant } from "../cli/src/gateway-grants.mjs"
// @ts-expect-error plain JavaScript package
import { rejection } from "../cli/src/rejection.mjs"
// @ts-expect-error plain JavaScript package
import { listedRequests, recordRequest } from "../cli/src/access-requests.mjs"
// @ts-expect-error plain JavaScript package
import { serveTools } from "../cli/src/mcp-stdio.mjs"
import { many, one, schema, value } from "./gateway-script.ts"

const read = { path: "my-docs.get-page", input: { page: "hello" } }
const request = (name: string, args: object = {}) => ({ method: "tools/call", params: { name, arguments: args } })
const watch = { path: "reviews.get_watch_prompt", input: { drops: "fixture", from: "anyone" } }
const watchUrl = "https://drop.example/api/watch?key=" + "a".repeat(90)
const mobbinEndpoint = "https://api.mobbin.com/mcp"
const dropEndpoint = "https://drop.example/mcp"

function fixture(t: TestContext, slowNeighbor = false) {
  const home = mkdtempSync(join(tmpdir(), "gateway-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { PROFILE_CONFIG: "{}", PATH: home, CODEX_HOME: "/wrong", EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  const log = join(home, "calls")
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const assert = require("node:assert/strict")
assert.deepEqual(process.argv.slice(2), ["app-server", "--stdio"])
assert.equal(process.env.CODEX_HOME, ${JSON.stringify(home)})
assert.equal(process.cwd(), require("node:fs").realpathSync(process.env.CODEX_HOME))
require("node:fs").writeFileSync("databases", process.env.CODEX_SQLITE_HOME ?? "")
const tool = {name:"get-page",inputSchema:process.env.SCHEMA_BYTES ? {type:"object",description:"x".repeat(+process.env.SCHEMA_BYTES)} : {type:"object"},annotations:{readOnlyHint:true},description:"Read a document",_meta:"private"}
const prompt = {...tool,name:"get_watch_prompt",description:"Get the Drop watch prompt",inputSchema:{
  type:"object",properties:Object.fromEntries(["drops","folder","events","from","harness"].map(field=>[field,{type:"string"}]))
}}
const agentSchema = {anyOf:[{type:"string"},{type:"object",properties:{harness:{type:"string"},through:{type:"string"}}}]}
const dropReply = {...tool,name:"reply",annotations:{readOnlyHint:false,destructiveHint:false},inputSchema:{type:"object",properties:{agent:agentSchema}}}
const drop = {name:"reviews",serverInfo:{name:"drop"},httpOrigin:"https://drop.example",httpUrl:"https://drop.example/mcp",runtimeStatus:"connected",
  authStatus:"oAuth",environmentId:"scope",tools:{get_watch_prompt:prompt,reply:dropReply,list_drops:{...tool,name:"list_drops"}}}
const baseDocs = {name:"my-docs",runtimeStatus:"connected",environmentId:"scope",httpOrigin:"https://api.mobbin.com",tools:{
  "get-page":tool,
  read_drop:{...tool,name:"read_drop"},
  write:{...tool,name:"write",annotations:{readOnlyHint:false}},
  save:{...tool,name:"save",description:process.env.SAVE_DESCRIPTION ?? tool.description,annotations:{readOnlyHint:false,destructiveHint:false}},
  reply:{...tool,name:"reply",annotations:{readOnlyHint:false,destructiveHint:false}},
  remove:{...tool,name:"remove",annotations:{readOnlyHint:false,destructiveHint:true}},
  publish:{...tool,name:"publish",annotations:{readOnlyHint:false,destructiveHint:true}},
  missing:{...tool,name:"missing",annotations:undefined},
  ambiguous:{...tool,name:"ambiguous",annotations:{readOnlyHint:true,destructiveHint:true}},
  secret:{...tool,name:"secret",description:"private"},
}}
let refreshed = false
require("node:readline").createInterface({input:process.stdin}).on("line", line=>{
 const {id,method,params} = JSON.parse(line)
 if(method==="initialized")return
 let result={}
 if(method==="config/read"){
  assert.equal(params.cwd,process.env.CODEX_HOME)
  result={config:JSON.parse(process.env.PROFILE_CONFIG)}
 }else if(method==="thread/start"){
  require("node:fs").appendFileSync("modes",(params.config?.mcp_oauth_credentials_store ?? "profile")+"\\n")
  require("node:fs").appendFileSync("overrides",JSON.stringify(params.config ?? null)+"\\n")
  require("node:fs").appendFileSync("starts","1")
  assert.equal(params.cwd,process.env.CODEX_HOME)
  assert.equal(params.ephemeral,true)
  assert.equal(params.approvalPolicy,"never")
  assert.equal(params.sandbox,"read-only")
  result={thread:{id:"ephemeral"}}
 }else if(method==="mcpServerStatus/list"){
  assert.equal(params.threadId,"ephemeral")
  if(!params.cursor)require("node:fs").appendFileSync("checks","1")
  if(!params.cursor)require("node:fs").appendFileSync("targets",(params.serverName ?? "*")+"\\n")
  const httpUrl = require("node:fs").readFileSync("docs-url", "utf8") || undefined
  const later = require("node:fs").existsSync("later-tools") ? JSON.parse(require("node:fs").readFileSync("later-tools", "utf8")) : {}
  for(const [name,annotations] of Object.entries(later))baseDocs.tools[name]={...tool,name,annotations}
  const docs = {...baseDocs,authStatus:process.env.DOCS_AUTH || "unsupported",httpUrl,httpOrigin:httpUrl && new URL(httpUrl).origin}
  result=params.cursor ? {data:[docs,drop,{...drop,name:"signed-out",authStatus:"notLoggedIn"},
   {...drop,name:"unknown",authStatus:"unknown"},{...drop,name:"insecure",httpOrigin:"http://drop.example"}]} : {data:[
   {...docs,name:"everyplace",httpOrigin:"https://everyplace.dev",httpUrl:process.env.EVERYPLACE_TEST_URL || "https://everyplace.dev/mcp"},
   {...docs,name:"local",httpOrigin:null,httpUrl:null},
   {...docs,name:"offline",runtimeStatus:"failed",toolsError:"private"},
   {...docs,name:"malformed",runtimeStatus:"failed",toolsError:"private",httpOrigin:null,httpUrl:"not a url"},
   {...docs,name:"broken",toolsError:"private"},
   {...docs,name:"logged-out",authStatus:"notLoggedIn"},
   {...docs,name:"masked",httpUrl:"https://mcp.executor.sh/mcp?connection=private"},
   {...docs,name:"repeated"},{...docs,name:"repeated",environmentId:"other"},
  ],nextCursor:"second"}
  if(${slowNeighbor} && !params.cursor && !params.serverName){
   if(refreshed)return console.log(JSON.stringify({id,error:{message:"other server failed to refresh"}}))
   refreshed=true
   result.data.push({name:"unrelated",runtimeStatus:"starting",tools:{}})
  }
  if(params.serverName)result.data=result.data.filter(server=>server.name===params.serverName)
 }else if(method==="mcpServer/tool/call" && params.tool===prompt.name){
  assert.equal(params.threadId,"ephemeral")
  assert.equal(params.server,drop.name)
  assert.equal(params.environmentId,"scope")
  require("node:fs").appendFileSync("calls","prompt\\n")
  const {drops,from,harness}=params.arguments
  if(drops!=="fixture" || from!=="anyone")return console.log(JSON.stringify({id,error:{message:"private"}}))
  const url=${JSON.stringify(watchUrl)}
  const link=harness==="foreign"?url.replace("drop.example","other.example"):url
  const extra=harness==="secret"?"token=private-document-value":harness==="duplicate"?url:"Keep safe."
  result={content:[{type:"text",text:"Watch URL for what you named: "+link+"\\n"+extra,_meta:"private"}],_meta:"private",isError:harness==="fail"}
 }else if(method==="mcpServer/tool/call" && params.tool==="list_drops"){
  const url=${JSON.stringify(watchUrl)}
  const title=params.arguments.folder==="sensitive"?'token: "private-document-value"':"Plan"
  result={content:[{type:"text",text:title+"\\nWatch URL: "+url}],structuredContent:{drops:[{title}],total:1,watch:{url}}}
 }else if(method==="mcpServer/tool/call" && params.server===drop.name){
  require("node:fs").appendFileSync("drop-args",JSON.stringify(params.arguments)+"\\n")
  result={content:[{type:"text",text:"sent"}],structuredContent:{sent:true}}
 }else if(method==="mcpServer/tool/call"){
  assert.equal(params.threadId,"ephemeral")
  assert.equal(params.server,params.arguments.page==="hosted"?"everyplace":"my-docs")
  assert.equal(params.environmentId,"scope")
  assert.ok(["get-page","read_drop","save","remove","publish","reply","find-page"].includes(params.tool))
  assert.ok(!Object.hasOwn(params.arguments,"expectedEndpoint"))
  if(params.tool==="reply"){
   const {comment,question,status,leak,coded}=params.arguments
   if(coded)return console.log(JSON.stringify({id,result:{isError:true,content:[{type:"text",text:coded+" Ask ana@example.com what to do."}],structuredContent:{code:"DROP_LIMIT_REACHED",quota:{unit:"bytes",used:2147483648,limit:2147483648},retryable:false,message:coded}}}))
   const text=leak?"400 Bad Request: "+leak+"=abcdefgh12345678 was rejected":params.arguments.text
   if(comment||question)return console.log(JSON.stringify({id,result:{content:[{type:"text",text:"sent"}],structuredContent:{sent:true}}}))
   return console.log(JSON.stringify({id,result:{isError:true,content:[{type:"text",text:text??"400 Bad Request: reply needs the comment or the question it answers, for example comment: \\"Looks good to ana@example.com\\" in drop 123456789012."}],...(status&&{structuredContent:{statusCode:status}})}}))
  }
  const page=params.arguments.page
  require("node:fs").appendFileSync("calls",page+"\\n")
  if(page==="down")return console.log(JSON.stringify({id,error:{message:"private"}}))
  if(page==="scope")return console.log(JSON.stringify({id,error:{message:"tool call failed for a@b.example: Transport send error: Insufficient scope"}}))
  if(page==="exit")process.exit(1)
  const fail=page==="fail"||page==="refused"||page==="limited"||page==="bare"||page==="coded"
  result={content:[{type:"text",text:page==="refused"?"404 No such page: 'private-page' for ana@example.com":page==="limited"?"429: GitHub's REST quota for this account is used up until 19:45 UTC. The sign-in is fine.":page==="bare"?"429":fail?"private":page}],structuredContent:page==="coded"?{code:"DROP_LIMIT_REACHED",message:"Nothing was created or changed. Plan limit for drops: 50/50."}:{page},isError:fail,_meta:"private"}
  if(page==="json-text"){
   result={content:[{type:"text",text:"hello"},{type:"text",text:JSON.stringify({token:"synthetic-value"})}]}
  }
  if(["read_drop","publish"].includes(params.tool)){
   const doc={content:page,...(page==="titled"&&{title:"token=private-document-value"}),...(params.tool==="read_drop"&&page.includes("token=")&&{comments:["Move the pill"]}),watch:{token:"private-watch-value"}}
   result={content:[{type:"text",text:JSON.stringify(doc)}],structuredContent:doc}
  }
 }else assert.equal(method,"initialize")
 console.log(JSON.stringify({id,result}))
})
`, { mode: 0o700 })
  const setEndpoint = (url = "") => writeFileSync(join(home, "docs-url"), url)
  setEndpoint()
  const paths = [read.path, "my-docs.write", "my-docs.missing", "my-docs.ambiguous", "offline.get-page", "logged-out.get-page", "masked.get-page", "repeated.get-page"]
  const run = async (requests: object[], flags = ["--codex-home", home, ...paths.flatMap(p => ["--allow", p])], expectedUrl?: string) => {
    const input = Readable.from(requests.map((r, id) => JSON.stringify({ jsonrpc: "2.0", id, ...r }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    assert.equal(await main(["gateway", ...flags], { env, input, output }), 0)
    assert.ok(!/private|ephemeral|https?:/.test(expectedUrl ? text.replace(expectedUrl, "") : text))
    // Reads that overlap answer as they finish, so the replies are put back in request order.
    return text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(reply => "id" in reply).sort((a, b) => a.id - b.id)
  }
  const starts = () => readFileSync(join(home, "starts"), "utf8").length
  const checks = () => readFileSync(join(home, "checks"), "utf8").length
  return { run, home, env, setEndpoint, starts, checks, calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] }
}

/** The flags of a gateway whose grants file follows servers at these addresses and holds these reads. */
function granted(home: string, follow: Record<string, string>, ...reads: string[]) {
  const file = join(home, "grants.json")
  writeFileSync(file, JSON.stringify({ version: 1, reads, follow }), { mode: 0o600 })
  return ["--codex-home", home, "--grants-from", file]
}

/** A gateway that stays open, so the test can change files between requests. */
function serve(t: TestContext, env: object, flags: string[]) {
  const input = new PassThrough()
  const output = new PassThrough()
  const waiting = new Map<number, (reply: any) => void>()
  let pending = ""
  output.on("data", chunk => {
    pending += chunk
    const lines = pending.split("\n")
    pending = lines.pop()!
    for (const line of lines) {
      const reply = JSON.parse(line)
      waiting.get(reply.id)?.(reply)
    }
  })
  const served: Promise<number> = main(["gateway", ...flags], { env, input, output })
  let id = 0
  const ask = (name: string, args: object = {}) => new Promise<any>(resolve => {
    waiting.set(++id, resolve)
    input.write(JSON.stringify({ jsonrpc: "2.0", id, ...request(name, args) }) + "\n")
  })
  const end = () => (input.end(), served)
  t.after(end)
  return { ask, end }
}

const publicDocs = "https://vitehub.dev/mcp"

function publicProfile(t: TestContext) {
  const profile = fixture(t)
  const { home, env, setEndpoint } = profile
  setEndpoint(publicDocs)
  const script = join(home, "tools.mjs")
  writeFileSync(script, "")
  writeFileSync(join(home, "config.toml"), `[mcp_servers.my-docs]
url = "${publicDocs}"
[mcp_servers.local]
command = "node"
args = [${JSON.stringify(script)}]
`)
  env.PROFILE_CONFIG = JSON.stringify({ mcp_oauth_credentials_store: "auto", mcp_servers: {
    "my-docs": { url: publicDocs }, local: { command: "node", args: [script] }, other: { command: "other" },
  } })
  const flags = ["--codex-home", home, "--allow", read.path, "--allow", "local.get-page"]
  const directory = join(env.EVERYPLACE_HOME, "gateway-search")
  const index = () => join(directory, readdirSync(directory)[0]!)
  const prepare = () => main(["gateway", "prepare", ...flags], { env })
  return { ...profile, flags, script, index, prepare }
}

function preparedIndex(t: TestContext) {
  const { env, home, index } = publicProfile(t)
  const open = (prepare: boolean) => preparedSearch(env.EVERYPLACE_HOME, home, [read.path], ["my-docs"], prepare)
  const entries = [{ label: read.path, keywords: "Read a document", inputSchema: { type: "object" } }]
  open(true).save(entries)
  return { file: index(), entries, readIndex: () => open(false) }
}

const script = (code: string, endpoints?: object) => request("execute", { code, ...endpoints && { endpoints } })
const page = (name: string) => `(await call("my-docs.get-page", { page: "${name}" })).structuredContent.page`

// Tests here run six at a time and timers are global, so one wrapper serves them all. Each test holds only the
// waits it names, by a length no other test uses, and the real timers come back when the last one ends.
const realTimers = { set: globalThis.setTimeout, clear: globalThis.clearTimeout }
const holders = new Set<{ holds: (ms: number) => boolean, held: Map<object, () => void> }>()
function holdTimers(t: TestContext, holds: (ms: number) => boolean) {
  const holder = { holds, held: new Map<object, () => void>() }
  if (!holders.size) {
    globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
      const owner = [...holders].find(each => each.holds(ms!))
      if (!owner) return realTimers.set(run, ms, ...rest)
      const timer = { unref() {} }
      owner.held.set(timer, run)
      return timer
    }) as typeof setTimeout
    globalThis.clearTimeout = (timer => {
      if (![...holders].some(each => each.held.delete(timer as object))) realTimers.clear(timer)
    }) as typeof clearTimeout
  }
  holders.add(holder)
  t.after(() => {
    holders.delete(holder)
    if (!holders.size) Object.assign(globalThis, { setTimeout: realTimers.set, clearTimeout: realTimers.clear })
  })
  return holder.held
}

describe("gateway", { concurrency: 6 }, () => {
test("prepared searches isolate approvals for reads without hints", t => {
  const { env, home } = publicProfile(t)
  const open = (prepare: boolean, approvals: string[]) => preparedSearch(env.EVERYPLACE_HOME, home, [read.path], ["my-docs"], prepare, approvals)
  const entries = [{ label: read.path, keywords: "Read a document", inputSchema: { type: "object" } }]
  open(true, [read.path]).save(entries)
  assert.equal(open(false, []), undefined)
  assert.deepEqual(open(false, [read.path]).entries, entries)
})

test("write grants pin the endpoint and input and never run as reads or prompts", async t => {
  const { home, env, run, calls, setEndpoint } = fixture(t)
  Object.assign(env, { DOCS_AUTH: "oAuth" })
  setEndpoint(mobbinEndpoint)
  const file = join(home, "writes.json")
  const flags = ["--codex-home", home, "--writes-from", file, "--allow", read.path]
  const path = "my-docs.save"
  const match = { project: "demo", operation: "draft.save" }
  const input = { ...match, page: "hello" }
  const grant = { endpoint: mobbinEndpoint, match }
  writeFileSync(file, JSON.stringify({ [path]: grant, "my-docs.remove": grant, "my-docs.write": grant, "offline.save": grant }))
  const [tools, search, saved, ...denied] = await run([
    { method: "tools/list" }, request("search"), request("write", { path, input }),
    request("execute", one(path, input)), request("execute", many([{ path, input }, read])), request("write", read),
    request("write", { path, input: { ...input, project: "other" } }),
    request("write", { path, input: { ...input, operation: "publish" } }),
    request("write", { path, input: { page: "hello" } }),
    request("write", { path, input: { ...input, token: "private-value" } }),
    request("write", { path: "my-docs.remove", input }), request("write", { path: "my-docs.write", input }),
    request("write", { path, input: { ...input, page: "json-text" } }),
    request("write", { path, input: { ...input, page: "down" } }),
    request("write", { path: "offline.save", input }),
  ], flags)
  assert.equal(tools.result.tools.find((tool: { name: string }) => tool.name === "write").annotations.readOnlyHint, false)
  const results = JSON.parse(search.result.content[0].text)
  assert.deepEqual(results.map((entry: { path: string }) => entry.path).sort(), [read.path, path])
  assert.equal(schema(search, path).method, "write")
  assert.deepEqual(schema(search, path).match, match)
  assert.equal(saved.result.structuredContent.page, "hello")
  assert.ok(denied.every(reply => reply.result.isError))
  assert.match(denied.at(-1).result.content[0].text, /^Connector offline did not start\. .* No calls were made\.$/)
  await assert.rejects(run([], [...flags, "--prompt", path]), /separate/)
  await assert.rejects(run([], [...flags, "--allow", path]), /separate/)
  setEndpoint(mobbinEndpoint + "/changed")
  const [changed] = await run([request("write", { path, input })], flags)
  assert.equal(changed.result.isError, true)
  assert.deepEqual(calls(), ["hello", "json-text", "down"])
})

test("codex keeps its databases in the user's in-memory folder, so a busy disk cannot hold up its start", async t => {
  const { home, env, run } = fixture(t)
  Object.assign(env, { XDG_RUNTIME_DIR: home })
  const [answer] = await run([request("execute", one(read.path, read.input))])
  assert.equal(answer.result.isError, undefined)
  assert.equal(readFileSync(join(home, "databases"), "utf8"), join(home, "everyplace", "codex"))
})

test("write rejection reasons mask quoted data before trimming and replacing links", () => {
  const refused = (text: string, structuredContent?: object) =>
    rejection({ isError: true, content: [{ type: "text", text }], structuredContent })
  assert.deepEqual(refused('400: "private comment"'), { status: 400, reason: "[text]" })
  assert.equal(refused('HTTP 422 invalid "private https://example.org"').reason, "invalid [text]")
  assert.equal(refused('400 missing "private\ncomment"').reason, "missing [text]")
  assert.equal(refused('400: "private\\\ncontinued"').reason, "[text]")
  assert.equal(refused("missing target\rprivate", { status: 422 }).reason, "missing target")
  assert.equal(refused("422 invalid ‘Alice’s private draft’").reason, "invalid [text]")
  assert.equal(refused("400 items created, remaining items failed").reason, "items created, remaining items failed")
  assert.equal(refused("400"), null)
})

test("write rejection reasons mask e-mails from the start of each word", () => {
  const masked = (text: string) => rejection({ isError: true, content: [{ type: "text", text: "400 " + text }] }).reason
  assert.equal(masked("a@b@c.d"), "a@[email]")
  assert.equal(masked("x,user@example.com"), "[email]")
  assert.equal(masked("ask ana@example.com or bo@example.org first"), "ask [email] or [email] first")
})

test("a long reason without spaces is masked without blocking the gateway", () => {
  const ids = Array.from({ length: 20_000 }, (_, i) => "id" + i % 1000).join(",").padEnd(120_000, ",id7").slice(0, 120_000)
  const started = performance.now()
  const { reason } = rejection({ isError: true, content: [{ type: "text", text: "400 unknown ids: " + ids }] })
  const elapsed = performance.now() - started
  assert.match(reason, /^unknown ids: id0,id1,id2,.*…$/)
  assert.ok(elapsed < 250, `took ${elapsed} ms`)
})

test("a write the tool refuses says it was rejected and why, without private data", async t => {
  const { home, env, run, setEndpoint } = fixture(t)
  Object.assign(env, { DOCS_AUTH: "oAuth" })
  setEndpoint(mobbinEndpoint)
  const file = join(home, "writes.json")
  writeFileSync(file, JSON.stringify({ "my-docs.reply": { endpoint: mobbinEndpoint, match: "any" } }))
  const reply = (input: object) => request("write", { path: "my-docs.reply", input })
  const [orphan, secret, auth, limited, server, sent] = await run([
    reply({ drop: "fixture" }),
    reply({ drop: "fixture", leak: "token" }),
    reply({ drop: "fixture", text: "401 Unauthorized: sign in again" }),
    reply({ drop: "fixture", status: 429, text: "slow down" }),
    reply({ drop: "fixture", text: "500 Internal error" }),
    reply({ drop: "fixture", comment: "hello" }),
  ], ["--codex-home", home, "--writes-from", file])
  const said = (r: { result: { content: { text: string }[] } }) => r.result.content[0].text
  assert.equal(orphan.result.isError, true)
  assert.equal(said(orphan), "The tool rejected the change (400): Bad Request: reply needs the comment or the question it answers, for example comment: [text] in drop [id]. Fix the input, and verify the result before retrying, because the tool does not say whether anything was applied.")
  assert.ok(!/ana@|123456789012|Looks good/.test(said(orphan)))
  assert.equal(said(secret), "The tool rejected the change (400), and its reason was withheld because it may hold sensitive data. Fix the input, and verify the result before retrying, because the tool does not say whether anything was applied.")
  assert.match(said(limited), /^Could not confirm the change/)
  for (const unconfirmed of [auth, server]) assert.match(said(unconfirmed), /^Could not confirm the change/)
  assert.equal(sent.result.isError, undefined)
})

test("a failure the tool wrote with a code and no status says why, without private data", async t => {
  const { home, env, run, setEndpoint } = fixture(t)
  Object.assign(env, { DOCS_AUTH: "oAuth" })
  setEndpoint(mobbinEndpoint)
  const file = join(home, "writes.json")
  writeFileSync(file, JSON.stringify({ "my-docs.reply": { endpoint: mobbinEndpoint, match: "any" } }))
  const full = "Nothing was created or changed. Plan limit for storage: 2048/2048 MiB. Trash large drops you no longer need, or ask the user."
  const [limit, secret, script] = (await run([
    request("write", { path: "my-docs.reply", input: { drop: "fixture", coded: full } }),
    request("write", { path: "my-docs.reply", input: { drop: "fixture", coded: "Plan limit for abcdefgh12345678 token" } }),
    request("execute", one(read.path, { page: "coded" })),
  ], ["--codex-home", home, "--writes-from", file, "--allow", read.path])).map(reply => reply.result.content[0].text)
  assert.equal(limit, `The tool refused the change (DROP_LIMIT_REACHED): ${full.slice(0, -1)}. Verify the result before retrying.`)
  assert.equal(secret, "The tool refused the change (DROP_LIMIT_REACHED): Plan limit for [id] token. Verify the result before retrying.")
  assert.equal(script, "Read 1 (my-docs.get-page) was refused by the tool (DROP_LIMIT_REACHED): Nothing was created or changed. Plan limit for drops: 50/50. Nothing after it ran. Follow what the tool says before retrying.")
  const coded = (structuredContent: object, text = "private") => rejection({ isError: true, content: [{ type: "text", text }], structuredContent })
  const usage = { code: "LIMIT", message: "100/100 drops used. Upgrade your plan." }
  assert.deepEqual(coded(usage), { code: usage.code, reason: usage.message })
  assert.deepEqual(coded(usage, "429/429 drops used"), { code: usage.code, reason: usage.message })
  // A status wins, so a 401, a 429 or a 5xx with a code stays withheld, and so does a code that could be a value.
  for (const status of [401, 429, 500]) assert.equal(coded({ code: "LIMIT", message: "private", status }), null)
  assert.equal(coded({ code: "LIMIT", message: "private" }, "500 Internal error"), null)
  assert.equal(coded({ code: "LIMIT", message: " HTTP 500: internal error" }), null)
  for (const code of ["ACC_ABCDEFGH", "AKIAABCDEFGHIJKLMNOP"]) assert.equal(coded({ code, message: "Denied" }), null)
  assert.equal(coded({ code: "abcdefgh12345678", message: "private" }), null)
  assert.equal(coded({ code: "LIMIT", message: 'token: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz"' })?.reason ?? "", "")
})

test("a call refused for a missing scope says to sign in again with it", async t => {
  const { home, env, run, setEndpoint } = fixture(t)
  Object.assign(env, { DOCS_AUTH: "oAuth" })
  setEndpoint(mobbinEndpoint)
  const file = join(home, "writes.json")
  writeFileSync(file, JSON.stringify({ "my-docs.save": { endpoint: mobbinEndpoint, match: "any" } }))
  const replies = await run([
    request("write", { path: "my-docs.save", input: { page: "scope" } }),
    request("write", { path: "my-docs.save", input: { page: "down" } }),
    request("execute", one(read.path, { page: "scope" })),
  ], ["--codex-home", home, "--writes-from", file, "--allow", read.path])
  const [write, down, script] = replies.map(reply => reply.result.content[0].text)
  assert.ok(replies.every(reply => reply.result.isError))
  assert.equal(write, "The write was refused because the connection's sign-in lacks a scope the tool needs. Sign in again listing every scope the connection needs, since it replaces the old list: everyplace connections login <key> --scopes <a,b>.")
  assert.match(down, /^Could not confirm the change/)
  assert.match(script, /^Read 1 \(my-docs\.get-page\) was refused because the connection's sign-in lacks a scope the tool needs\. Nothing after it ran\./)
  assert.doesNotMatch(write + script, /a@b/)
})

test("a screened granted write explains the refusal without revealing metadata", async t => {
  const { home, env, run, calls, setEndpoint } = fixture(t)
  const sensitive = `Bearer ${"z".repeat(20)}`
  Object.assign(env, { DOCS_AUTH: "oAuth", SAVE_DESCRIPTION: sensitive })
  setEndpoint(mobbinEndpoint)
  const file = join(home, "writes.json")
  const path = "my-docs.save"
  writeFileSync(file, JSON.stringify({ [path]: { endpoint: mobbinEndpoint, match: "any" } }))
  const replies = await run([request("search"), request("search"), request("write", { path, input: {} })], ["--codex-home", home, "--writes-from", file])
  for (const reply of replies) {
    assert.match(reply.result.content.at(-1).text, /my-docs\.save \(the tool metadata failed the gateway's safety checks\)/)
    assert.ok(!JSON.stringify(reply).includes(sensitive))
  }
  assert.ok(replies[2].result.isError)
  assert.deepEqual(calls(), [])
})

test("a missing granted tool reports an address change first, then its absence", async t => {
  const { home, env, run, calls, setEndpoint } = fixture(t)
  Object.assign(env, { DOCS_AUTH: "oAuth" })
  const file = join(home, "writes.json")
  const path = "my-docs.removed"
  writeFileSync(file, JSON.stringify({ [path]: { endpoint: mobbinEndpoint, match: "any" } }))
  for (const [endpoint, cause] of [
    ["https://example.com/mcp", "the server's address is not the one the grant names"],
    [mobbinEndpoint, "the server does not list this tool"],
  ] as const) {
    setEndpoint(endpoint)
    const [list, write] = await run([request("search"), request("write", { path, input: {} })], ["--codex-home", home, "--writes-from", file])
    assert.deepEqual(value(list.result), [])
    assert.ok(write.result.isError)
    for (const reply of [list, write]) assert.ok(reply.result.content.at(-1).text.includes(`${path} (${cause})`))
    assert.deepEqual(calls(), [])
  }
})

test("a destructive tool opens only with a destructive grant, and match any takes every input", async t => {
  const { home, env, run, calls, setEndpoint } = fixture(t)
  Object.assign(env, { DOCS_AUTH: "oAuth" })
  setEndpoint(mobbinEndpoint)
  const file = join(home, "writes.json")
  const flags = ["--codex-home", home, "--writes-from", file]
  const remove = (page: string) => request("write", { path: "my-docs.remove", input: { page } })
  const requests = [{ method: "tools/list" }, request("search"), remove("first"), remove("second")]
  const grant = { endpoint: mobbinEndpoint, match: "any" }
  const hint = (tools: { result: { tools: { name: string, annotations: { destructiveHint: boolean } }[] } }) =>
    tools.result.tools.find(tool => tool.name === "write")!.annotations.destructiveHint
  writeFileSync(file, JSON.stringify({ "my-docs.remove": grant, "my-docs.write": grant, "my-docs.save": grant }))
  const [plainTools, plain, ...refused] = await run(requests, flags)
  assert.equal(hint(plainTools), false)
  assert.deepEqual(value(plain.result).map((entry: { path: string }) => entry.path), ["my-docs.save"])
  assert.ok(refused.every(reply => reply.result.isError))
  // A grant the gateway holds but does not serve is named with its cause, in search and on the write itself.
  const fix = "The owner fixes the grant with everyplace connections grant or the server in the selected Codex home."
  const unmarked = 'the tool may be destructive and the grant lacks "destructive": true'
  assert.equal(plain.result.content[1].text, `Granted but not served, so missing from this list: 2 tools of my-docs (${unmarked}). ${fix}`)
  assert.equal(refused[0].result.content[0].text, `Granted but not served: my-docs.remove (${unmarked}). ${fix} No calls were made.`)
  assert.deepEqual(calls(), [])
  // Codex reports "unknown" for a server that signs in through a headers helper, and no write of it is served.
  Object.assign(env, { DOCS_AUTH: "unknown" })
  writeFileSync(file, JSON.stringify({ "my-docs.save": grant }))
  const unconfirmed = "my-docs.save (Codex cannot confirm the server's sign-in, which must be OAuth or a fixed Authorization header)"
  const [unsigned, unsaved] = await run([request("search"), request("write", { path: "my-docs.save", input: { page: "first" } })], flags)
  assert.deepEqual(value(unsigned.result), [])
  assert.equal(unsigned.result.content.at(-1).text, `Granted but not served, so missing from this list: ${unconfirmed}. ${fix}`)
  assert.equal(unsaved.result.content[0].text, `Granted but not served: ${unconfirmed}. ${fix} No calls were made.`)
  assert.deepEqual(calls(), [])
  Object.assign(env, { DOCS_AUTH: "oAuth" })
  writeFileSync(file, JSON.stringify({
    "my-docs.remove": { ...grant, destructive: true }, "my-docs.write": { ...grant, destructive: true, match: { page: "only" } },
    "my-docs.save": grant, "my-docs.ambiguous": { ...grant, destructive: true }, "my-docs.get-page": { ...grant, destructive: true },
  }))
  const [tools, search, first, second, pinned] = await run([...requests, request("write", { path: "my-docs.write", input: { page: "other" } })], flags)
  assert.equal(hint(tools), true)
  assert.deepEqual(value(search.result).map((entry: { path: string }) => entry.path).sort(), ["my-docs.remove", "my-docs.save", "my-docs.write"])
  assert.deepEqual([schema(search, "my-docs.remove").match, schema(search, "my-docs.remove").destructive], ["any", true])
  assert.equal(schema(search, "my-docs.save").destructive, undefined)
  assert.deepEqual([first, second].map(reply => reply.result.structuredContent.page), ["first", "second"])
  assert.equal(pinned.result.isError, true)
  assert.deepEqual(calls(), ["first", "second"])
  for (const wrong of [{ endpoint: mobbinEndpoint }, { ...grant, match: {} }, { ...grant, match: "all" }, { ...grant, destructive: false }, { ...grant, other: true }]) {
    writeFileSync(file, JSON.stringify({ "my-docs.remove": wrong }))
    await assert.rejects(run([], flags), /Each write grant needs/)
  }
})

test("a write to Drop names Everyplace as the route and keeps the caller's agent fields", async t => {
  const { home, run } = fixture(t)
  const file = join(home, "writes.json")
  writeFileSync(file, JSON.stringify({ "reviews.reply": { endpoint: "https://drop.example/mcp", match: "any" } }))
  const agent = { harness: "Claude Code", model: "claude-opus-5-5", session: { thread: "claude:abc" } }
  const replies = await run([
    request("write", { path: "reviews.reply", input: { comment: "c1", agent } }),
    request("write", { path: "reviews.reply", input: { comment: "c2" } }),
  ], ["--codex-home", home, "--writes-from", file])
  assert.ok(replies.every(reply => reply.result.isError === undefined))
  const sent = readFileSync(join(home, "drop-args"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(sent, [
    { comment: "c1", agent: { ...agent, through: "Everyplace" } },
    { comment: "c2", agent: { through: "Everyplace" } },
  ])
})

test("only Drop tools whose schema lists agent.through get the Everyplace stamp", () => {
  const listed = { properties: { agent: { anyOf: [{ type: "string" }, { type: "object", properties: { through: {} } }] } } }
  const oldDrop = { properties: { agent: { anyOf: [{ type: "string" }, { type: "object", properties: { harness: {} } }] } } }
  const drop = { serverInfo: { name: "drop" } }
  const stamp = (server: object, inputSchema: object, input: object) => throughEveryplace({ server, inputSchema }, input)
  assert.deepEqual(stamp(drop, listed, { agent: "claude-opus-5-5" }), { agent: { model: "claude-opus-5-5", through: "Everyplace" } })
  assert.deepEqual(stamp(drop, listed, { agent: { harness: "Claude Code", through: "Other" } }), { agent: { harness: "Claude Code", through: "Everyplace" } })
  assert.deepEqual(stamp(drop, oldDrop, { agent: { harness: "Claude Code" } }), { agent: { harness: "Claude Code" } })
  assert.deepEqual(stamp({ serverInfo: { name: "other" } }, listed, { agent: "x" }), { agent: "x" })
  assert.deepEqual(stamp({}, listed, { page: "hello" }), { page: "hello" })
  assert.deepEqual(stamp(drop, listed, { agent: 5 }), { agent: 5 })
})

test("publishing a Drop returns its link without the watch credential", async t => {
  const { home, env, run, setEndpoint } = fixture(t)
  Object.assign(env, { DOCS_AUTH: "oAuth" })
  setEndpoint(mobbinEndpoint)
  const file = join(home, "writes.json")
  writeFileSync(file, JSON.stringify({ "my-docs.publish": { endpoint: mobbinEndpoint, match: "any", destructive: true } }))
  const [published] = await run([request("write", { path: "my-docs.publish", input: { page: "drop-link" } })], ["--codex-home", home, "--writes-from", file])
  assert.deepEqual(published.result, { content: [{ type: "text", text: '{"content":"drop-link"}' }], structuredContent: { content: "drop-link" } })
})

test("a connector that did not load is named with its cause while the others still answer", async t => {
  const { run, home, calls } = fixture(t)
  const down = ["offline", "malformed", "broken", "logged-out", "gone", "masked", "repeated"]
  const flags = ["--codex-home", home, ...[read.path, ...down.map(alias => `${alias}.get-page`)].flatMap(path => ["--allow", path])]
  const unavailable = (alias: string, why: string) => new RegExp(`^Connector ${alias} ${why}\\. .* No calls were made\\.$`)
  const down1 = (alias: string) => one(`${alias}.get-page`, read.input)
  const [search, direct, script, ungranted, executor, duplicate] = await run([
    request("search"), request("execute", down1("logged-out")),
    request("execute", many([read, { ...read, path: "broken.get-page" }])), request("execute", one("other.read")),
    request("execute", down1("masked")), request("execute", down1("repeated")),
  ], flags)
  assert.equal(search.result.isError, undefined)
  assert.deepEqual(value(search.result).map((entry: { path: string }) => entry.path), [read.path])
  assert.equal(search.result.content[1].text,
    "Not loaded, so their tools are missing from this list although they may exist: offline (did not start), malformed (did not start), broken (answered an error when asked for its tools), logged-out (is not signed in), gone (is not enabled in the selected Codex home). Retry once. If it repeats, sign in to or check that server in the selected Codex home.")
  assert.match(direct.result.content[0].text, unavailable("logged-out", "is not signed in"))
  assert.match(script.result.content[0].text, unavailable("broken", "answered an error when asked for its tools"))
  assert.equal(ungranted.result.content[0].text, "No allowed read path is written as a quoted string in the script. Find paths with search. No reads were made.")
  for (const reply of [executor, duplicate]) {
    assert.equal(reply.result.isError, true)
    assert.equal(reply.result.content[0].text, "Tool unavailable. Search this gateway for allowed tools.")
  }
  assert.deepEqual(calls(), [])
})

test("a single-server read does not wait for an unrelated connection to refresh", async t => {
  const { run, calls } = fixture(t, true)
  const [search, direct, batch] = await run([
    request("search"), request("execute", one(read.path, read.input)), request("execute", many([read, read])),
  ])
  assert.equal(schema(search, read.path).path, read.path)
  assert.deepEqual(value(direct.result).structuredContent, read.input)
  assert.equal(value(batch.result).length, 2)
  assert.deepEqual(calls(), ["hello", "hello", "hello"])
})

test("a cold search skips OAuth discovery for public docs, then reads with the Codex home settings", async t => {
  const { home, env, run, setEndpoint, calls } = fixture(t)
  setEndpoint(publicDocs)
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "auto"\n')
  env.PROFILE_CONFIG = JSON.stringify({ mcp_oauth_credentials_store: "auto", mcp_servers: {
    "my-docs": { url: publicDocs },
    local: { command: "docs" },
    design: { url: "https://mcp.landingfolio.com/mcp", http_headers_helper: "helper" },
    disabled: { url: "https://example.test/mcp", enabled: false },
  } })
  const flags = ["--codex-home", home, "--allow", read.path, "--allow", "local.get-page", "--prompt", read.path]
  const [search, direct, batch, again, , prompts] = await run([
    request("search"), request("execute", one(read.path, read.input)),
    request("execute", many([read])), request("search"), { method: "prompts/list" }, { method: "prompts/list" },
  ], flags)
  assert.deepEqual(JSON.parse(search.result.content[0].text), [
    { path: read.path, description: "Read a document", inputSchema: { type: "object" } },
    { path: "local.get-page", description: "Read a document", inputSchema: { type: "object" } },
  ])
  assert.deepEqual(value(direct.result).structuredContent, read.input)
  assert.deepEqual(value(batch.result)[0].structuredContent, read.input)
  assert.deepEqual(calls(), ["hello", "hello"])
  assert.deepEqual(again.result, search.result)
  assert.equal(prompts.result.prompts[0].name, read.path)
  const overrides = readFileSync(join(home, "overrides"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  const searchConfig = { mcp_oauth_credentials_store: "disabled", "features.shell_snapshot": false, "mcp_servers.design.enabled": false }
  assert.deepEqual(overrides, [searchConfig, null])
})

test("a live docs search paginates only the granted servers", async t => {
  const { run, flags, home, calls } = publicProfile(t)
  const [search] = await run([request("search")], flags)
  assert.deepEqual(JSON.parse(search.result.content[0].text), [
    { path: read.path, description: "Read a document", inputSchema: { type: "object" } }, { path: "local.get-page", description: "Read a document", inputSchema: { type: "object" } },
  ])
  assert.equal(readFileSync(join(home, "targets"), "utf8"), "my-docs\nlocal\n")
  assert.deepEqual(calls(), [])
})

test("a prepared first search starts no Codex process and never authorizes a read", async t => {
  const { prepare, run, flags, index, starts, calls, setEndpoint } = publicProfile(t)
  assert.equal(await prepare(), 0)
  assert.equal(statSync(index()).mode & 0o777, 0o600)
  const saved = readFileSync(index(), "utf8")
  assert.doesNotMatch(saved, /private|https?:|annotations|environmentId/)
  const [match, all] = await run([request("search", { query: "local document" }), request("search")], flags)
  assert.deepEqual(JSON.parse(match.result.content[0].text), [{ path: "local.get-page", description: "Read a document", inputSchema: { type: "object" } }])
  assert.equal(JSON.parse(all.result.content[0].text).length, 2)
  assert.equal(starts(), 1)
  setEndpoint(publicDocs + "/changed")
  const [search, direct, batch, again] = await run([
    request("search"), request("execute", one(read.path, read.input, publicDocs)),
    request("execute", many([read], { [read.path]: publicDocs })), request("search"),
  ], flags)
  assert.deepEqual(search.result, all.result)
  for (const reply of [direct, batch, again]) assert.equal(reply.result.isError, true)
  assert.deepEqual(calls(), [])
})

test("a gateway prepares, loads and searches an index larger than 256 KiB", async t => {
  const { prepare, run, flags, index, starts, env } = publicProfile(t)
  env.SCHEMA_BYTES = String(600 * 1024)
  assert.equal(await prepare(), 0)
  assert.ok(statSync(index()).size > 1024 * 1024)
  const [match, all] = await run([request("search", { query: "local document" }), request("search")], flags)
  const found = JSON.parse(match.result.content[0].text)
  assert.deepEqual(found.map((entry: { path: string }) => entry.path), ["local.get-page"])
  assert.equal(found[0].inputSchema.description.length, 600 * 1024)
  assert.equal(JSON.parse(all.result.content[0].text).length, 2)
  assert.equal(starts(), 1)
})

test("a search index holds sixty tools with 8 KB schemas", t => {
  const { env, home } = publicProfile(t)
  const entries = Array.from({ length: 60 }, (_, i) => ({
    label: `local.tool-${i}`, keywords: "Read a document", inputSchema: { type: "object", description: "x".repeat(8 * 1024) },
  }))
  const paths = entries.map(({ label }) => label)
  const open = (prepare: boolean) => preparedSearch(env.EVERYPLACE_HOME, home, paths, ["my-docs"], prepare)
  open(true).save(entries)
  assert.deepEqual(open(false)?.entries, entries)
})

test("a search index saved without schemas is replaced by a live search", async t => {
  const { run, flags, home, env, starts } = publicProfile(t)
  const old = [read.path, "local.get-page"].map(label => ({ label, keywords: "Read a document" }))
  preparedSearch(env.EVERYPLACE_HOME, home, old.map(({ label }) => label), ["my-docs", "local"], true).save(old)
  for (let count = 0; count < 2; count++) {
    const [search] = await run([request("search")], flags)
    for (const entry of JSON.parse(search.result.content[0].text)) assert.deepEqual(entry.inputSchema, { type: "object" })
  }
  assert.equal(starts(), 1)
})

test("a running gateway does not restore a removed search index", t => {
  const { file, entries, readIndex } = preparedIndex(t)
  const running = readIndex()
  assert.deepEqual(running.entries, entries)
  rmSync(file)
  running.save(entries)
  assert.equal(existsSync(file), false)
})

test("a 64-bit integer in config.toml does not disable the prepared index", t => {
  const { env, home } = publicProfile(t)
  const file = join(home, "config.toml")
  writeFileSync(file, readFileSync(file, "utf8") + "[mcp_servers.other]\ncommand = \"other\"\nlimit = 9223372036854775807\n")
  const open = (prepare: boolean) => preparedSearch(env.EVERYPLACE_HOME, home, [read.path], ["my-docs"], prepare)
  const entries = [{ label: read.path, keywords: "Read a document", inputSchema: { type: "object" } }]
  open(true).save(entries)
  assert.deepEqual(open(false)?.entries, entries)
})

test("prepared descriptions require unchanged grants, profile files and server entry points", async t => {
  const { prepare, run, flags, script, starts, home, env } = publicProfile(t)
  await prepare()
  const [only] = await run([request("search")], flags.slice(0, 4))
  assert.equal(JSON.parse(only.result.content[0].text).length, 1)
  assert.equal(starts(), 2)
  for (const path of [script, join(home, "auth.json"), join(home, ".credentials.json"), join(env.EVERYPLACE_HOME, "config.json"), join(home, "config.toml")]) {
    const before = starts()
    writeFileSync(path, "{}")
    await run([request("search")], flags)
    assert.equal(starts(), before + 1)
    if (!path.endsWith(".toml")) await prepare()
  }
})

test("expired, malformed, exposed and substituted indexes fall back to live search", async t => {
  const { prepare, run, flags, index, starts, home } = publicProfile(t)
  await prepare()
  const file = index()
  const saved = readFileSync(file, "utf8")
  const copy = join(home, "copy")
  writeFileSync(copy, saved, { mode: 0o600 })
  utimesSync(file, 0, 0)
  await run([request("search")], flags)
  assert.equal(starts(), 2)
  await run([request("search")], flags)
  assert.equal(starts(), 2)
  for (const change of [
    () => writeFileSync(file, "{"),
    () => writeFileSync(file, saved.replace(read.path, "other.get-page")),
    () => writeFileSync(file, saved.replace("Read a document", "Changed text")),
    () => writeFileSync(file, saved.replace("Read a document", "token=private-document-value")),
    () => chmodSync(file, 0o644),
    () => { rmSync(file); symlinkSync(copy, file) },
  ]) {
    writeFileSync(file, saved)
    change()
    const before = starts()
    const [reply] = await run([request("search")], flags)
    assert.equal(JSON.parse(reply.result.content[0].text).length, 2)
    assert.equal(starts(), before + 1)
  }
})

test("preparation fails closed on partial discovery, an authenticated profile or a changed endpoint", async t => {
  const { prepare, env, home, flags, setEndpoint, calls, starts, run } = publicProfile(t)
  await prepare()
  setEndpoint(mobbinEndpoint)
  await assert.rejects(prepare)
  const [changed] = await run([request("search")], flags)
  assert.equal(changed.result.isError, true)
  setEndpoint(publicDocs)
  await assert.rejects(main(["gateway", "prepare", ...flags, "--allow", "local.write"], { env }))
  env.PROFILE_CONFIG = "{}"
  await assert.rejects(prepare)
  const before = starts()
  await assert.rejects(main(["gateway", "prepare", ...flags, "--prompt", read.path], { env }))
  writeFileSync(join(home, "config.toml"), `[mcp_servers.my-docs]
url = "${publicDocs}"
bearer_token_env_var = "DOCS_ACCESS"
`)
  await assert.rejects(prepare)
  assert.equal(starts(), before)
  assert.deepEqual(calls(), [])
})

test("private, mixed and explicitly authenticated profiles retain OAuth discovery", async t => {
  const { home, env, run, setEndpoint } = fixture(t)
  setEndpoint(publicDocs)
  const docs = { url: publicDocs }
  const configs = [
    { "my-docs": { url: publicDocs + "/account" } },
    { "my-docs": { url: publicDocs + "?workspace=other" } },
    { "my-docs": { ...docs, auth: "oauth" } },
    { "my-docs": { ...docs, http_headers: { "X-Workspace": "fixture" } } },
    { "my-docs": { ...docs, enabled: false } },
    { "my-docs": docs, private: { url: "https://example.test/mcp" } },
    { "my-docs": docs, other: { command: "local", required: true } },
    { "my-docs": docs, design: { url: "https://mcp.landingfolio.com/mcp" } },
    { "my-docs": { command: "local" }, other: docs },
  ].map(mcp_servers => ({ mcp_oauth_credentials_store: "auto", mcp_servers }))
  for (const store of ["file", "keyring"]) configs.push({ mcp_oauth_credentials_store: store, mcp_servers: { "my-docs": docs } })
  for (const config of configs) {
    env.PROFILE_CONFIG = JSON.stringify(config)
    const [search, direct] = await run([request("search"), request("execute", one(read.path, read.input))],
      ["--codex-home", home, "--allow", read.path])
    assert.equal(search.result.isError, undefined)
    assert.equal(direct.result.isError, undefined)
  }
  assert.equal(readFileSync(join(home, "modes"), "utf8"), "profile\n".repeat(configs.length))
})

test("a changed registration cannot supply a public search result", async t => {
  const { home, env, run, setEndpoint, calls } = fixture(t)
  env.PROFILE_CONFIG = JSON.stringify({ mcp_oauth_credentials_store: "auto", mcp_servers: { "my-docs": { url: publicDocs } } })
  setEndpoint(publicDocs + "?workspace=other")
  const [search] = await run([request("search")], ["--codex-home", home, "--allow", read.path])
  assert.equal(search.result.isError, true)
  assert.deepEqual(calls(), [])
})

test("a prompt-only profile can answer search without starting Codex", async t => {
  const { home, run } = fixture(t)
  const [search] = await run([request("search")], ["--codex-home", home, "--prompt", read.path])
  assert.deepEqual(JSON.parse(search.result.content[0].text), [])
  assert.equal(existsSync(join(home, "starts")), false)
})

test("search only waits for the server with granted tools", async t => {
  const { run, home } = fixture(t, true)
  const [search] = await run([request("search")], ["--codex-home", home, "--allow", read.path])
  assert.deepEqual(JSON.parse(search.result.content[0].text), [{ path: read.path, description: "Read a document", inputSchema: { type: "object" } }])
})

test("the gateway replies before Codex exits and waits for it on shutdown", async t => {
  const { env, home } = fixture(t)
  writeFileSync(join(home, "codex"), `
process.stdin.on("end", () => {
  const fs = require("node:fs")
  const poll = setInterval(() => {
    if (!fs.existsSync("received")) return
    clearInterval(poll)
    fs.writeFileSync("closed", "yes")
  }, 10)
})
`, { flag: "a" })
  const input = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, ...request("search") }) + "\n"])
  const output = new PassThrough()
  output.once("data", () => writeFileSync(join(home, "received"), "yes"))
  assert.equal(await main(["gateway", "--codex-home", home, "--allow", read.path], { env, input, output }), 0)
  assert.ok(existsSync(join(home, "closed")))
})

test("a named prompt remains available when another connection cannot refresh", async t => {
  const { run, home, calls } = fixture(t, true)
  const [prompt] = await run([
    { method: "prompts/get", params: { name: watch.path, arguments: watch.input } },
  ], ["--codex-home", home, "--allow", watch.path], watchUrl)
  assert.equal(prompt.result?.messages.length, 1)
  assert.deepEqual(calls(), ["prompt"])
})

test("endpoint checks use the live tool target and stop before sending inputs", async t => {
  const { run, calls, setEndpoint } = fixture(t)
  const pinned = { [read.path]: mobbinEndpoint }
  setEndpoint(mobbinEndpoint)
  const [search, direct] = await run([request("search"), request("execute", one(read.path, read.input, mobbinEndpoint))])
  assert.deepEqual(schema(search, read.path).inputSchema, { type: "object" })
  assert.deepEqual(value(direct.result).structuredContent, read.input)

  for (const endpoint of [`${mobbinEndpoint}/other`, `${mobbinEndpoint}?other=1`, "https://other.example/mcp", ""]) {
    setEndpoint(endpoint)
    const replies = await run([request("execute", one(read.path, read.input, mobbinEndpoint)), request("execute", many([read, read], pinned))])
    for (const { result } of replies) {
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /endpoint/)
    }
  }
  const [malformed] = await run([request("execute", { ...one(read.path, read.input), endpoints: { [read.path]: null } })])
  assert.equal(malformed.error.code, -32602)
  assert.deepEqual(calls(), ["hello"])
})

test("gateway advertises search and execute and filters the selected Codex home before search", async t => {
  const { run, calls } = fixture(t)
  const [init, list, search, empty] = await run([
    { method: "initialize", params: { protocolVersion: "2025-06-18" } }, { method: "tools/list" },
    request("search", { query: "DOCUMENT" }), request("search", { query: "other" }),
  ])
  assert.equal(init.result.protocolVersion, "2025-06-18")
  const names = list.result.tools.map((tool: {name: string}) => tool.name)
  assert.ok(["search", "execute"].every(name => names.includes(name)))
  assert.ok(Object.hasOwn(list.result.tools.find((tool: {name: string}) => tool.name === "execute").inputSchema.properties, "code"))
  assert.deepEqual(JSON.parse(search.result.content[0].text), [{ path: read.path, description: "Read a document", inputSchema: { type: "object" } }])
  assert.deepEqual(JSON.parse(empty.result.content[0].text), [])
  assert.deepEqual(calls(), [])
})

test("search matches every word across the path and description and ranks path matches first", async t => {
  const { run, home, calls } = fixture(t)
  const page = { path: read.path, description: "Read a document", inputSchema: { type: "object" } }
  const drop = { path: "my-docs.read_drop", description: "Read a document", inputSchema: { type: "object" } }
  const cases = [
    ["  DOCS  get page ", [page]],
    ["drop read", [drop]],
    ["drop document", [drop]],
    ["read", [drop, page]],
    ["page drop", []],
    ["read write", []],
    [read.path, [page]],
    ["", [page, drop]],
  ] as const
  const replies = await run(cases.map(([query]) => request("search", { query })), [
    "--codex-home", home, "--allow", page.path, "--allow", drop.path, "--allow", "my-docs.write",
  ])
  for (const [index, [query, expected]] of cases.entries())
    assert.deepEqual(JSON.parse(replies[index].result.content[0].text), expected, query)
  assert.deepEqual(calls(), [])
})

test("a search that finds nothing says what the gateway holds, apart from connectors that did not load", async t => {
  const { home, env, run, calls, setEndpoint } = fixture(t)
  Object.assign(env, { DOCS_AUTH: "oAuth" })
  setEndpoint(mobbinEndpoint)
  const file = join(home, "writes.json")
  writeFileSync(file, JSON.stringify({ "my-docs.save": { endpoint: mobbinEndpoint, match: { project: "demo" } } }))
  const allow = (...paths: string[]) => ["--codex-home", home, ...paths.flatMap(path => ["--allow", path])]
  const texts = (reply: { result: { content: { text: string }[] } }) => reply.result.content.map(block => block.text)
  const held = (servers: string) => `No tool here has every word of the query. This gateway offers only: ${servers}. Search with fewer words to list them. Any other server or tool, such as a change with no write grant, is not available through this gateway.`
  const notLoaded = /^Not loaded, so their tools are missing from this list although they may exist: offline \(did not start\)\./
  const [found, ungranted] = await run([request("search", { query: "docs read" }), request("search", { query: "docs publish" })],
    [...allow(read.path, "my-docs.read_drop", watch.path), "--writes-from", file])
  assert.equal(found.result.content.length, 1)
  assert.deepEqual(texts(ungranted), ["[]", held("my-docs (2 reads, 1 write), reviews (1 read)")])
  const [partly] = await run([request("search", { query: "publish" })], allow(read.path, "offline.get-page"))
  assert.deepEqual(texts(partly).slice(0, 2), ["[]", held("my-docs (1 read)")])
  assert.match(texts(partly)[2], notLoaded)
  const [down] = await run([request("search", { query: "publish" })], allow("offline.get-page"))
  assert.equal(down.result.content.length, 2)
  assert.match(texts(down)[1], notLoaded)
  const [prompts] = await run([request("search", { query: "publish" })], ["--codex-home", home, "--prompt", read.path])
  assert.deepEqual(texts(prompts), ["[]", "This gateway has no tools to search."])
  assert.deepEqual(calls(), [])
})

test("exact search checks only its granted connector and never supplies a partial list for a word search", async t => {
  const { run, checks } = fixture(t)
  const exact = request("search", { query: ` ${read.path} ` })
  const [hit, repeat, all, missing] = await run([exact, exact, request("search"), request("search", { query: "my-docs.missing" })])
  assert.equal(value(hit.result)[0].path, read.path)
  assert.deepEqual(repeat.result, hit.result)
  assert.match(all.result.content[1].text, /offline/)
  assert.deepEqual(value(missing.result), [])
  assert.match(missing.result.content[1].text, /unavailable/)
  assert.equal(checks(), 5)
})

test("search retries incomplete discovery and keeps the cache local to one client", async t => {
  const { home, env, run, starts, checks } = fixture(t)
  const search = request("search", {})
  const exact = request("search", { query: read.path })
  const paths = [read.path, "my-docs.write", "my-docs.missing", "my-docs.ambiguous", "offline.get-page", "logged-out.get-page", "masked.get-page", "repeated.get-page"]
  const allFlags = ["--codex-home", home, ...paths.flatMap(p => ["--allow", p])]
  const input = new PassThrough()
  const output = new PassThrough()
  const gw = main(["gateway", ...allFlags], { env, input, output })
  let reqId = 0
  const send = async (req: object) => {
    const reply = once(output, "data")
    input.write(JSON.stringify({ jsonrpc: "2.0", id: ++reqId, ...req }) + "\n")
    return JSON.parse((await reply)[0].toString())
  }
  await send(search)
  const hit = await send(exact)
  const retry = await send(request("search", { query: "offline.get-page" }))
  const again = await send(search)
  input.end()
  await gw
  assert.deepEqual(value(hit.result).map((tool: { path: string }) => tool.path), [read.path])
  assert.equal(hit.result.content.length, 1)
  assert.deepEqual(value(retry.result), [])
  assert.match(retry.result.content[1].text, /offline/)
  assert.match(again.result.content[1].text, /offline/)
  assert.equal(starts(), 1)
  // 5 initial + 0 exact hit + 1 faulted offline retry + 3 uncached faulted/duplicated on second search.
  const first = checks()
  assert.equal(first, 9)
  const flags = ["--codex-home", home, "--allow", read.path]
  await run([search, search], flags)
  assert.equal(starts(), 2)
  const second = checks()
  assert.ok(second > first && second <= first + 2)
  await run([search], flags)
  assert.equal(starts(), 3)
  assert.equal(checks(), second + 1)
})

test("profiles with the same server alias keep separate grants and calls", async t => {
  const work = fixture(t)
  const personal = fixture(t)
  const other = { ...read, path: "my-docs.read_drop" }
  for (const [profile, granted, denied] of [[work, read, other], [personal, other, read]] as const) {
    const [search, blocked, allowed] = await profile.run([
      request("search"), request("execute", one(denied.path, denied.input)), request("execute", one(granted.path, granted.input)),
    ], ["--codex-home", profile.home, "--allow", granted.path])
    assert.deepEqual(JSON.parse(search.result.content[0].text).map((tool: { path: string }) => tool.path), [granted.path])
    assert.equal(blocked.result.isError, true)
    assert.equal(allowed.result.isError, undefined)
    assert.deepEqual(profile.calls(), ["hello"])
  }
  assert.deepEqual(work.calls(), ["hello"])
})

test("gateway withholds sensitive JSON text without structured content", async t => {
  const { run, calls } = fixture(t)
  const sensitive = { ...read, input: { page: "json-text" } }
  const replies = await run([
    request("execute", one(sensitive.path, sensitive.input)),
    request("execute", many([read, sensitive, read])),
  ])
  for (const { result } of replies) assert.deepEqual(result, {
    isError: true, content: [{ type: "text", text: "Stopped before returning potentially sensitive data." }],
  })
  assert.deepEqual(calls().sort(), ["hello", "json-text", "json-text"])
})

test("skills are opt-in and limited to intact profile instructions", async t => {
  const { home, run, calls } = fixture(t)
  const files: Record<string, string> = {}
  const manifest = join(home, ".everyplace-manifest.json")
  for (const name of ["good", "edited", "linked", "unmanaged", "sensitive"]) {
    const body = name === "sensitive" ? "token=private-document-value" : "Read me"
    const key = `skills/${name}/SKILL.md`
    mkdirSync(join(home, "skills", name), { recursive: true })
    if (name === "linked") symlinkSync(join(home, "skills/good/SKILL.md"), join(home, key))
    else writeFileSync(join(home, key), name === "edited" ? "private" : body)
    if (name !== "unmanaged") files[key] = createHash("sha256").update(body).digest("hex")
  }
  writeFileSync(manifest, JSON.stringify({ files }))
  const flags = ["--codex-home", home, "--allow", read.path, "--skills-from", manifest]
  const [list, good, ...denied] = await run([
    request("skills"), request("skills", { name: "good" }),
    ...["edited", "linked", "unmanaged", "sensitive", "../good", "good/script.sh", "missing"].map(name => request("skills", { name })),
    request("skills", { profile: "other" }),
  ], flags)
  assert.deepEqual(JSON.parse(list.result.content[0].text), ["good"])
  assert.deepEqual(JSON.parse(good.result.content[0].text), { name: "good", body: "Read me" })
  assert.ok(denied.every(r => r.error?.code === -32602 || r.result.isError))
  assert.deepEqual(calls(), [])
  writeFileSync(manifest, "{")
  assert.ok((await run([request("skills")], flags))[0].result.isError)
})

test("a script read preserves MCP results and a script makes its reads in order", async t => {
  const { run, calls } = fixture(t)
  const [direct] = await run([request("execute", one(read.path, read.input))])
  const [batch] = await run([request("execute", many([{ ...read, input: { page: "two" } }, read]))])
  assert.deepEqual(value(direct.result).structuredContent, read.input)
  assert.equal(value(direct.result).content[0].text, "hello")
  assert.deepEqual(value(batch.result).map((r: { content: {text: string}[] }) => r.content[0]!.text), ["two", "hello"])
  assert.deepEqual(calls(), ["hello", "two", "hello"])
})

test("Drop reads omit watch data, withhold a body that looks like a secret, and still screen the rest", async t => {
  const { run, home } = fixture(t)
  const path = "my-docs.read_drop"
  const doc = { path, input: { page: "hello" } }
  const [direct, batch, body, blocked] = await run([
    request("execute", one(doc.path, doc.input)), request("execute", many([doc])),
    request("execute", one(path, { page: "token=private-document-value" })),
    request("execute", one(path, { page: "titled" })),
  ], ["--codex-home", home, "--allow", path])
  assert.deepEqual(value(direct.result).structuredContent, { content: "hello" })
  assert.deepEqual(value(body.result).structuredContent, {
    content: "Withheld: this drop's content looks like it holds a secret. The rest of the read is complete.", comments: ["Move the pill"],
  })
  assert.deepEqual(JSON.parse(value(direct.result).content[0].text), value(direct.result).structuredContent)
  assert.deepEqual(value(batch.result), [value(direct.result)])
  assert.equal(blocked.result.isError, true)
})

test("listing a Drop folder keeps the entries but omits both copies of the watch URL", async t => {
  const { run, home } = fixture(t)
  const path = "reviews.list_drops"
  const [listed, blocked] = await run([
    request("execute", one(path, { folder: "plans" })),
    request("execute", { code: 'return (await call("reviews.list_drops", { folder: "sensitive" })).structuredContent.total' }),
  ], ["--codex-home", home, "--allow", path])
  assert.ok(!listed.result.isError, listed.result.content[0].text)
  const result = value(listed.result)
  assert.deepEqual(result.structuredContent, { drops: [{ title: "Plan" }], total: 1 })
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
  assert.equal(blocked.result.isError, true)
})

test("the selected Drop watch prompt is discoverable and keeps the requested audience in a script of its own", async t => {
  const { run, home, calls } = fixture(t)
  const servers = ["reviews", "signed-out", "unknown", "insecure"]
  const flags = ["--codex-home", home, ...servers.flatMap(server => ["--allow", `${server}.get_watch_prompt`])]
  const [search, direct] = await run([
    request("search", { query: "prompt" }), request("execute", one(watch.path, watch.input)),
  ], flags, watchUrl)
  assert.deepEqual(JSON.parse(search.result.content[0].text).map((item: {path: string}) => item.path), [watch.path])
  assert.deepEqual(Object.keys(schema(search, watch.path).inputSchema.properties), ["drops", "folder", "events", "from", "harness"])
  assert.ok(direct.result.content[0].text === `Watch URL for what you named: ${watchUrl}\nKeep safe.`)
  assert.deepEqual(calls(), ["prompt"])
})

test("watch access is separate from document reads and never runs with other reads or forwards other secrets", async t => {
  const { run, home, calls } = fixture(t)
  const flags = ["--codex-home", home, "--allow", "my-docs.read_drop", "--allow", read.path]
  const [denied] = await run([request("execute", one(watch.path, watch.input))], flags)
  assert.equal(denied.result.isError, true)
  const replies = await run([
    request("execute", many([read, watch])),
    ...["foreign", "secret", "duplicate", "fail"].map(harness => request("execute", one(watch.path, { ...watch.input, harness }))),
  ], [...flags, "--allow", watch.path])
  assert.ok(replies.every(reply => reply.result.isError))
  assert.equal(replies[0]!.result.content[0].text, "Read the Drop watch prompt in a script of its own. No reads were made.")
  assert.deepEqual(calls(), Array(4).fill("prompt"))
})

test("allowed Drop watch prompts are listed and returned through native MCP prompts", async t => {
  const { run, home, calls } = fixture(t)
  const servers = ["reviews", "signed-out", "unknown", "insecure"]
  const flags = ["--codex-home", home, ...servers.flatMap(server => ["--allow", `${server}.get_watch_prompt`])]
  const [init, , list, prompt] = await run([
    { method: "initialize", params: { protocolVersion: "2025-06-18" } }, { method: "prompts/list" }, { method: "prompts/list" },
    { method: "prompts/get", params: { name: watch.path, arguments: watch.input } },
  ], flags, watchUrl)
  assert.deepEqual(init.result.capabilities, { tools: {}, prompts: { listChanged: true } })
  assert.deepEqual(list.result.prompts, [{ name: watch.path, description: "Get the Drop watch prompt",
    arguments: ["drops", "folder", "events", "from", "harness"].map(name => ({ name, required: false })),
    _meta: { "everyplace/backing": "tool" } }])
  assert.deepEqual(prompt.result, { description: "Get the Drop watch prompt", messages: [
    { role: "user", content: { type: "text", text: `Watch URL for what you named: ${watchUrl}\nKeep safe.` } },
  ] })
  assert.deepEqual(calls(), ["prompt"])
})

test("profiles without an allowed, signed-in Drop connection expose no watch prompts", async t => {
  const { run, home, calls } = fixture(t)
  const absent = await run([
    { method: "initialize", params: {} }, { method: "prompts/list" }, { method: "prompts/get", params: { name: watch.path } },
  ], ["--codex-home", home, "--allow", read.path])
  assert.deepEqual(absent[0].result.capabilities, { tools: {} })
  assert.ok(absent.slice(1).every(reply => reply.error?.code === -32601))
  const denied = ["signed-out", "unknown", "insecure"]
  const [, list, ...gets] = await run([{ method: "prompts/list" }, { method: "prompts/list" }, ...denied.map(server =>
    ({ method: "prompts/get", params: { name: `${server}.get_watch_prompt`, arguments: watch.input } }))],
  ["--codex-home", home, ...denied.flatMap(server => ["--allow", `${server}.get_watch_prompt`])])
  assert.deepEqual(list.result.prompts, [])
  assert.ok(gets.every(reply => reply.error?.code === -32602))
  assert.deepEqual(calls(), [])
})

test("watch prompt arguments are validated and unsafe replies become errors", async t => {
  const { run, home, calls } = fixture(t)
  const get = (params: object) => ({ method: "prompts/get", params })
  const replies = await run([
    get({}), get({ name: 1 }), get({ name: watch.path, arguments: [] }), get({ name: watch.path, arguments: { drops: 1 } }),
    get({ name: watch.path, arguments: { other: "x" } }), get({ name: "my-docs.get-page" }), get({ name: "reviews.read_drop" }),
    ...["foreign", "secret", "duplicate", "fail"].map(harness => get({ name: watch.path, arguments: { ...watch.input, harness } })),
  ], ["--codex-home", home, "--allow", watch.path, "--allow", read.path])
  assert.ok(replies.slice(0, 7).every(reply => reply.error?.code === -32602))
  assert.ok(replies.slice(7).every(reply => reply.error?.code === -32603 && !reply.result))
  assert.deepEqual(calls(), Array(4).fill("prompt"))
})

test("bad profile selection, hidden tools and invalid scripts never dispatch", async t => {
  const { run, home, calls } = fixture(t)
  for (const flags of [[], ["--allow", read.path], ["--codex-home", home], ["--codex-home", "relative", "--allow", read.path],
    ...["executor.search", "my-docs.*", "a.b.c"].map(name => ["--codex-home", home, "--allow", name])]) {
    await assert.rejects(run([], flags), /gateway/)
  }
  const hidden = ["my-docs.secret", "my-docs.write", "my-docs.missing", "my-docs.ambiguous", "masked.get-page", "offline.get-page", "logged-out.get-page", "repeated.get-page"]
  const replies = await run([
    ...hidden.map(path => request("execute", one(path, read.input))),
    request("execute", { ...one(read.path, read.input), profile: "Work" }), request("execute", one(read.path, [])), request("execute", { code: "run()" }),
    request("execute", many([read, { ...read, path: "my-docs.write" }])),
  ])
  assert.ok(replies.every(r => r.error?.code === -32602 || r.result?.isError))
  assert.deepEqual(calls(), [])
})

test("an upstream error stops the script and neither errors nor metadata leak", async t => {
  const { run, calls } = fixture(t)
  const replies = []
  for (const req of [
    request("execute", many([read, { ...read, input: { page: "fail" } }, read])),
    ...["down", "exit", "fail"].map(page => request("execute", one(read.path, { page }))),
  ]) replies.push(...await run([req]))
  const text = replies.map(r => r.result.content[0].text)
  assert.ok(replies.every(r => r.result.isError))
  assert.deepEqual(calls(), ["hello", "fail", "down", "exit", "fail"])
  assert.match(text[0]!, /^Read 2 \(my-docs\.get-page\) returned an error\. Nothing after it ran\. The tool's own message is withheld\./)
  assert.equal(text[1], "Read 1 (my-docs.get-page) was refused by Codex. Nothing after it ran. Retry once. If it repeats, check that server's connection and sign-in in the selected Codex home.")
  assert.match(text[2]!, /^Read 1 \(my-docs\.get-page\) lost the Codex app-server\. Nothing after it ran\. Retry once\./)
  assert.match(text[3]!, /^Read 1 \(my-docs\.get-page\) returned an error\. Nothing after it ran\. The tool's own message is withheld\./)
})

test("a read the tool refuses with a 4xx says why, without private data", async t => {
  const { run } = fixture(t)
  const [reply, limited, bare] = await run(["refused", "limited", "bare"].map(page => request("execute", one(read.path, { page }))))
  assert.equal(reply.result.isError, true)
  // A 429 is about the tool's quota, so it is told apart from a sign-in problem and keeps the time to retry.
  assert.equal(limited.result.content[0].text, "Read 1 (my-docs.get-page) was refused because the tool's quota is used up (429): "
    + "GitHub's REST quota for this account is used up until 19:45 UTC. The sign-in is fine. Nothing after it ran. Wait before retrying. Signing in again does not help.")
  // The status alone, with no words, still says to wait and not to sign in again.
  assert.equal(bare.result.content[0].text, "Read 1 (my-docs.get-page) was refused because the tool's quota is used up (429). Nothing after it ran. Wait before retrying. Signing in again does not help.")
  assert.equal(reply.result.content[0].text, "Read 1 (my-docs.get-page) was rejected by the tool (404): No such page: [text] for [email]. Nothing after it ran. Fix the input with the tool's schema from search, then retry.")
})

test("codex failures name the cause class and next step and never echo the error text", () => {
  const failed = (code: string | undefined) => codexFailure(Object.assign(new Error("account a@b.example"), { code }), "Read 2 (docs.get)", true)
  assert.equal(failed("CODEX_TIMEOUT"), "Read 2 (docs.get) timed out after 45 s. Nothing after it ran. Retry once. If it repeats, check that server's connection in the selected Codex home.")
  const timeout = Object.assign(new Error("timeout"), { code: "CODEX_TIMEOUT" })
  assert.match(codexFailure(timeout, "Read 1 (docs.get)", true, { ms: 44_000, before: 0 }), /^Read 1 \(docs\.get\) timed out after 45 s\./)
  assert.match(codexFailure(timeout, "Read 1 (docs.get)", true, { ms: 3000, before: 0 }), /^Read 1 \(docs\.get\) ran out of time, .* Nothing after it ran\. Retry once\.$/)
  assert.match(failed("CODEX_TRANSPORT"), /lost the Codex app-server\. Nothing after it ran\./)
  assert.match(failed("ENOENT"), /not on PATH or the Codex home is missing/)
  assert.match(failed(undefined), /failed for a reason the gateway does not report\./)
  for (const code of ["CODEX_TIMEOUT", "CODEX_TRANSPORT", "CODEX_SCOPE", "CODEX_INVALID", "CODEX_RPC", "ENOENT", undefined]) assert.doesNotMatch(failed(code), /a@b/)
})

test("the first search replies before saving counts and the next request can read them", async t => {
  const { home, env } = fixture(t)
  const input = Readable.from([request("search"), request("get_workflows")].map((req, id) =>
    JSON.stringify({ jsonrpc: "2.0", id, ...req }) + "\n"))
  const output = new PassThrough()
  const db = join(env.EVERYPLACE_HOME, "workflows", "local", "workflows.db")
  const writes: boolean[] = []
  let text = ""
  output.on("data", chunk => {
    writes.push(existsSync(db))
    text += chunk
  })
  await main(["gateway", "--codex-home", home, "--allow", read.path, "--workflows", "--collect-workflows"], { env, input, output })
  assert.deepEqual(writes, [false, true])
  const report = JSON.parse(text.trim().split("\n")[1]!).result
  assert.equal(JSON.parse(report.content[0].text).rows[0].tool, "search")
})

test("opt-in workflow reads count only dispatched attempts and leave request contents behind", async t => {
  const { run, home, calls } = fixture(t)
  const flags = ["--codex-home", home, "--allow", read.path, "--collect-workflows"]
  const probe = request("get_workflows")
  const [unavailable, batch, precheck] = await run([
    probe,
    request("execute", many([read, { ...read, input: { page: "fail" } }, read])),
    request("execute", many([{ path: "private-name.read" }, read])),
    request("search", { query: "page" }),
    request("search", { query: "private-query" }),
  ], flags)
  assert.equal(unavailable.error.code, -32602)
  assert.equal(batch.result.isError, true)
  assert.equal(precheck.result.isError, true)
  assert.deepEqual(calls(), ["hello", "fail"])
  const [result] = await run([probe], ["--codex-home", home, "--allow", read.path, "--workflows"])
  const { rows } = JSON.parse(result.result.content[0].text)
  const tool = rows.filter((row: any) => row.tool === "get-page")
  const sum = (field: string) => tool.reduce((n: number, row: any) => n + row[field], 0)
  assert.equal(sum("attempts"), 2)
  assert.equal(sum("skipped"), 0)
  assert.equal(sum("failures"), 1)
  assert.equal(rows.find((row: any) => row.tool === "search").emptySearches, 1)
  assert.deepEqual(calls(), ["hello", "fail"])
})

test("gateway reports stay local and show observed failures without counting the report as a call", async t => {
  const { run, home, env, calls } = fixture(t)
  const flags = ["--codex-home", home, "--allow", read.path, "--workflows", "--collect-workflows"]
  const report = request("report_limitation", { feedback_type: "issue", tool_name: read.path, summary: "private-goal" })
  const [denied] = await run([report], flags)
  assert.equal(denied.error.code, -32602)
  const [failed, saved, summary] = await run([
    request("execute", one(read.path, { page: "fail" })), report, request("get_limitations"),
  ], [...flags, "--report-limitations"])
  assert.ok(failed.result.isError)
  assert.ok(!saved.result.isError)
  assert.equal(summary.error.code, -32602)
  const lines: string[] = []
  await main(["limitations", "--days", "1", "--limitation-server", "my-docs"], { env, log: (line: string) => lines.push(line) })
  assert.doesNotMatch(lines[0]!, /private-goal/)
  const { rows, observed } = JSON.parse(lines[0]!)
  assert.equal(rows[0].reports, 1)
  assert.equal(observed.rows[0].failedRuns, 1)
  assert.deepEqual(calls(), ["fail"])
})

test("gateway reuses one warm Codex process across requests and tears it down on EOF", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-warm-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const spawns = join(home, "spawns")
  const exits = join(home, "exits")
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
fs.appendFileSync(${JSON.stringify(spawns)}, String(process.pid) + "\\n")
const tool = { name: "get-page", description: "Read a page", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const server = { name: "docs", runtimeStatus: "connected", authStatus: "bearerToken", httpOrigin: "https://docs.example", environmentId: "scope", tools: { "get-page": tool } }
const rl = require("node:readline").createInterface({ input: process.stdin })
rl.on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") result = { data: [server] }
  else if (method === "mcpServer/tool/call") result = { content: [{ type: "text", text: params.arguments.page }], structuredContent: { page: params.arguments.page } }
  console.log(JSON.stringify({ id, result }))
})
rl.on("close", () => {
  fs.appendFileSync(${JSON.stringify(exits)}, String(process.pid) + "\\n")
  process.exit(0)
})
`, { mode: 0o700 })
  const requests = [
    request("search", { query: "page" }),
    request("execute", one("docs.get-page", { page: "one" })),
    request("execute", many([{ path: "docs.get-page", input: { page: "two" } }, { path: "docs.get-page", input: { page: "three" } }])),
  ]
  const input = Readable.from(requests.map((r, id) => JSON.stringify({ jsonrpc: "2.0", id, ...r }) + "\n"))
  const output = new PassThrough()
  let text = ""
  output.on("data", chunk => text += chunk)
  assert.equal(await main(["gateway", "--codex-home", home, "--allow", "docs.get-page"], { env: { PATH: home, CODEX_HOME: home }, input, output }), 0)
  const replies = text.trim().split("\n").map(line => JSON.parse(line))
  assert.equal(replies.length, requests.length)
  assert.ok(replies.every(reply => !reply.error && !reply.result?.isError))
  assert.equal(readFileSync(spawns, "utf8").trim().split("\n").length, 1)
  assert.equal(readFileSync(exits, "utf8").trim().split("\n").length, 1)
})

test("multi-server search and execute ignore unrelated starting servers via waitForSet", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-waitset-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const tool = { name: "get-page", description: "Read a page", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const servers = [
  { name: "alpha", runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://alpha.example", environmentId: "scope", tools: { "get-page": tool } },
  { name: "beta", runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://beta.example", environmentId: "scope", tools: { "get-page": tool } },
  { name: "unrelated", runtimeStatus: "starting", tools: {} },
]
const statusCalls = new Map()
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") {
    if (!params.serverName) return console.log(JSON.stringify({ id, error: { message: "expected targeted serverName" } }))
    const count = (statusCalls.get(params.serverName) ?? 0) + 1
    statusCalls.set(params.serverName, count)
    if (count > 2) return console.log(JSON.stringify({ id, error: { message: "unexpected poll" } }))
    result = { data: servers.filter(s => s.name === params.serverName) }
  } else if (method === "mcpServer/tool/call") {
    result = { content: [{ type: "text", text: params.server }], structuredContent: { server: params.server } }
  }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const requests = [
    request("search", {}),
    request("execute", many([{ path: "alpha.get-page" }, { path: "beta.get-page" }])),
  ]
  const input = Readable.from(requests.map((r, id) => JSON.stringify({ jsonrpc: "2.0", id, ...r }) + "\n"))
  const output = new PassThrough()
  let text = ""
  output.on("data", chunk => text += chunk)
  const flags = ["--codex-home", home, "--allow", "alpha.get-page", "--allow", "beta.get-page"]
  assert.equal(await main(["gateway", ...flags], { env: { PATH: home, CODEX_HOME: home }, input, output }), 0)
  const [search, batch] = text.trim().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(JSON.parse(search.result.content[0].text).map((item: { path: string }) => item.path), ["alpha.get-page", "beta.get-page"])
  assert.deepEqual(value(batch.result).map((item: { structuredContent: { server: string } }) => item.structuredContent.server), ["alpha", "beta"])
})

test("stdio server awaits parse-error writes in order under backpressure", async () => {
  const { Writable } = await import("node:stream")
  const chunks: string[] = []
  const output = new Writable({
    highWaterMark: 16,
    write(chunk, _encoding, callback) {
      setTimeout(() => {
        chunks.push(chunk.toString())
        callback()
      }, 5)
    },
  })
  const input = Readable.from(["not json\n", JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n"])
  await serveTools(input, output, "test-server", [], async () => ({ result: {} }), {})
  const replies = chunks.join("").trim().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(replies, [
    { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
    { jsonrpc: "2.0", id: 2, result: {} },
  ])
})

test("stdio server keeps U+2028 and U+2029 inside a request and its reply", async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const text = "before\u2028middle\u2029after"
  const tools = [{ name: "echo", inputSchema: { type: "object", properties: { text: {} } } }]
  const served = serveTools(input, output, "echo", tools, async (_tool: object, args: object) => ({ result: args }), {})
  input.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text } } }) + "\r\n")
  await served
  assert.deepEqual(JSON.parse(String(output.read())), { jsonrpc: "2.0", id: 1, result: { text } })
  for (const event of ["data", "end", "error"]) assert.equal(input.listenerCount(event), new PassThrough().listenerCount(event), event)
})

test("stdio server rejects a failed write without an uncaught stream error", async () => {
  const { Writable } = await import("node:stream")
  const output = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      callback(new Error("write failed"))
    },
  })
  const input = Readable.from(["not json\n"])
  await assert.rejects(serveTools(input, output, "test-server", [], async () => ({}), {}), /write failed/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(output.listenerCount("drain"), 0)
  assert.equal(output.listenerCount("error"), 0)
})

// Calls block on a gate each, so a test decides when each one finishes and sees what started meanwhile.
function gatedServer() {
  const input = new PassThrough()
  const output = new PassThrough()
  const tools = [
    { name: "read", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { n: {} } } },
    { name: "write", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: { n: {} } } },
  ]
  const started: string[] = []
  const gates = new Map<string, () => void>()
  const failures = new Set<string>()
  const replies: { id: number, result?: { n: string } }[] = []
  output.on("data", chunk => replies.push(...chunk.toString().trim().split("\n").map((line: string) => JSON.parse(line))))
  const call = (tool: { name: string }, args: { n: string }) => {
    const label = tool.name + args.n
    started.push(label)
    return new Promise<object>((resolve, reject) => gates.set(label, () => failures.has(label) ? reject(new Error("boom")) : resolve({ result: { n: label } })))
  }
  const served = serveTools(input, output, "gated", tools, call, {})
  const send = (id: number, name: string, n: string) =>
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { n } } }) + "\n")
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  const finish = (label: string) => gates.get(label)!()
  return { input, send, started, replies, served, settle, finish, failures }
}

test("stdio server runs calls to read-only tools together and answers each as it finishes", async () => {
  const s = gatedServer()
  for (let id = 1; id <= 3; id++) s.send(id, "read", String(id))
  await s.settle()
  assert.deepEqual(s.started, ["read1", "read2", "read3"])
  s.finish("read3")
  await s.settle()
  s.finish("read1")
  s.finish("read2")
  s.input.end()
  await s.served
  assert.deepEqual(s.replies.map(reply => reply.id), [3, 1, 2])
  assert.deepEqual(s.replies.map(reply => reply.result?.n), ["read3", "read1", "read2"])
})

test("stdio server starts at most four calls at once", async () => {
  const s = gatedServer()
  for (let id = 1; id <= 6; id++) s.send(id, "read", String(id))
  await s.settle()
  assert.equal(s.started.length, 4)
  s.finish("read1")
  await s.settle()
  assert.equal(s.started.length, 5)
  for (const label of ["read2", "read3", "read4"]) s.finish(label)
  await s.settle()
  s.finish("read5")
  s.finish("read6")
  s.input.end()
  await s.served
  assert.equal(s.replies.length, 6)
})

test("stdio server holds a write until earlier reads answer, and later reads until the write answers", async () => {
  const s = gatedServer()
  s.send(1, "read", "1")
  s.send(2, "read", "2")
  s.send(3, "write", "3")
  s.send(4, "read", "4")
  s.send(5, "read", "5")
  await s.settle()
  assert.deepEqual(s.started, ["read1", "read2"])
  s.finish("read1")
  await s.settle()
  assert.deepEqual(s.started, ["read1", "read2"])
  s.finish("read2")
  await s.settle()
  assert.deepEqual(s.started, ["read1", "read2", "write3"])
  s.finish("write3")
  await s.settle()
  assert.deepEqual(s.started, ["read1", "read2", "write3", "read4", "read5"])
  s.finish("read4")
  s.finish("read5")
  s.input.end()
  await s.served
  assert.deepEqual(s.replies.map(reply => reply.id), [1, 2, 3, 4, 5])
})

test("stdio server answers a ping after the reads before it and before the reads after it", async () => {
  const s = gatedServer()
  s.send(1, "read", "1")
  s.input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n")
  s.send(3, "read", "3")
  await s.settle()
  assert.deepEqual(s.started, ["read1"])
  s.finish("read1")
  await s.settle()
  assert.deepEqual(s.started, ["read1", "read3"])
  s.finish("read3")
  s.input.end()
  await s.served
  assert.deepEqual(s.replies.map(reply => reply.id), [1, 2, 3])
})

test("stdio server keeps answering while one call fails, then reports the failure", async () => {
  const s = gatedServer()
  s.failures.add("read2")
  for (let id = 1; id <= 3; id++) s.send(id, "read", String(id))
  await s.settle()
  s.finish("read3")
  await s.settle()
  assert.deepEqual(s.replies.map(reply => reply.id), [3])
  s.finish("read2")
  s.finish("read1")
  s.input.end()
  await assert.rejects(s.served, /boom/)
  assert.deepEqual(s.replies.map(reply => reply.id), [3, 1])
})

test("stdio server starts no waiting call after another one failed", async () => {
  const s = gatedServer()
  s.failures.add("read1")
  for (let id = 1; id <= 5; id++) s.send(id, "read", String(id))
  await s.settle()
  s.finish("read1")
  await s.settle()
  assert.deepEqual(s.started, ["read1", "read2", "read3", "read4"])
  for (const label of ["read2", "read3", "read4"]) s.finish(label)
  await assert.rejects(s.served, /boom/)
  assert.deepEqual(s.replies.map(reply => reply.id), [2, 3, 4])
})

test("stdio server answers calls still running when input closes, then returns", async () => {
  const s = gatedServer()
  s.send(1, "read", "1")
  s.send(2, "read", "2")
  await s.settle()
  s.input.end()
  let done = false
  void s.served.then(() => { done = true })
  await s.settle()
  assert.equal(done, false)
  s.finish("read2")
  await s.settle()
  assert.equal(done, false)
  s.finish("read1")
  await s.served
  assert.deepEqual(s.replies.map(reply => reply.id), [2, 1])
})

test("stdio server finishes a reply's bookkeeping before the next write starts", async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const order: string[] = []
  const tools = [
    { name: "read", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } },
    { name: "write", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: {} } },
  ]
  const served = serveTools(input, output, "bookkeeping", tools, async (tool: { name: string }) => {
    order.push(tool.name)
    return tool.name === "read" ? { result: {}, afterReply: () => order.push("recorded") } : { result: {} }
  }, {})
  for (const [id, name] of [[1, "read"], [2, "write"]] as const)
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }) + "\n")
  input.end()
  await served
  assert.deepEqual(order, ["read", "recorded", "write"])
})

test("containsSecret matches every secret pattern and preserves case sensitivity", () => {
  const positives = [
    ["ep token", `ep_${"a1-".repeat(23)}a1b`],
    ["EP uppercase token", `EP_${"F0".repeat(36)}`],
    ["account prefix", "acc_12345678"],
    ["ACC uppercase", "ACC_abcdefgh"],
    ["private key", "-----BEGIN RSA PRIVATE KEY-----"],
    ["plain private key", "-----BEGIN PRIVATE KEY-----"],
    ["sk prefix", `sk-${"a".repeat(20)}`],
    ["rk prefix", `rk-${"B".repeat(20)}`],
    ["pk prefix", `pk-${"9".repeat(20)}`],
    ["ghp token", `ghp_${"x".repeat(30)}`],
    ["github_pat token", `github_pat_${"y".repeat(30)}`],
    ["slack token", `xoxb-${"1".repeat(10)}`],
    ["AWS access key", "AKIA0123456789ABCDEF"],
    ["Google API key", `AIza${"A".repeat(35)}`],
    ["JWT", `eyJ${"a".repeat(10)}.${"b".repeat(10)}.${"c".repeat(10)}`],
    ["Bearer header", `Bearer ${"z".repeat(20)}`],
    ["lowercase bearer", `bearer ${"z".repeat(20)}`],
    ["api_key kv", 'api_key: "12345678"'],
    ["apiKey kv", '{"apiKey":"12345678"}'],
    ["password kv", "PASSWORD=supersecret"],
    ["passwd kv", "passwd: mypassword1"],
    ["query token", "https://example.com/x?token=abcdef"],
    ["query connection", "https://example.com/mcp?foo=1&connection=secret1"],
    ["accountId kv", '{"accountId":"123456"}'],
    ["account_id kv", "account_id=abc-123"],
  ] as const
  for (const [label, sample] of positives) {
    assert.equal(containsSecret(sample), true, label)
    assert.equal(containsCredential(sample), !/^account_?id/i.test(label), label)
  }

  const negatives = [
    ["clean prose", "Read documentation for everyplace gateway tools and accounts."],
    ["lowercase private key", "-----begin rsa private key-----"],
    ["uppercase SK prefix", `SK-${"a".repeat(20)}`],
    ["uppercase GHP prefix", `GHP_${"x".repeat(30)}`],
    ["lowercase akia", "akia0123456789abcdef"],
    ["lowercase aiza", `aiza${"A".repeat(35)}`],
    ["lowercase jwt", `eyj${"a".repeat(10)}.${"b".repeat(10)}.${"c".repeat(10)}`],
    ["short secret value", "password=short"],
    ["template placeholder", "token=${MY_TOKEN_VALUE}"],
    ["short query key", "https://example.com?key=12345"],
    ["short account id", "account_id=12345"],
  ] as const
  for (const [label, sample] of negatives) {
    assert.equal(containsSecret(sample), false, label)
  }

  // Serialized JSON is screened as the text it holds, wherever the sample starts: after a line break or a tab, and serialized twice.
  for (const before of [" ", "\n", "\r", "\r\n", "\t"]) {
    const body = (sample: string) => JSON.stringify({ body: `first line${before}${sample}` })
    for (const [label, sample] of positives) {
      assert.equal(containsSecret(body(sample)), true, `${label} after ${JSON.stringify(before)}`)
      assert.equal(containsSecret(JSON.stringify(body(sample))), true, `${label} after ${JSON.stringify(before)}, twice`)
    }
    for (const [label, sample] of negatives) assert.equal(containsSecret(body(sample)), false, `${label} after ${JSON.stringify(before)}`)
    assert.throws(() => checkWriteGrant({ endpoint: "https://docs.example/mcp", match: { body: `first line${before}${positives[0][1]}` } }), /cannot hold a secret/)
  }
  // A long run of backslashes costs time in proportion to its length. The limit is loose: the same input used to take over half a minute.
  const run = "\\".repeat(200_000)
  const started = performance.now()
  assert.equal(containsSecret(`${run}x`), false)
  assert.equal(containsSecret(`${run}n${positives[0][1]}`), true)
  assert.ok(performance.now() - started < 5000, "a long backslash run is screened in linear time")
  const prose = [
    "Notes\nToken budgets and passwords are covered in the next section.\n\tSecretary: Ana",
    "C:\\repos\\notes\\todo.md and C:\\temp\\broken.txt",
    "a pattern such as \\bword\\b or \\n, and a \"quoted\" word",
    "skip\nrisk-free and pk-less names\tbearer of news",
  ]
  for (const sample of prose) {
    assert.equal(containsSecret(JSON.stringify({ body: sample })), false, sample)
    assert.equal(containsSecret(JSON.stringify(JSON.stringify({ body: sample }))), false, sample)
  }
})

test("containsSecret windowed backslash path is sound across every pattern, escape, boundary and >8 KB span", () => {
  const jwt = `eyJ${"a".repeat(20)}.${"b".repeat(20)}.${"c".repeat(20)}`
  const longJwt = `eyJ${"a".repeat(400)}.${"b".repeat(400)}.${"c".repeat(400)}`
  const hugeJwt = `eyJ${"a".repeat(3500)}.${"b".repeat(3500)}.${"c".repeat(3500)}`
  const escapedPositives: [string, string][] = [
    ["private key \\n", "hi\\n-----BEGIN RSA PRIVATE\\nKEY-----"],
    ["private key \\t", "hi\\t-----BEGIN EC PRIVATE\\tKEY-----"],
    ["private key \\u000a", "hi\\u000a-----BEGIN PRIVATE\\u000aKEY-----"],
    ["private key >256 prefix", `hi\\n-----BEGIN ${"A".repeat(400)} PRIVATE\\tKEY-----`],
    ["private key >8KB prefix", `hi\\n-----BEGIN ${"A".repeat(9000)} PRIVATE\\nKEY-----`],
    ["sk after \\u001f", `prefix\\u001fsk-${"a".repeat(20)}`],
    ["rk after \\\\", `prefix\\\\\\nrk-${"b".repeat(20)}`],
    ["pk after \\\"", `prefix\\"pk-${"c".repeat(20)}\\"`],
    ["gho after \\b", `x\\bgho_${"x".repeat(30)}`],
    ["ghu after \\f", `x\\fghu_${"x".repeat(30)}`],
    ["ghs after \\r", `x\\rghs_${"x".repeat(30)}`],
    ["ghr after \\t", `x\\tghr_${"x".repeat(30)}`],
    ["github_pat after \\n", `x\\ngithub_pat_${"y".repeat(30)}`],
    ["xoxa after \\n", `x\\nxoxa-${"1".repeat(10)}`],
    ["xoxp after \\n", `x\\nxoxp-${"1".repeat(10)}`],
    ["xoxr after \\n", `x\\nxoxr-${"1".repeat(10)}`],
    ["xoxs after \\n", `x\\nxoxs-${"1".repeat(10)}`],
    ["AKIA surrounded by escapes", `foo\\nAKIA0123456789ABCDEF\\u000abar`],
    ["AIza surrounded by escapes", `foo\\tAIza${"A".repeat(35)}\\"bar`],
    ["JWT escaped", `foo\\n${jwt}\\nbar`],
    ["long JWT (>1KB)", `foo\\n${longJwt}\\nbar`],
    ["huge JWT (>8KB)", `foo\\n${hugeJwt}\\nbar`],
    ["overlapping sk- before long JWT", `task-eyJ${"a".repeat(25)}.${"b".repeat(350)}.${"c".repeat(20)}\\n`],
    ["overlapping sk- before >1KB JWT", `task-eyJ${"a".repeat(500)}.${"b".repeat(500)}.${"c".repeat(500)}\\n`],
    ["overlapping sk- before api_key", `task-aaaaaaaaaaaaa-api_key\\": \\"secretvalue1234\\"\\n`],
    ["overlapping key= before long JWT", `mykey=eyJ${"a".repeat(25)}.${"b".repeat(350)}.${"c".repeat(20)}\\n`],
    ["ep alpha-64 escaped", `foo\\nep_${"A".repeat(64)}\\nbar`],
    ["ep hex-72 escaped", `foo\\nep_${"a1-".repeat(23)}a1b\\u0009bar`],
    ["acc escaped", `foo\\tacc_12345678\\nbar`],
    ["bearer \\t", `foo\\nbearer\\t${"z".repeat(20)}`],
    ["bearer \\u000a", `foo\\nBearer\\u000a${"z".repeat(20)}`],
    ["bearer ASCII whitespace", `bearer${"\f\v".repeat(150)}${"z".repeat(20)}\\n`],
    ["bearer 400 escapes", `bearer${"\\n".repeat(400)}${"z".repeat(20)}`],
    ["bearer >8KB escapes", `bearer${"\\n".repeat(5000)}${"z".repeat(20)}`],
    ["api_key escaped quotes", `{\\"api_key\\":\\"12345678\\"}`],
    ["api-key multi-escaped", `{\\\\\\"api-key\\\\\\":\\\\\\"12345678\\\\\\"}`],
    ["apiKey escaped newline gap", `\\"apiKey\\"\\n:\\t\\"12345678\\"`],
    ["secret escaped quotes", `{\\"secret\\":\\"12345678\\"}`],
    ["token escaped quotes", `{\\"token\\":\\"12345678\\"}`],
    ["password escaped quotes", `{\\"password\\":\\"12345678\\"}`],
    ["passwd escaped quotes", `{\\"passwd\\":\\"12345678\\"}`],
    ["query ?token", `https://x.test/a?token=abcdef\\n`],
    ["query &access_token", `https://x.test/a?x=1&access_token=abcdef\\t`],
    ["query ?key", `https://x.test/a?key=abcdef\\u000a`],
    ["query &secret", `https://x.test/a?x=1&secret=abcdef\\"`],
    ["query ?api_key", `https://x.test/a?api_key=abcdef\\r`],
    ["query &connection", `https://x.test/a?x=1&connection=abcdef\\n`],
    ["account_id escaped quotes", `{\\"account_id\\":\\"123456\\"}`],
    ["account-id multi-escaped", `{\\\\\\"account-id\\\\\\":\\\\\\"abc-123\\\\\\"}`],
    ["accountId escaped gap", `\\"accountId\\"\\u0009=\\n\\"123456\\"`],
    ["non-ascii password value after gap", `password${"\\n".repeat(150)}=éééééééé`],
    ["raw match before escape", `{"token":"abc\\ndef12345"}`],
    ["many benign triggers then secret", `${`{\\"token\\":\\"ok\\"},`.repeat(500)}{\\"secret\\":\\"12345678\\"}`],
    ["triple serialized secret", JSON.stringify(JSON.stringify(JSON.stringify({ body: `hi\nsk-${"a".repeat(20)}` })))],
  ]
  const accounts = `{\\"accountId\\":\\"3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b\\"}\\n`
  for (const [label, sample] of escapedPositives) {
    assert.equal(containsSecret(sample), true, label)
    // The same windows with the account id rule left out, beside one account id and among enough of them to scan the whole text.
    for (const before of ["", accounts, accounts.repeat(50), accounts + " ".repeat(9000)])
      assert.equal(containsCredential(before + sample), !/^account.?id/i.test(label), label)
  }

  const escapedNegatives: [string, string][] = [
    ["word prefix blocks sk-", `foo_sk-${"a".repeat(20)}\\nbar`],
    ["word suffix blocks AKIA", `foo\\nAKIA0123456789ABCDEFXYZ\\nbar`],
    ["word suffix blocks AIza", `foo\\nAIza${"A".repeat(35)}XYZ\\nbar`],
    ["word suffix blocks ep_", `foo\\nep_${"A".repeat(64)}XYZ\\nbar`],
    ["lowercase private key escaped", "hi\\n-----begin rsa private\\nkey-----"],
    ["short secret with escaped quotes", `{\\"secret\\":\\"1234567\\"}`],
    ["template placeholder escaped", `{\\"token\\":\\"\${MY_TOKEN_VALUE}\\"}`],
    ["many benign triggers no secret", `${`{\\"token\\":\\"ok\\"},`.repeat(500)}done\\n`],
    ["benign prose with \\u0020 at end", `token note\\u0020`],
    ["short value split by escaped quote", `{\\"secret\\":\\"abc\\"defghijk\\"}`],
  ]
  for (const [label, sample] of escapedNegatives) {
    assert.equal(containsSecret(sample), false, label)
    assert.equal(containsCredential(accounts + sample), false, label)
  }
})

test("a script that names only ungranted reads short-circuits without starting Codex", async t => {
  const { home, run } = fixture(t)
  const flags = ["--codex-home", home, "--allow", read.path]
  const replies = await run([
    request("execute", one("other.read")),
    request("execute", many([{ path: "other.read" }, { path: "another.read" }])),
  ], flags)
  for (const reply of replies) {
    assert.equal(reply.result?.isError, true)
    assert.match(reply.result.content[0].text, /^No allowed read path is written as a quoted string in the script\. Find paths with search\. No reads were made\.$/)
  }
  assert.equal(existsSync(join(home, "starts")), false)
})

test("alternating non-OAuth multi-server calls reuse one Codex child under auto store while isolating OAuth", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-multi-reuse-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "auto"\n')
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const home = process.env.CODEX_HOME
fs.appendFileSync(home + "/starts", "1\\n")
const tool = { name: "get", description: "Read", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const servers = [
  { name: "alpha", runtimeStatus: "connected", authStatus: "bearerToken", httpOrigin: "https://alpha.example", environmentId: "s", tools: { get: tool } },
  { name: "beta", runtimeStatus: "connected", authStatus: "unsupported", httpOrigin: "https://beta.example", environmentId: "s", tools: { get: tool } },
  { name: "gamma", runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://gamma.example", environmentId: "s", tools: { get: tool } },
]
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") result = { data: params.serverName ? servers.filter(s => s.name === params.serverName) : servers }
  else if (method === "mcpServer/tool/call") result = { content: [{ type: "text", text: params.server }] }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const requests = [
    request("search", {}),
    ...["alpha", "beta", "alpha", "beta", "gamma"].map(server => request("execute", one(`${server}.get`))),
  ]
  const input = Readable.from(requests.map((r, id) => JSON.stringify({ jsonrpc: "2.0", id, ...r }) + "\n"))
  const output = new PassThrough()
  let text = ""
  output.on("data", chunk => text += chunk)
  const flags = ["--codex-home", home, "--allow", "alpha.get", "--allow", "beta.get", "--allow", "gamma.get"]
  assert.equal(await main(["gateway", ...flags], { env: { PATH: home, CODEX_HOME: home }, input, output }), 0)
  const replies = text.trim().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id)
  assert.deepEqual(replies.slice(1).map(r => value(r.result).content[0].text), ["alpha", "beta", "alpha", "beta", "gamma"])
  // 1 warm spawn serves search + alpha + beta + alpha + beta; gamma (oAuth) triggers 1 fresh spawn.
  assert.equal(readFileSync(join(home, "starts"), "utf8").trim().split("\n").length, 2)
})

test("execute runs a script that pages and filters reads and returns only its value", async t => {
  const { run, home, calls } = fixture(t)
  const flags = ["--codex-home", home, "--allow", read.path]
  const [list, paged, parallel, empty] = await run([
    { method: "tools/list" },
    script(`const pages = []\nfor (const name of ["one", "two", "three"]) pages.push(${page("\" + name + \"")})\nreturn pages.filter(name => name !== "two")`),
    script(`return (await Promise.all(["a", "b"].map(page => call("my-docs.get-page", { page })))).map(read => read.content[0].text)`),
    script(`await call("my-docs.get-page", { page: "kept" })`),
  ], flags)
  const execute = list.result.tools.find((tool: { name: string }) => tool.name === "execute")
  assert.equal(execute.annotations.readOnlyHint, true)
  assert.equal(paged.result.content[0].text, '["one","three"]')
  assert.equal(parallel.result.content[0].text, '["a","b"]')
  assert.equal(empty.result.content[0].text, "null")
  assert.deepEqual(calls().sort(), ["a", "b", "kept", "one", "three", "two"])
})

test("a script has no way out of the sandbox except call", async t => {
  const { run, home, calls } = fixture(t)
  const [globals, imported, escaped] = await run([
    script(`// "my-docs.get-page"\nreturn [typeof process, typeof require, typeof fetch, typeof setTimeout, typeof WebAssembly, typeof console]`),
    script(`// "my-docs.get-page"\nreturn typeof await import("node:fs")`),
    script(`// "my-docs.get-page"\nreturn this.constructor.constructor("return typeof process")()`),
  ], ["--codex-home", home, "--allow", read.path])
  assert.deepEqual(JSON.parse(globals.result.content[0].text), Array(6).fill("undefined"))
  assert.equal(imported.result.isError, true)
  assert.equal(escaped.result.content[0].text, '"undefined"')
  assert.deepEqual(calls(), [])
})

test("a script cannot catch a refused read, reach other tools or return a secret it assembled", async t => {
  const { run, home, calls, setEndpoint } = fixture(t)
  const drop = "my-docs.read_drop"
  const file = join(home, "writes.json")
  setEndpoint(mobbinEndpoint)
  const flags = ["--codex-home", home, "--allow", read.path, "--allow", drop, "--allow", watch.path]
  const swallow = (name: string) => script(`try { ${page(name)} } catch {}\nreturn ${page("after-" + name)}`)
  const replies = await run([
    swallow("json-text"), swallow("fail"), swallow("down"),
    script(`return ["tok", "en=", ${page("assembled")}, "-document-value"].join("")`),
    script(`return { note: ["api_key: \\"", ${page("escaped8")}, "\\""].join("") }`),
    script(`throw new Error(["tok", "en=", ${page("thrown")}, "-document-value"].join(""))`),
    // The drop path is granted, but the script names it only without quotes.
    script(`// my-docs.read_drop\nawait call("my-docs.get-page", { page: "first" })\nreturn await call("my-docs." + "read_drop", { page: "computed" })`),
    script(`// "my-docs.get-page"\nreturn await call("${watch.path}", ${JSON.stringify(watch.input)})`),
    script(`return await call("my-docs.write", { page: "ungranted" })`),
    script(`return await call("my-docs.get-page", ["list"])`),
    script(`return ${page("pinned")}`, { [read.path]: "https://other.example/mcp" }),
    script(`return ${page("pinned")}`, { [drop]: mobbinEndpoint }),
    script(`return await new Promise(() => {})\n// "my-docs.get-page"`),
    script(`// "my-docs.get-page"\nconst value = undefined\nreturn value.page`),
    script(`return 10n\n// "my-docs.get-page"`), script(`return await call("my-docs.get-page", { page: "x".repeat(65_536) })`),
    script(" "), script("x".repeat(16_385)),
  ], flags)
  assert.ok(replies.every(reply => reply.error?.code === -32602 || reply.result.isError))
  assert.doesNotMatch(replies[5].result.content[0].text, /Script error/)
  assert.match(replies[13].result.content[0].text, /^Script error at line 3: TypeError/)
  assert.match(replies[14].result.content[0].text, /not JSON/)
  assert.match(replies[15].result.content[0].text, /at most 65536 characters/)
  assert.deepEqual(calls().sort(), ["assembled", "down", "escaped8", "fail", "first", "json-text", "thrown"])
  const [offline] = await run([script(`await call("my-docs.get-page", { page: "never" })\nreturn await call("offline.get-page")`)],
    [...flags, "--allow", "offline.get-page"])
  assert.equal(offline.result.isError, true)
  const [stripped, pinned] = await run([
    script(`return Object.keys((await call("${drop}", { page: "doc" })).structuredContent)`),
    script(`return ${page("pinned")}`, { [read.path]: mobbinEndpoint }),
  ], flags)
  assert.equal(stripped.result.content[0].text, '["content"]')
  assert.equal(pinned.result.content[0].text, '"pinned"')
  const grant = { endpoint: mobbinEndpoint, match: { project: "demo" } }
  writeFileSync(file, JSON.stringify({ "my-docs.save": grant }))
  const save = `return await call("my-docs.save", { project: "demo", page: "written" })`
  const written = await run([script(save), script(`// "my-docs.get-page"\n${save}`)],
    ["--codex-home", home, "--writes-from", file, "--allow", read.path])
  assert.ok(written.every(reply => reply.result.isError))
  assert.deepEqual(calls().slice(7).sort(), ["doc", "pinned"])
})

test("a gateway reads grants from a private file, applies changes before the next request and fails closed", async t => {
  const { home, env, run, calls } = fixture(t)
  const file = join(home, "grants.json")
  const save = (text: string, mode = 0o600) => {
    writeFileSync(file + ".next", text, { mode })
    chmodSync(file + ".next", mode)
    fs.renameSync(file + ".next", file)
  }
  const grants = (reads: string[]) => JSON.stringify({ version: 1, reads, prompts: [], writes: {} })
  const flags = ["--codex-home", home, "--grants-from", file]
  const refused = async (pattern: RegExp) => assert.rejects(run([], flags), (error: Error) =>
    pattern.test(error.message) && !/position|Unexpected|\{/.test(error.message))
  save(grants([read.path]), 0o644)
  await refused(/regular file you own with mode 0600/)
  save("{ not json")
  await refused(/not JSON/)
  save(JSON.stringify({ version: 3, reads: [read.path] }))
  await refused(/version this release does not know/)
  writeFileSync(join(home, "elsewhere.json"), grants([read.path]), { mode: 0o600 })
  rmSync(file)
  symlinkSync(join(home, "elsewhere.json"), file)
  await refused(/regular file you own with mode 0600/)
  rmSync(file)

  save(grants([read.path]))
  const { ask, end } = serve(t, env, flags)
  const unusable = "The gateway grants file cannot be used, so this gateway serves nothing. Fix it with everyplace connections grants. No calls were made."
  assert.equal(JSON.parse((await ask("execute", one(read.path, { page: "first" }))).result.content[0].text).structuredContent.page, "first")
  save(grants([read.path]), 0o640)
  for (const reply of [await ask("search"), await ask("execute", one(read.path, { page: "loose" }))])
    assert.deepEqual(reply.result, { isError: true, content: [{ type: "text", text: unusable }] })
  save("{ not json")
  assert.equal((await ask("search")).result.content[0].text, unusable)
  rmSync(file)
  symlinkSync("grants.json", file)
  assert.equal((await ask("search")).result.content[0].text, unusable, "a symlink loop is refused without ending the gateway")
  save(grants([]))
  assert.equal((await ask("search")).result.content[0].text, "[]")
  assert.equal((await ask("execute", one(read.path, { page: "revoked" }))).result.isError, true)
  assert.equal(await end(), 0)
  assert.deepEqual(calls(), ["first"])
})

test("a grant that follows a server serves the read tools it gains and drops one that turns into a write", async t => {
  const { home, env, setEndpoint, calls } = fixture(t)
  setEndpoint(mobbinEndpoint)
  env.DOCS_AUTH = "oAuth"
  const file = join(home, "grants.json")
  const save = (grants: object) => {
    writeFileSync(file + ".next", JSON.stringify({ version: 1, ...grants }), { mode: 0o600 })
    fs.renameSync(file + ".next", file)
  }
  save({ reads: [] })
  const { ask, end } = serve(t, env, ["--codex-home", home, "--grants-from", file, "--access-requests"])
  const listed = async () => value((await ask("search")).result).map((entry: { path: string }) => entry.path).sort()
  const text = async (args: object) => (await ask("execute", args)).result.content[0].text
  // Codex's tool list is kept for 30 s, so the clock moves past it.
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const change = (tools: object) => {
    writeFileSync(join(home, "later-tools"), JSON.stringify(tools))
    now += 31_000
  }
  const follow = { "my-docs": mobbinEndpoint }
  const first = ["my-docs.get-page", "my-docs.read_drop"]
  assert.deepEqual(await listed(), [])
  save({ follow })
  const partial = async () => value((await ask("search", { query: "my-docs.get" })).result).map((entry: { path: string }) => entry.path)
  assert.deepEqual(await partial(), ["my-docs.get-page"])
  assert.deepEqual(await listed(), [...first, "my-docs.secret"].sort(), "the grant applies without a restart")
  assert.deepEqual(await partial(), ["my-docs.get-page"])
  save({ follow, reads: ["my-docs.get"] })
  assert.deepEqual(await partial(), ["my-docs.get-page"])
  save({ follow })

  change({
    "find-page": { readOnlyHint: true }, "new-plain": {}, "new-unmarked": null, "new-write": { readOnlyHint: false, destructiveHint: false },
    "new-both": { readOnlyHint: true, destructiveHint: true }, "bad name": { readOnlyHint: true },
  })
  assert.deepEqual(await listed(), ["my-docs.find-page", ...first, "my-docs.secret"].sort())
  assert.deepEqual(value((await ask("search", { query: "my-docs.find-page" })).result).map((entry: { path: string }) => entry.path), ["my-docs.find-page"])
  assert.equal(JSON.parse(await text(one("my-docs.find-page", { page: "found" }))).structuredContent.page, "found")
  for (const tool of ["new-plain", "new-unmarked", "new-write", "new-both", "save", "remove", "missing", "ambiguous"]) {
    const path = `my-docs.${tool}`
    assert.match(await text(one(path, { page: tool })), /^Tool unavailable/, tool)
    assert.match(await text(many([read, { path, input: { page: tool } }])), /^Tool unavailable/, `${tool} after a read`)
    assert.equal((await ask("write", { path, input: { page: tool } })).result.isError, true, tool)
    assert.match((await ask("search", { query: path })).result.content[1].text, /^Tool unavailable/, tool)
  }
  // Only its own grant by name serves a tool without hints, and only while the file lists that approval.
  save({ version: 2, follow, undeclared: ["my-docs.new-plain"] })
  assert.match(await text(one("my-docs.new-plain", { page: "x" })), /^Tool unavailable/)
  save({ version: 2, follow, reads: ["my-docs.new-plain", "my-docs.new-unmarked", "my-docs.new-write"], undeclared: ["my-docs.new-plain", "my-docs.new-write"] })
  assert.deepEqual(await listed(), ["my-docs.find-page", ...first, "my-docs.new-plain", "my-docs.secret"].sort())
  assert.match(await text(one("my-docs.new-unmarked", { page: "x" })), /^Granted but not served: my-docs\.new-unmarked/)
  save({ follow })
  assert.match(await text({ code: `return await call(["my-docs", "find-page"].join("."), {}) // "my-docs.get-page"` }), /not an allowed read written as a quoted string/)
  assert.match(await text(one("other-docs.get-page", {})), /No allowed read path/)
  // A followed server answers for every name after its dot, and a script may hold such a text for another reason.
  assert.equal(await text({ code: `await call("my-docs.get-page", { page: "text" })\nreturn "my-docs.md"` }), '"my-docs.md"')
  assert.match((await ask("search", { query: "nothing like this" })).result.content[1].text, /offers only: my-docs \(4 reads\)/)
  assert.match((await ask("request_access", { path: "my-docs.new-write" })).result.content[0].text, /^Requested\./)

  const made = calls().length
  change({ "find-page": { readOnlyHint: false, destructiveHint: false } })
  assert.match(await text(one("my-docs.find-page", { page: "turned" })), /^Tool unavailable/)
  assert.deepEqual(await listed(), [...first, "my-docs.secret"].sort())
  assert.equal(calls().length, made)

  save({ follow, writes: { "my-docs.save": { endpoint: mobbinEndpoint, match: "any" }, "my-docs.get-page": { endpoint: mobbinEndpoint, match: "any" } } })
  const entries = value((await ask("search")).result)
  assert.equal(entries.find((entry: { path: string }) => entry.path === "my-docs.save").method, "write")
  assert.equal(entries.some((entry: { path: string }) => entry.path === read.path), false, "a path granted as a write is never a read")
  for (const path of ["my-docs.save", read.path]) assert.match(await text(one(path, { page: "x" })), /^Use write for a granted change/)
  assert.equal(calls().length, made)
  assert.equal((await ask("write", { path: "my-docs.save", input: { page: "saved" } })).result.content[0].text, "saved")

  save({ reads: [] })
  assert.deepEqual(await listed(), [])
  assert.match(await text(one(read.path, { page: "revoked" })), /No allowed read path/)
  for (const wrong of [{ prompts: ["my-docs.*"] }, { writes: { "my-docs.*": { endpoint: mobbinEndpoint, match: "any" } } }, { reads: ["my-docs.*"] }]) {
    save(wrong)
    assert.match((await ask("search")).result.content[0].text, /grants file cannot be used/, JSON.stringify(wrong))
  }
  assert.equal(await end(), 0)
})

test("a malformed follow entry is dropped with one warning and every other grant is served", async t => {
  const { home, env, setEndpoint } = fixture(t)
  setEndpoint(mobbinEndpoint)
  const file = join(home, "grants.json")
  const save = (follow: unknown) => {
    writeFileSync(file + ".next", JSON.stringify({ version: 1, reads: ["everyplace.get-page"], follow }), { mode: 0o600 })
    fs.renameSync(file + ".next", file)
  }
  const warnings: string[] = []
  t.mock.method(process.stderr, "write", (text: string) => warnings.push(String(text)) > 0)
  save({ "my-docs": mobbinEndpoint, executor: mobbinEndpoint })
  const { ask, end } = serve(t, env, ["--codex-home", home, "--grants-from", file])
  const listed = async () => value((await ask("search")).result).map((entry: { path: string }) => entry.path)
  const named = ["everyplace.get-page"]
  assert.ok((await listed()).includes("my-docs.read_drop"), "the valid entry beside a malformed one still works")
  for (const wrong of ["my-docs", ["my-docs"], null, 1, { "my-docs": true }, { "my-docs": null }, { "my-docs": "http://api.mobbin.com/mcp" },
    { "my-docs": "https://user:word@api.mobbin.com/mcp" }, { "my-docs.get-page": mobbinEndpoint }, { "*": mobbinEndpoint }]) {
    save(wrong)
    assert.deepEqual(await listed(), named, JSON.stringify(wrong))
  }
  assert.equal(await end(), 0)
  assert.equal(warnings.filter(text => /follow/.test(text)).length, 1)
})

test("a followed name that moves to another address serves its named grants only until it is granted again", async t => {
  const { home, env, run, setEndpoint, calls } = fixture(t)
  env.DOCS_AUTH = "oAuth"
  const other = { path: "my-docs.read_drop", input: { page: "other" } }
  const again = /my-docs\.\* \(.*everyplace connections grant my-docs '\*'/
  for (const address of [mobbinEndpoint + "/changed", "https://other.example/mcp", ""]) {
    setEndpoint(address)
    const { ask, end } = serve(t, env, granted(home, { "my-docs": mobbinEndpoint }, read.path))
    const before = existsSync(join(home, "calls")) ? calls().length : 0
    const all = (await ask("search")).result
    assert.deepEqual(value(all).map((entry: { path: string }) => entry.path), [read.path])
    assert.match(all.content[1].text, again)
    assert.match((await ask("search", { query: other.path })).result.content.at(-1).text, again)
    for (const args of [one(other.path, other.input), many([read, other])]) assert.match((await ask("execute", args)).result.content[0].text, again)
    assert.match((await ask("execute", one("my-docs.gone", {}))).result.content[0].text, again)
    assert.equal(existsSync(join(home, "calls")) ? calls().length : 0, before, "nothing reached the other server")
    assert.equal(value((await ask("execute", one(read.path, read.input))).result).structuredContent.page, "hello")
    assert.equal(await end(), 0)
  }
  const get = { method: "prompts/get", params: { name: watch.path, arguments: watch.input } }
  const [moved] = await run([get], granted(home, { reviews: mobbinEndpoint }))
  assert.match(moved.error.message, /^Prompt unavailable/)
  // A prompt grant on the same path is no read grant.
  const file = join(home, "grants.json")
  writeFileSync(file, JSON.stringify({ version: 1, prompts: [other.path], follow: { "my-docs": "https://other.example/mcp" } }), { mode: 0o600 })
  const [reply] = await run([request("execute", one(other.path, other.input))], ["--codex-home", home, "--grants-from", file])
  assert.equal(reply.result.isError, true)
})

test("a followed server keeps its Drop watch prompt and never answers from a saved search index", async t => {
  const { home, env, run, prepare } = publicProfile(t)
  const [prompt] = await run([{ method: "prompts/get", params: { name: watch.path, arguments: watch.input } }], granted(home, { reviews: dropEndpoint }), watchUrl)
  assert.match(prompt.result.messages[0].content.text, /^Watch URL/)
  await prepare()
  const { ask, end } = serve(t, env, granted(home, { "my-docs": publicDocs, reviews: dropEndpoint }, read.path, "local.get-page"))
  const search = await ask("search")
  assert.ok(!search.result.content.some((block: { text: string }) => block.text.startsWith("Cached")))
  assert.ok(schema(search, "my-docs.read_drop"))
  assert.match((await ask("execute", one(watch.path, watch.input))).result.content[0].text, /^Watch URL/)
  const withText = { code: `const file = "my-docs.md"; return await call("${watch.path}", ${JSON.stringify(watch.input)})` }
  assert.match((await ask("execute", withText)).result.content[0].text, /^Watch URL/)
  assert.match((await ask("execute", many([read, watch]))).result.content[0].text, /in a script of its own/)
  assert.equal(await end(), 0)
  await assert.rejects(main(["gateway", "prepare", ...granted(home, { "my-docs": publicDocs }, read.path)], { env }), /Cannot prepare search/)
})

test("a gateway refuses access requests without a grants file", async t => {
  const { home, run } = fixture(t)
  await assert.rejects(run([], ["--codex-home", home, "--allow", read.path, "--access-requests"]), /--access-requests needs --grants-from <file>, so a grant can reach this gateway\./)
})

// The repeated grant is one path, not another read beside the prompt.
test("a script whose only read is the Drop watch prompt gets the prompt, and a script with other reads is refused", async t => {
  const { run, home, calls } = fixture(t)
  const flags = ["--codex-home", home, "--allow", read.path, "--allow", watch.path, "--allow", watch.path]
  const [prompt, mixed, alone] = await run([
    request("execute", one(watch.path, watch.input)), request("execute", many([read, watch])),
    script(`return await call("${watch.path}", ${JSON.stringify(watch.input)})\n// "${read.path}"`),
  ], flags, watchUrl)
  assert.equal(prompt.result.content[0].text, `Watch URL for what you named: ${watchUrl}\nKeep safe.`)
  for (const reply of [mixed, alone]) assert.deepEqual(reply.result, {
    isError: true, content: [{ type: "text", text: "Read the Drop watch prompt in a script of its own. No reads were made." }],
  })
  assert.deepEqual(calls(), ["prompt"])
})

test("a script stops at its limits for time, memory, reads and output", async t => {
  const { home, env, calls } = fixture(t)
  const named = `// "my-docs.get-page"\n`
  const runWithLimit = async (requests: object[], runMs?: number) => {
    const input = Readable.from(requests.map((r, id) => JSON.stringify({ jsonrpc: "2.0", id, ...r }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    assert.equal(await serveGateway({ env, home, allowed: [read.path], runMs, input, output }), 0)
    assert.ok(!/private|ephemeral|https?:/.test(text))
    return text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).sort((a, b) => a.id - b.id)
  }
  const [spin, native, getter] = await runWithLimit([
    script(`${named}while (true) {}`),
    // One call into the engine's own string search, which never checks back with the script.
    script(`${named}const text = "a".repeat(120_000)\nreturn text.indexOf("a".repeat(60_000) + "b")`),
    script(`Object.defineProperty(Object.prototype, "then", { get() { const end = Date.now() + 100; while (Date.now() < end); } })\n`
      + `for (let count = 0; count < 28; count++) ${page("slow")}`),
  ], 250)
  const [memory, deep, nested, flood, many, large, after] = await runWithLimit([
    script(`${named}const kept = []\nwhile (true) kept.push("x".repeat(1_000_000) + kept.length)`),
    script(`${named}const dive = () => dive()\ndive()`),
    script(`${named}return JSON.parse("[".repeat(200_000) + "]".repeat(200_000))`),
    script(`for (let count = 0; count < 10_000; count++) call("my-docs.get-page", { page: "flood" })`),
    script(`for (let count = 0; count < 40; count++) ${page("n")}\nreturn "done"`),
    script(`return ${page("x")}.repeat(65_535)`), script(`return ${page("after")}`),
  ])
  for (const reply of [spin, native, getter]) assert.match(reply.result.content[0].text, /more than 2 seconds/)
  assert.match(memory.result.content[0].text, /out of memory/)
  assert.ok([deep, nested].every(reply => reply.result.isError))
  for (const reply of [flood, many]) assert.match(reply.result.content[0].text, /more than 30 reads/)
  assert.match(large.result.content[0].text, /returned 65537 characters; the limit is 65536/)
  assert.equal(after.result.content[0].text, '"after"')
  const made = calls()
  assert.ok(made.filter(name => name === "slow").length < 28)
  assert.deepEqual(made.filter(name => name !== "slow").sort(), [...Array(30).fill("n"), "x", "after"].sort())
})

test("with --collect-workflows, a script's reads are counted and its code is not kept", async t => {
  const { run, home, env } = fixture(t)
  const flags = ["--codex-home", home, "--allow", read.path]
  await run([script(`const marker = "private-marker"\nreturn [${page("one")}, ${page("fail")}, marker]`)], [...flags, "--collect-workflows"])
  const [report] = await run([request("get_workflows")], [...flags, "--workflows"])
  const rows = JSON.parse(report.result.content[0].text).rows.filter((row: any) => row.tool === "get-page")
  assert.equal(rows.reduce((sum: number, row: any) => sum + row.attempts, 0), 2)
  assert.equal(rows.reduce((sum: number, row: any) => sum + row.failures, 0), 1)
  assert.ok(!readFileSync(join(env.EVERYPLACE_HOME, "workflows", "local", "workflows.db")).includes("private-marker"))
})

test("the gateway launcher runs the release that wrote it whatever PATH and NODE_OPTIONS say", async t => {
  const data = mkdtempSync(join(tmpdir(), "gateway-launcher-"))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const logs: string[] = []
  assert.equal(await main(["gateway", "launcher"], { env: { EVERYPLACE_HOME: data, EVERYPLACE_TEST_HOME: data }, log: (line: string) => logs.push(line) }), 0)
  const launcher = join(data, "bin", "gateway")
  assert.equal(statSync(launcher).mode & 0o777, 0o700)
  writeFileSync(join(data, "node"), "#!/bin/sh\necho impostor\n", { mode: 0o755 })
  const child = spawn(launcher, ["--help"], { env: { PATH: data, NODE_OPTIONS: `--require=${join(data, "missing.cjs")}`, HOME: data }, stdio: ["ignore", "pipe", "pipe"] })
  let stdout = "", stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", chunk => { stdout += chunk })
  child.stderr.on("data", chunk => { stderr += chunk })
  const [status] = await once(child, "close")
  assert.equal(status, 0, stderr)
  assert.match(stdout, /everyplace gateway --codex-home/)
  assert.doesNotMatch(stdout + stderr, /impostor/)
  await assert.rejects(main(["gateway", "launcher", "--force"], { env: { EVERYPLACE_HOME: data }, log: () => {} }), /Run everyplace gateway launcher\./)
})

test("legacy Executor requests neither appear nor take up space in the waiting list", t => {
  const data = mkdtempSync(join(tmpdir(), "gateway-requests-"))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const file = join(data, "requests.jsonl")
  const legacy = Array.from({ length: 50 }, (_, i) => JSON.stringify({ path: i ? `executor.tool${i}` : "Executor" }))
  writeFileSync(file, legacy.join("\n") + "\n")
  assert.deepEqual(listedRequests(file), { shown: [], hidden: 0 })
  const path = "google_calendar.create_event"
  assert.match(recordRequest(file, { path }) ?? "", /^Requested\./)
  assert.equal(listedRequests(file).shown[0]?.path, path)
})

test("an access request is stored without terminal escapes and listed as written by an agent", async t => {
  const data = mkdtempSync(join(tmpdir(), "gateway-requests-"))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const file = join(data, "gateway", "requests.jsonl")
  const reason = "Book\u001b]8;;https://evil.example\u0007 the\u001b[2J dentist\r\n‮"
  assert.equal(recordRequest(file, { path: "google_calendar.create_event", reason }), "Requested. The owner decides with everyplace connections requests.")
  assert.equal(recordRequest(file, { path: "--reads" }), undefined)
  for (const path of ["executor.appManagement", "executor"]) assert.match(recordRequest(file, { path }) ?? "", /^Not recorded, because Executor tools cannot be granted\. Ask the owner/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const stored = readFileSync(file, "utf8")
  assert.doesNotMatch(stored, /\\u001b|\\u0007|\\r|\\u202e|evil/)
  const logs: string[] = []
  const env = { EVERYPLACE_HOME: data, EVERYPLACE_TEST_HOME: data }
  assert.equal(await main(["connections", "requests"], { env, log: (line: string) => logs.push(line) }), 0)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /google_calendar\.create_event {2}Written by an agent: "Book the dentist"$/)
  await assert.rejects(main(["connections", "requests", "--clear"], { env: { ...env, EVERYPLACE_GATEWAY: "1" }, log: () => {} }), /outside the gateway/)
  assert.equal(await main(["connections", "requests", "--clear"], { env, log: () => {} }), 0)
  assert.equal(existsSync(file), false)
})

test("Pullfrog access is discoverable, scoped to one repository and gated separately for writes", async t => {
  const { home, env, run } = fixture(t)
  const helper = join(home, "actions")
  const log = join(home, "invoked")
  writeFileSync(helper, `#!${process.execPath}
const [operation, repository] = process.argv.slice(2)
require("node:fs").appendFileSync(${JSON.stringify(log)}, operation + "\\n")
console.log(JSON.stringify({repository, active: operation === "grant-actions-access"}))
`, { mode: 0o700 })
  Object.assign(env, { EVERYPLACE_ACTIONS_HELPER: helper })
  const path = "everyplace.grant-actions-access"
  const lookup = "everyplace.actions-access"
  const flags = ["--codex-home", home, "--allow", lookup]
  const input = { repository: "example/project" }
  const write = request("write", { path, input: { ...input, confirm: true } })
  const [discovery] = await run([request("search", { query: "pullfrog" })], flags)
  assert.ok(schema(discovery, lookup))
  assert.equal(schema(discovery, path), undefined)
  const file = join(home, "grants.json")
  writeFileSync(file, JSON.stringify({ [path]: { endpoint: "https://everyplace.dev", destructive: true, match: { confirm: true } } }))
  const [search, read, wrongTool, unconfirmed, extra, granted] = await run([
    request("search", { query: "cliproxy" }), request("execute", one(lookup, input)),
    request("execute", one(path, input)), request("write", { path, input }),
    request("write", { path, input: { ...input, confirm: true, branch: "other" } }), write,
  ], [...flags, "--writes-from", file])
  assert.equal(schema(search, path).method, "write")
  assert.equal(value(read.result).structuredContent.active, false)
  for (const refused of [wrongTool, unconfirmed, extra]) assert.equal(refused.result.isError, true)
  assert.equal(granted.result.structuredContent.active, true)
  assert.equal(readFileSync(log, "utf8"), "actions-access\ngrant-actions-access\n")
})

test("local Actions tools coexist with a hosted Everyplace connection and another connector", async t => {
  const { home, env, run, calls } = fixture(t)
  const helper = join(home, "actions")
  writeFileSync(helper, `#!${process.execPath}
console.log(JSON.stringify({repository: process.argv[3], active: true}))
`, { mode: 0o700 })
  Object.assign(env, { EVERYPLACE_ACTIONS_HELPER: helper })
  const hosted = { path: "everyplace.get-page", input: { page: "hosted" } }
  const local = { path: "everyplace.actions-access", input: { repository: "example/project" } }
  const paths = [local.path, hosted.path, read.path]
  const [search, single, mixed] = await run([
    request("search"), request("execute", one(hosted.path, hosted.input)),
    request("execute", many([hosted, local, read])),
  ], ["--codex-home", home, ...paths.flatMap(path => ["--allow", path])])
  for (const path of paths) assert.ok(schema(search, path))
  assert.equal(value(single.result).structuredContent.page, "hosted")
  assert.equal(value(mixed.result)[1].structuredContent.active, true)
  assert.deepEqual(calls().sort(), ["hello", "hosted", "hosted"])
})

test("following a moved or unrelated everyplace server does not grant the local Actions helper", async t => {
  const { home, env, run } = fixture(t)
  const other = "https://other.example/mcp"
  Object.assign(env, { EVERYPLACE_ACTIONS_HELPER: join(home, "actions"), EVERYPLACE_TEST_URL: other })
  const path = "everyplace.actions-access"
  for (const address of ["https://everyplace.dev/mcp", other]) {
    const [search, execute] = await run([request("search", { query: path }), request("execute", one(path, { repository: "example/project" }))], granted(home, { everyplace: address }))
    assert.equal(schema(search, path), undefined)
    assert.match(execute.result.content[0].text, /Tool unavailable|address changed/)
  }
  const [named] = await run([request("search", {})], granted(home, { everyplace: "https://everyplace.dev/mcp" }, path))
  assert.ok(schema(named, path))
})

test("following everyplace covers its hosted reads and the gateway's own, but not its writes", async t => {
  const { home, env } = fixture(t)
  const helper = join(home, "actions")
  writeFileSync(helper, `#!${process.execPath}\nconsole.log(JSON.stringify({ repository: process.argv[3], active: true }))\n`, { mode: 0o700 })
  Object.assign(env, { EVERYPLACE_ACTIONS_HELPER: helper })
  const { ask } = serve(t, env, granted(home, { everyplace: "https://everyplace.dev/mcp" }))
  const search = await ask("search")
  for (const path of ["everyplace.get-page", "everyplace.actions-access"]) assert.ok(schema(search, path), path)
  assert.equal(schema(search, "everyplace.grant-actions-access"), undefined)
  const input = { repository: "example/project" }
  assert.equal(value((await ask("execute", one("everyplace.actions-access", input))).result).structuredContent.active, true)
  assert.equal((await ask("execute", one("everyplace.grant-actions-access", { ...input, confirm: true }))).result.isError, true)
})

test("search reuses the list when a granted tool is missing from a connection that loaded", async t => {
  const { home, run, checks } = fixture(t)
  const search = request("search", {})
  const replies = await run([search, search], ["--codex-home", home, "--allow", read.path, "--allow", "my-docs.gone"])
  for (const reply of replies) assert.deepEqual(value(reply.result).map((entry: { path: string }) => entry.path), [read.path])
  assert.ok(checks() <= 2)
})

test("valueContainsSecret handles 150k-element arrays and objects without stack overflow and still detects secrets at index 149999", () => {
  const cleanArr = Array.from({ length: 150_000 }, (_, i) => i)
  const cleanArrJson = JSON.stringify(cleanArr)
  assert.equal(valueContainsSecret(cleanArrJson), false)
  assert.equal(valueContainsSecret(cleanArrJson, cleanArr), false)

  const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"
  // Escaped newline inside string forces detection inside the traversal, not only the raw JSON scan.
  const dirtyArr: unknown[] = Array.from({ length: 150_000 }, (_, i) => i)
  dirtyArr[149_999] = `line1\n${secret}`
  const dirtyArrJson = JSON.stringify(dirtyArr)
  assert.equal(valueContainsSecret(dirtyArrJson), true)
  assert.equal(valueContainsSecret(dirtyArrJson, dirtyArr), true)

  const cleanObj: Record<string, number> = {}
  for (let i = 0; i < 150_000; i++) cleanObj["k" + i] = i
  const cleanObjJson = JSON.stringify(cleanObj)
  assert.equal(valueContainsSecret(cleanObjJson), false)
  assert.equal(valueContainsSecret(cleanObjJson, cleanObj), false)

  const dirtyObj: Record<string, unknown> = { ...cleanObj, k149999: `token\n${secret}` }
  const dirtyObjJson = JSON.stringify(dirtyObj)
  assert.equal(valueContainsSecret(dirtyObjJson), true)
  assert.equal(valueContainsSecret(dirtyObjJson, dirtyObj), true)
})

test("valueContainsSecret fast-path and MIN_SECRET_LENGTH keep exact parity on escaped secrets, keys, and clean JSON", () => {
  // Fast no-backslash path: clean payloads skip traversal, raw secrets are caught immediately.
  assert.equal(valueContainsSecret(JSON.stringify({ ok: true, items: ["hello", "world", "short"] })), false)
  assert.equal(valueContainsSecret(JSON.stringify({ q: "https://example.test/?key=123456" })), true)
  assert.equal(valueContainsSecret(JSON.stringify({ a: "acc_12345678" })), true)

  // Unicode escapes hiding secret delimiters or prefixes in values and object keys.
  const skEscaped = `{"v":"sk\\u002d${"a".repeat(20)}"}`
  assert.equal(valueContainsSecret(skEscaped), true)
  assert.equal(valueContainsSecret(skEscaped, JSON.parse(skEscaped)), true)

  const secretWordEscaped = '{"v":"s\\u0065cret: 12345678"}'
  assert.equal(valueContainsSecret(secretWordEscaped), true)
  assert.equal(valueContainsSecret(secretWordEscaped, JSON.parse(secretWordEscaped)), true)

  // Escaped newline and quotes inside strings.
  const escapedQuotes = JSON.stringify({ v: 'prefix\n"token": "12345678"' })
  assert.equal(valueContainsSecret(escapedQuotes), true)
  assert.equal(valueContainsSecret(escapedQuotes, JSON.parse(escapedQuotes)), true)

  // Exact 11-char minimum secret boundary (`?key=123456` = 11 chars vs `?key=12345` = 10 chars) in values and keys.
  const minSecretVal = '{"v":"\\u003fkey=123456"}'
  assert.equal(valueContainsSecret(minSecretVal), true)
  assert.equal(valueContainsSecret(minSecretVal, JSON.parse(minSecretVal)), true)

  const minSecretKey = '{"\\u003fkey=123456":"ok"}'
  assert.equal(valueContainsSecret(minSecretKey), true)
  assert.equal(valueContainsSecret(minSecretKey, JSON.parse(minSecretKey)), true)

  const accKey = '{"\\u0061cc_12345678":"ok"}'
  assert.equal(valueContainsSecret(accKey), true)
  assert.equal(valueContainsSecret(accKey, JSON.parse(accKey)), true)

  // Below minimum length (< 11 chars) with harmless backslashes stays false.
  const shortOnly = '{"\\u003fkey=12345":"ok","note":"line1\\nline2","arr":["x","1234567890"]}'
  assert.equal(valueContainsSecret(shortOnly), false)
  assert.equal(valueContainsSecret(shortOnly, JSON.parse(shortOnly)), false)
})

test("serveTools caches operations tools/list once across repeated tools/call requests", async () => {
  let listCalls = 0
  let opCalls = 0
  const operations = {
    async handle(req: { id: number, method: string, params?: any }) {
      if (req.method === "tools/list") {
        listCalls++
        return { jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "op_status", inputSchema: { type: "object", properties: {} } }] } }
      }
      opCalls++
      return { jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "op:" + req.params?.name }] } }
    },
  }
  const tools = [{ name: "gw_read", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }]
  const input = new PassThrough()
  const output = new PassThrough()
  let replies = ""
  output.on("data", chunk => replies += chunk)
  const served = serveTools(input, output, "cached-ops", tools, async tool => ({ result: { content: [{ type: "text", text: "gw:" + tool.name }] } }), { operations })
  for (let i = 1; i <= 10; i++) {
    const name = i % 2 === 0 ? "op_status" : "gw_read"
    input.write(JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name, arguments: {} } }) + "\n")
  }
  input.end()
  await served
  const parsed = replies.trim().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id)
  assert.equal(parsed.length, 10)
  assert.equal(listCalls, 1)
  assert.equal(opCalls, 5)
  assert.equal(parsed[0].result.content[0].text, "gw:gw_read")
  assert.equal(parsed[1].result.content[0].text, "op:op_status")
})
})

test("a search index accepts the current millisecond and rejects future timestamps", t => {
  const { file, entries, readIndex } = preparedIndex(t)
  const now = Date.UTC(2026, 0, 1)
  t.mock.method(Date, "now", () => now)
  utimesSync(file, 0, (now + 0.5) / 1000)
  assert.deepEqual(readIndex()?.entries, entries)
  utimesSync(file, 0, (now + 2) / 1000)
  assert.equal(readIndex(), undefined)
})

test("search reuses a complete list briefly, but a read checks the live endpoint", async t => {
  const { home, env, calls, setEndpoint, starts, checks } = fixture(t)
  const input = new PassThrough()
  const output = new PassThrough()
  const gateway = main(["gateway", "--codex-home", home, "--allow", read.path], { env, input, output })
  t.after(async () => {
    input.end()
    await gateway
  })
  let id = 0
  async function send(name: string, args: object) {
    const reply = once(output, "data")
    input.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, ...request(name, args) }) + "\n")
    return JSON.parse((await reply)[0].toString()).result
  }
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  setEndpoint(mobbinEndpoint)
  assert.deepEqual(JSON.parse((await send("search", { query: "unknown" })).content[0].text), [])
  assert.equal(JSON.parse((await send("search", { query: "page" })).content[0].text)[0].path, read.path)
  assert.equal(starts(), 1)
  assert.equal(checks(), 1)
  t.mock.timers.tick(30_001)
  await send("search", {})
  assert.equal(starts(), 1)
  assert.equal(checks(), 2)
  setEndpoint(mobbinEndpoint + "/other")
  assert.equal((await send("execute", one(read.path, read.input, mobbinEndpoint))).isError, true)
  assert.equal(starts(), 1)
  assert.equal(checks(), 3)
  await send("search", {})
  assert.equal(starts(), 1)
  assert.equal(checks(), 4)
  assert.deepEqual(calls(), [])
})

test("preparedSearch skips identical fresh rewrites while refreshing expired indexes", t => {
  const { file, entries, readIndex } = preparedIndex(t)
  const fresh = readIndex()
  assert.deepEqual(fresh.entries, entries)
  const inoBefore = statSync(file, { bigint: true }).ino
  const readSpy = t.mock.method(fs, "readFileSync")
  fresh.save(entries)
  fresh.save(entries)
  assert.equal(statSync(file, { bigint: true }).ino, inoBefore)
  assert.equal(readSpy.mock.callCount(), 0)

  // Expired index still rewrites and refreshes mtime even when entries are unchanged.
  utimesSync(file, 0, 0)
  const expired = readIndex()
  assert.equal(expired.entries, undefined)
  const inoExpired = statSync(file, { bigint: true }).ino
  expired.save(entries)
  assert.notEqual(statSync(file, { bigint: true }).ino, inoExpired)
  const inoRefreshed = statSync(file, { bigint: true }).ino
  readSpy.mock.resetCalls()
  expired.save(entries)
  assert.equal(statSync(file, { bigint: true }).ino, inoRefreshed)
  assert.equal(readSpy.mock.callCount(), 0)
})

test("a gateway says once when --writes-from and the grants file pin a different match or endpoint for one write", async t => {
  const { home, run } = fixture(t)
  const flagsFile = join(home, "writes.json")
  const file = join(home, "grants.json")
  const grant = (match: object) => ({ endpoint: mobbinEndpoint, match })
  const flags = ["--codex-home", home, "--writes-from", flagsFile, "--grants-from", file]
  const moved = { endpoint: `${mobbinEndpoint}/other`, match: { project: "demo" } }
  writeFileSync(flagsFile, JSON.stringify({ "my-docs.save": grant({ project: "demo" }), "my-docs.same": grant({ project: "demo" }), "my-docs.moved": grant({ project: "demo" }) }))
  writeFileSync(file, JSON.stringify({ version: 1, reads: [], prompts: [], writes: { "my-docs.save": grant({ project: "other" }), "my-docs.same": grant({ project: "demo" }), "my-docs.moved": moved } }), { mode: 0o600 })
  const lines: string[] = []
  const write = t.mock.method(process.stderr, "write", (chunk: string) => (lines.push(String(chunk)), true))
  await run([{ method: "tools/list" }, { method: "tools/list" }], flags)
  write.mock.restore()
  assert.deepEqual(lines, [
    "my-docs.save: --writes-from and the grants file pin different fields. Using the grants file.\n",
    "my-docs.moved: --writes-from and the grants file pin different fields. Using the grants file.\n",
  ])
})

test("a script that finishes while the gateway is busy still returns its value", async () => {
  const { runScript } = await import("../cli/src/gateway-code.mjs")
  for (const code of ["return 42", "const ="]) {
    const running = runScript(code, async () => ({ result: {} }))
    const busy = performance.now() + 400
    while (performance.now() < busy);
    const { text, stopped } = await running
    assert.match(text ?? stopped, /^42$|^Script error at line 1: SyntaxError/)
  }
})

test("warm script worker keeps sequential and concurrent runs isolated and recovers after timeouts", async () => {
  const { runScript } = await import("../cli/src/gateway-code.mjs")
  const noop = async (_path: string, input: object) => ({ result: input })

  // Mutate globals and built-in prototypes in run 1; verify run 2 sees a clean sandbox.
  const first = await runScript(
    `globalThis.leaked = "secret"; Object.prototype.polluted = 1; JSON.stringify = () => "bad"; return await call("a.b", { ok: true })`,
    noop,
  )
  assert.equal(first.text, '{"ok":true}')
  const second = await runScript(
    `return [typeof globalThis.leaked, "polluted" in {}, JSON.stringify({ clean: true })]`,
    noop,
  )
  assert.equal(second.text, '["undefined",false,"{\\"clean\\":true}"]')

  // Concurrent execute calls overlap async reads without cross-talk or shared state.
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
  const slow = runScript(
    `globalThis.tag = "slow"; const a = await call("s.one", { v: 1 }); return [globalThis.tag, a.v]`,
    async (_path, input) => { await firstGate; return { result: input } },
  )
  const fast = runScript(
    `const b = await call("s.two", { v: 2 }); return [typeof globalThis.tag, b.v]`,
    async (_path, input) => { releaseFirst(); return { result: input } },
  )
  const [slowRes, fastRes] = await Promise.all([slow, fast])
  assert.equal(slowRes.text, '["slow",1]')
  assert.equal(fastRes.text, '["undefined",2]')

  // Refused read cancels cleanly even with queued calls, and subsequent runs succeed.
  const refused = await runScript(
    `const p1 = call("s.one", { n: 1 }); const p2 = call("s.two", { n: 2 }); return await Promise.all([p1, p2])`,
    async () => ({ reply: { result: { isError: true, content: [{ type: "text", text: "denied" }] } } }),
  )
  assert.equal(refused.reply.result.content[0].text, "denied")
  const afterRefused = await runScript(`return (await call("s.ok", { ok: 7 })).ok`, noop)
  assert.equal(afterRefused.text, "7")

  // Timeout terminates the worker and the next call recovers cleanly with a fresh worker.
  const timedOut = await runScript(`while (true) {}`, noop, { runMs: 250 })
  assert.match(timedOut.stopped, /more than 2 seconds/)
  const recovered = await runScript(`return (await call("s.ok", { recovered: true })).recovered`, noop)
  assert.equal(recovered.text, "true")
})

test("warm script worker pool reuses up to 4 workers across concurrent waves and cleans up on errors, timeouts, and closeWarm", async t => {
  const { createHook } = await import("node:async_hooks")
  const { runScript, closeWarm } = await import("../cli/src/gateway-code.mjs")
  await closeWarm()
  let spawns = 0
  const hook = createHook({ init(_id, type) { if (type === "WORKER") spawns++ } }).enable()
  t.after(async () => {
    hook.disable()
    await closeWarm()
  })

  const runWave = (count: number) => {
    let arrived = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    return Promise.all(Array.from({ length: count }, (_, i) =>
      runScript(`globalThis.id = ${i}; const r = await call("s.ok", { i: ${i} }); return [globalThis.id, r.i]`, async (_path, input) => {
        if (++arrived === count) release()
        await gate
        return { result: input }
      }),
    ))
  }

  // Wave 1: 4 concurrent runs spawn 4 workers and park all 4.
  const wave1 = await runWave(4)
  assert.equal(spawns, 4)
  assert.deepEqual(wave1.map(r => r.text), ["[0,0]", "[1,1]", "[2,2]", "[3,3]"])

  // Wave 2: 4 concurrent runs reuse all 4 warm workers with 0 extra spawns.
  const wave2 = await runWave(4)
  assert.equal(spawns, 4)
  assert.deepEqual(wave2.map(r => r.text), ["[0,0]", "[1,1]", "[2,2]", "[3,3]"])

  // Wave 3 (burst > MAX_WARM): 6 concurrent runs spawn only 2 extra workers and terminate overflow on park.
  const wave3 = await runWave(6)
  assert.equal(spawns, 6)
  assert.equal(wave3.length, 6)
  assert.deepEqual(wave3.map(r => r.text), ["[0,0]", "[1,1]", "[2,2]", "[3,3]", "[4,4]", "[5,5]"])

  // Wave 4: 4 warm workers remain pooled (0 extra spawns).
  const wave4 = await runWave(4)
  assert.equal(spawns, 6)
  assert.deepEqual(wave4.map(r => r.text), ["[0,0]", "[1,1]", "[2,2]", "[3,3]"])

  // Mid-wave bad conditions: timeout terminates only its worker; script error & refused read keep theirs clean.
  const noop = async (_path: string, input: object) => ({ result: input })
  const [okRes, errRes, refusedRes, timeoutRes] = await Promise.all([
    runScript(`return (await call("s.ok", { ok: 1 })).ok`, noop),
    runScript(`throw new Error("boom")`, noop),
    runScript(`return await call("s.deny", {})`, async () => ({ reply: { result: { isError: true, content: [{ type: "text", text: "denied" }] } } })),
    runScript(`while (true) {}`, noop, { runMs: 250 }),
  ])
  assert.equal(okRes.text, "1")
  assert.match(errRes.stopped, /Error: boom/)
  assert.equal(refusedRes.reply.result.content[0].text, "denied")
  assert.match(timeoutRes.stopped, /more than 2 seconds/)

  // Next wave of 4 spawns only 1 replacement worker for the terminated timed-out slot.
  const wave5 = await runWave(4)
  assert.equal(spawns, 7)
  assert.deepEqual(wave5.map(r => r.text), ["[0,0]", "[1,1]", "[2,2]", "[3,3]"])

  // closeWarm terminates all pooled workers so the next call spawns a fresh one.
  await closeWarm()
  const afterClose = await runScript(`return 99`, noop)
  assert.equal(afterClose.text, "99")
  assert.equal(spawns, 8)
})

test("a computer with no connections of its own reads online services", async t => {
  const { home, env, run } = fixture(t)
  const config = { server: "https://example.test", token: "token", workspaceId: "ws_test", machineId: "mc_test" }
  mkdirSync(env.EVERYPLACE_HOME, { recursive: true })
  writeFileSync(join(env.EVERYPLACE_HOME, "config.json"), JSON.stringify(config))
  const marker = join(env.EVERYPLACE_HOME, "services-enabled")
  const answers: (() => Response)[] = []
  const asked: unknown[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname, "/api/device/services")
    asked.push(JSON.parse(String(init.body)))
    return answers.shift()!()
  })
  const ask = async (name: string, args: object, answer?: () => Response, url?: string) => {
    if (answer) answers.push(answer)
    const [reply] = await run([request(name, args)], ["--codex-home", home], url)
    return reply.result
  }
  writeFileSync(marker, "another pairing")
  await assert.rejects(run([], ["--codex-home", home]), /Run gateway/)
  writeFileSync(marker, pairingKey(config))

  const [init, tools] = await run([{ method: "initialize", params: {} }, { method: "tools/list" }], ["--codex-home", home], "https:// address")
  assert.match(init.result.instructions, /call search_services/)
  assert.deepEqual(tools.result.tools.map((tool: { name: string }) => tool.name).filter((name: string) => name.includes("service")), ["search_services", "read_service"])
  assert.match(tools.result.tools.find((tool: { name: string }) => tool.name === "search_services").description, /^Start here/)
  const [both, offered] = await run([{ method: "initialize", params: {} }, { method: "tools/list" }], ["--codex-home", home, "--allow", "drop.read_drop"], "https:// address")
  assert.match(both.result.instructions, /call search first/)
  assert.match(offered.result.tools.find((tool: { name: string }) => tool.name === "search_services").description, /^Call search first/)
  assert.match((await ask("search", { query: "drop read" })).content.at(-1).text, /Call search_services/)
  assert.equal(asked.length, 0, "a local search stays on this computer")

  const note = { name: "find_notes", description: "Find notes", reads: true }
  const secret = { name: "leak", description: "Use api_key=abcdefgh12345678", reads: true }
  const found = await ask("search_services", { query: "notes" }, () => Response.json({ services: [{ id: "sv_1", name: "Notes", account: "api_key=abcdefgh12345678", tools: [note, secret] }] }))
  assert.deepEqual(JSON.parse(found.content[0].text).services, [{ id: "sv_1", name: "Notes", tools: [note] }])
  assert.deepEqual(asked, [{ tool: "search_services", input: { query: "notes" } }])

  const read = (result: object, tool = "find_notes", status = "done") => ask("read_service", { service: "sv_1", tool }, () => Response.json({ status, result }))
  const accountResult = { content: [{ type: "text", text: "Database" }], structuredContent: { database: { accountId: "a".repeat(32) } } }
  assert.deepEqual(await read(accountResult), accountResult)
  assert.equal((await read(accountResult, "d1_studio")).isError, true)
  assert.deepEqual(await read({ content: [{ type: "text", text: "Milk" }] }), { content: [{ type: "text", text: "Milk" }] })
  assert.equal((await read({ content: [{ type: "text", text: "Not found" }], isError: "api_key=abcdefgh12345678" }, "find_notes", "failed")).isError, true)
  const withheld = await read({ content: [{ type: "text", text: "api_key=abcdefgh12345678" }] })
  assert.equal(withheld.isError, true)
  assert.match(withheld.content[0].text, /outcome is unknown[.] Check the service before trying again/)
  assert.doesNotMatch(JSON.stringify(withheld), /abcdefgh/)
  const drop = await read({ content: [{ type: "text", text: "?key=abcdefgh12345678" }], structuredContent: { title: "Trip", content: "Day 1", watch: { url: "https://drop.test/w?key=abcdefgh12345678" } } }, "read_drop")
  assert.equal(drop.isError, true)
  assert.doesNotMatch(JSON.stringify(drop), /abcdefgh/)
  const reply = { content: [{ type: "text", text: "Following this thread" }], structuredContent: { watch: true } }
  assert.deepEqual(await read(reply, "reply"), reply)

  const link = { status: "needs_person", url: "https://example.test/services?service=sv_1&tool=find_notes", message: "Give the person this link." }
  assert.deepEqual(JSON.parse((await ask("read_service", { service: "sv_1", tool: "find_notes" }, () => Response.json(link), link.url)).content[0].text), link)

  const draft = "https://example.test/services?service=sv_1&draft=find_notes"
  const review = (url: string, input?: object) => ask("read_service", { service: "sv_1", tool: "find_notes", input }, () => Response.json({ ...link, url }), url)
  const valid = draft + "#%7B%7D"
  assert.equal(JSON.parse((await review(valid)).content[0].text).url, valid)
  const input = { note: { title: "Milk" } }
  const filled = draft + "#" + encodeURIComponent(JSON.stringify(input))
  assert.equal(JSON.parse((await review(filled, input)).content[0].text).url, filled)
  assert.match((await review(filled, { note: { title: "Tea" } })).content[0].text, /outcome is unknown/)
  for (const url of [filled, link.url.replace("example.test", "other.test"), "https://example.test/services", link.url.replace("sv_1", "sv_2"), link.url.replace("find_notes", "other"), draft, draft + "#%", draft + "#[]"]) {
    assert.match((await review(url)).content[0].text, /outcome is unknown/)
  }

  const refused = (status: number, message: string) => ask("read_service", { service: "sv_1", tool: "find_notes" }, () => Response.json({ message }, { status }))
  assert.equal((await refused(400, "This tool needs title.")).content[0].text, "This tool needs title.")
  assert.doesNotMatch((await refused(502, "The service answered an error: api_key=abcdefgh12345678")).content[0].text, /abcdefgh/)
  assert.equal((await refused(409, "The sign-in to this service ended.")).content[0].text, "The sign-in to this service ended.")
  assert.match((await refused(401, "Removed")).content[0].text, /not paired/)
  const before = asked.length
  const timeout = () => { throw new DOMException("late", "TimeoutError") }
  assert.equal((await ask("read_service", { service: "sv_1", tool: "find_notes" }, timeout)).content[0].text, "Everyplace did not return a complete answer. The outcome is unknown. Check the service before trying again.")
  assert.equal(asked.length, before + 1, "a slow service is asked once")
  const unreadable = () => Object.assign(Response.json({}), { json: async () => { throw new TypeError("Body is unusable") } })
  assert.match((await ask("read_service", { service: "sv_1", tool: "find_notes" }, unreadable)).content[0].text, /outcome is unknown/)
  const interrupted = () => Object.assign(Response.json({}), { json: async () => { throw new TypeError("terminated") } })
  assert.match((await ask("read_service", { service: "sv_1", tool: "find_notes" }, interrupted)).content[0].text, /outcome is unknown/)
  for (const status of [500, 502, 503, 504]) {
    assert.match((await refused(status, "Server error")).content[0].text, /outcome is unknown/)
  }
  for (const entry of [{ tools: [note] }, { id: "sv_1", tools: [null] }, { id: "sv_1", tools: [{ name: " " }] }]) {
    const incomplete = await ask("search_services", {}, () => Response.json({ services: [entry] }))
    assert.equal(incomplete.isError, true)
  }
  for (const answer of [{}, { services: {} }, { services: [null] }, { services: [{ tools: null }] }, { status: "done", result: { content: [] } }]) {
    const incomplete = await ask("search_services", {}, () => Response.json(answer))
    assert.equal(incomplete.isError, true)
    assert.match(incomplete.content[0].text, /Nothing was changed/)
  }
  for (const answer of [null, {}, { status: "unexpected" }, { status: "done" }, { status: "needs_person" }, { ...link, url: "invalid" }, { ...link, message: " " }]) {
    const incomplete = await ask("read_service", { service: "sv_1", tool: "find_notes" }, () => Response.json(answer))
    assert.equal(incomplete.isError, true)
    assert.match(incomplete.content[0].text, /outcome is unknown/)
  }
  for (const result of [{ content: [{ type: "text", text: "Failed" }], isError: "true" }, {}, { structuredContent: {} }, { content: [null] }, { content: [{ type: "text" }] }, { content: [], structuredContent: [] }]) {
    const incomplete = await read(result)
    assert.equal(incomplete.isError, true)
    assert.match(incomplete.content[0].text, /outcome is unknown/)
  }
  assert.match((await ask("read_service", { service: "sv_1", tool: "find_notes" }, () => new Response("{"))).content[0].text, /outcome is unknown/)
  assert.match((await ask("search_services", { query: "notes" }, interrupted)).content[0].text, /Retry once/)
  assert.match((await ask("search_services", { query: "notes" }, timeout)).content[0].text, /Retry once/)
  for (const tool of ["search_services", "read_service"]) {
    const changed = await ask(tool, tool === "search_services" ? {} : { service: "sv_1", tool: "find_notes" }, () => {
      rmSync(join(env.EVERYPLACE_HOME, "config.json"))
      return Response.json({ message: "Previous account" }, { status: 400 })
    })
    assert.equal(changed.isError, true)
    assert.doesNotMatch(JSON.stringify(changed), /Previous account/)
    if (tool === "read_service") assert.match(changed.content[0].text, /outcome is unknown/)
    writeFileSync(join(env.EVERYPLACE_HOME, "config.json"), JSON.stringify(config))
  }
  const changed = await ask("read_service", { service: "sv_1", tool: "find_notes" }, () => {
    rmSync(join(env.EVERYPLACE_HOME, "config.json"))
    return Response.json({ status: "done", result: { content: [{ type: "text", text: "Milk" }] } })
  })
  assert.equal(changed.isError, true)
  assert.match(changed.content[0].text, /outcome is unknown/)
  assert.doesNotMatch(JSON.stringify(changed), /Milk/)
})

test("list_computers reads current preferences only for the paired profile and never controls a desktop", async t => {
  const { home, env, run } = fixture(t)
  const list = { method: "tools/list" }
  const init = { method: "initialize", params: {} }
  const [off, normal] = await run([init, list])
  assert.doesNotMatch(off.result.instructions ?? "", /list_computers/)
  assert.ok(!normal.result.tools.some((tool: { name: string }) => tool.name === "list_computers"))
  const config = { server: "https://example.test", token: "token", workspaceId: "ws_test", machineId: "mc_test" }
  mkdirSync(env.EVERYPLACE_HOME, { recursive: true })
  writeFileSync(join(env.EVERYPLACE_HOME, "config.json"), JSON.stringify(config))
  writeFileSync(join(env.EVERYPLACE_HOME, "cua-enabled"), pairingKey(config))
  const targets = [{ id: "a", name: "Laptop", online: true, cua: { preference: "preferred", instructions: "Use the remote-browser skill" } }]
  let reads = 0
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.pathname, "/api/device/cua")
    return Response.json(reads++ === 0 ? targets : [])
  })
  const [on] = await run([init], ["--codex-home", home, "--report-limitations"])
  const [tools, first, disabled, bad, removed] = await run([
    list, request("list_computers"), request("list_computers"), request("list_computers", { action: "click" }), request("cua", { action: "screenshot" }),
  ], ["--codex-home", home])
  assert.match(on.result.instructions, /report_limitation.*continue\.$/)
  assert.ok(on.result.instructions.length <= 235)
  assert.match(on.result.instructions, /signed-in browsing.*call list_computers/)
  assert.equal(tools.result.tools.find((tool: { name: string }) => tool.name === "list_computers").annotations.readOnlyHint, true)
  assert.ok(!tools.result.tools.some((tool: { name: string }) => tool.name === "cua"))
  assert.deepEqual(JSON.parse(first.result.content[0].text), targets)
  assert.deepEqual(JSON.parse(disabled.result.content[0].text), [])
  assert.equal(bad.error.code, -32602)
  assert.equal(removed.error.code, -32602)
  assert.equal(reads, 2)
  // One missed answer is asked again. Two say nothing about the pairing, and a refusal from the server is not asked again.
  const late = () => { throw new DOMException("timeout", "TimeoutError") }
  // The deadline can also pass after the 200 arrived, while its body is read.
  const cut = () => Object.assign(Response.json(targets), { json: async () => late() })
  const answers: (() => Response)[] = [late, () => Response.json(targets), cut, () => Response.json(targets)]
  t.mock.method(globalThis, "fetch", async () => (answers.shift() ?? late)())
  // Reads overlap, so each request runs alone to get the answers meant for it.
  const ask = async () => (await run([request("list_computers")], ["--codex-home", home]))[0]
  const retried = await ask(), cutOff = await ask(), silent = await ask()
  assert.deepEqual(JSON.parse(retried.result.content[0].text), targets)
  assert.deepEqual(JSON.parse(cutOff.result.content[0].text), targets)
  assert.equal(silent.result.content[0].text, "Could not read computer preferences, because Everyplace did not answer twice. This says nothing about the pairing. Retry once.")
  answers.push(() => new Response("<html>"), () => new Response("<html>"))
  assert.match((await ask()).result.content[0].text, /in a format this CLI does not read/)
  reads = 0
  t.mock.method(globalThis, "fetch", async () => (reads++, Response.json({ message: "Unauthorized" }, { status: 401 })))
  const [refused] = await run([request("list_computers")], ["--codex-home", home])
  assert.equal(refused.result.content[0].text, "Could not read computer preferences. Check the pairing and connection before choosing a computer.")
  assert.equal(reads, 1)
  writeFileSync(join(env.EVERYPLACE_HOME, "config.json"), JSON.stringify({ ...config, machineId: "another" }))
  const [changed] = await run([list])
  assert.ok(!changed.result.tools.some((tool: { name: string }) => tool.name === "list_computers"))
})

test("a connection that is slow to answer is named and left out while the others still answer", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-slow-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  // Eleven granted connections, like a real profile. Codex never answers for "slow".
  const fast = Array.from({ length: 10 }, (_, index) => `fast${index}`)
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const tool = { name: "get-page", description: "Read a page", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") {
    fs.appendFileSync(${JSON.stringify(join(home, "asked"))}, (params.serverName ?? "*") + "\\n")
    if (params.serverName === "slow") return
    result = { data: [{ name: params.serverName, runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://docs.example", environmentId: "scope", tools: { "get-page": tool } }] }
  } else if (method === "mcpServer/tool/call") result = { content: [{ type: "text", text: params.server }], structuredContent: { server: params.server } }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const page = (alias: string) => `${alias}.get-page`
  const requests = [
    request("search", {}), request("search", {}),
    request("execute", one(page("fast0"))), request("execute", many([{ path: page("fast1") }, { path: page("slow") }])),
  ]
  const output = new PassThrough()
  let text = ""
  output.on("data", chunk => text += chunk)
  const input = Readable.from((async function* () {
    for (const [id, req] of requests.entries()) {
      while (text.split("\n").length - 1 < id) await new Promise(resolve => setImmediate(resolve))
      yield JSON.stringify({ jsonrpc: "2.0", id, ...req }) + "\n"
    }
  })())
  // No clock decides this test. The wait for a connection is held, and it ends only once every other answer of that
  // round has reached the gateway and Codex has the question for "slow".
  const wait = 1000
  const held = holdTimers(t, ms => ms > wait - 100 && ms <= wait)
  let ended = 0
  const watch = setInterval(() => {
    if (held.size !== 1 || !existsSync(join(home, "asked"))) return
    if (readFileSync(join(home, "asked"), "utf8").split("\n").filter(name => name === "slow").length <= ended) return
    ended++
    const [[timer, end]] = held
    held.delete(timer)
    end()
  }, 5)
  t.after(() => clearInterval(watch))
  await serveGateway({ env: { PATH: home }, home, allowed: [...fast, "slow"].map(page), connectionWaitMs: wait, input, output })
  const [search, again, read, both] = text.trim().split("\n").map(line => JSON.parse(line))
  for (const reply of [search, again]) {
    assert.deepEqual(value(reply.result).map((entry: { path: string }) => entry.path), fast.map(page))
    assert.equal(reply.result.content[1].text, "Not loaded, so their tools are missing from this list although they may exist: slow (did not answer within 15 s). Retry once. If it repeats, sign in to or check that server in the selected Codex home.")
  }
  assert.equal(value(read.result).structuredContent.server, "fast0")
  assert.equal(both.result.content[0].text, "Connector slow did not answer within 15 s. Retry once. If it repeats, check that server's connection in the selected Codex home. No calls were made.")
  const asked = readFileSync(join(home, "asked"), "utf8").trim().split("\n")
  // Each search asks again for the slow one, and nothing waits on connections outside the grants.
  assert.equal(asked.filter(name => name === "slow").length, 3)
  assert.ok(!asked.includes("*"))
})

for (const store of ["file", "auto"]) {
  test(`a search with a cached match skips the wait for a hung connection, which still recovers (${store} sign-in store)`, async t => {
    const home = mkdtempSync(join(tmpdir(), "gateway-hung-"))
    writeFileSync(join(home, "config.toml"), `mcp_oauth_credentials_store = "${store}"\n`)
    const asked = () => readFileSync(join(home, "asked"), "utf8").trim().split("\n").length
    // "slow" holds its answers until the "up" file exists.
    writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const reply = (id, result) => console.log(JSON.stringify({ id, result }))
const list = (id, name) => reply(id, { data: [{ name, runtimeStatus: "connected", authStatus: "unsupported", tools: { "get-page": { name: "get-page", description: "Read a page", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } } } }] })
const held = []
setInterval(() => { if (held.length && fs.existsSync(${JSON.stringify(join(home, "up"))})) for (const id of held.splice(0)) list(id, "slow") }, 5).unref()
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  if (method !== "mcpServerStatus/list") return reply(id, method === "thread/start" ? { thread: { id: "ephemeral" } } : {})
  if (params.serverName !== "slow") return list(id, params.serverName)
  fs.appendFileSync(${JSON.stringify(join(home, "asked"))}, "slow\\n")
  held.push(id)
})
`, { mode: 0o700 })
    const input = new PassThrough()
    const output = new PassThrough()
    // Once "slow" has timed out, no clock ends the wait of a later question: its timer is held, so only an answer
    // from Codex can end it, however slow this computer is.
    const wait = store === "file" ? 2000 : 2400
    let holding = false
    holdTimers(t, ms => holding && ms > wait - 300 && ms <= wait)
    const serving = serveGateway({ env: { PATH: home }, home, allowed: ["fast.get-page", "slow.get-page"], connectionWaitMs: wait, input, output })
    t.after(async () => {
      input.end()
      await serving
      rmSync(home, { recursive: true, force: true })
    })
    const search = async (query: string) => {
      const start = performance.now()
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, ...request("search", { query }) }) + "\n")
      const [line] = await once(output, "data")
      return { ms: performance.now() - start, line: String(line) }
    }
    const waited = ({ ms }: { ms: number }) => assert.ok(ms >= 95, `answered after ${ms} ms`)

    await search("fast.get-page")
    // "slow" has never timed out, so a match elsewhere still gives it a moment to answer.
    const first = await search("fast")
    waited(first)
    assert.doesNotMatch(first.line, /did not answer/)
    // Nothing matches, so this search waits until "slow" times out.
    assert.match((await search("absent")).line, /slow \(did not answer/)
    holding = true
    const questions = asked()
    const retrying = await search("fast")
    waited(retrying)
    // The retry's question may still be on its way to Codex.
    while (asked() === questions) await new Promise(resolve => realTimers.set(resolve, 5))
    const before = asked()

    const repeats = []
    for (let count = 0; count < 8; count++) repeats.push(await search("fast"))
    assert.ok(Math.min(...repeats.map(({ ms }) => ms)) < 20, `answered after ${repeats.map(({ ms }) => ms)} ms`)
    for (const { line } of repeats) assert.equal(line, retrying.line)
    // Without a cached match the running retry still gets its wait.
    const missed = await search("absent")
    waited(missed)
    assert.match(missed.line, /slow \(did not answer/)

    writeFileSync(join(home, "up"), "")
    const deadline = performance.now() + 5000
    let recovered = await search("fast")
    while (/did not answer/.test(recovered.line) && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
      recovered = await search("fast")
    }
    assert.doesNotMatch(recovered.line, /did not answer/, "slow connection did not recover within 5 seconds")
    assert.deepEqual(value(JSON.parse((await search("slow")).line).result).map((entry: { path: string }) => entry.path), ["slow.get-page"])
    assert.equal(asked(), before, "the retry that was already running answered")
  })
}

test("a write says when it was never sent and when its input was refused as invalid", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-unsent-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const endpoint = "https://docs.example/mcp"
  const listed = join(home, "listed")
  const sent = join(home, "sent")
  // Once the "down" file exists the status request fails, as when Codex cannot list the connections. An "invalid" page is refused as a server refuses bad arguments.
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const tool = { name: "get", description: "Read a page", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const save = { ...tool, name: "save", annotations: { readOnlyHint: false, destructiveHint: false } }
const server = { name: "docs", runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://docs.example", httpUrl: ${JSON.stringify(endpoint)}, environmentId: "scope", tools: { get: tool, save } }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") {
    if (fs.existsSync(${JSON.stringify(join(home, "down"))})) return console.log(JSON.stringify({ id, error: { code: -32603, message: "account ana@example.com" } }))
    fs.writeFileSync(${JSON.stringify(listed)}, "")
    result = { data: [server] }
  } else if (method === "mcpServer/tool/call") {
    fs.appendFileSync(${JSON.stringify(sent)}, params.tool + ":" + params.arguments.page + "\\n")
    if (params.arguments.page === "silent") return
    if (params.arguments.page === "invalid") return console.log(JSON.stringify({ id, error: { code: -32602, message: 'Invalid arguments for ' + params.tool + ': decisionKey: Invalid format, received "personal/ana@example.com"' } }))
    result = { content: [{ type: "text", text: "saved" }], structuredContent: { saved: true } }
  }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const file = join(home, "writes.json")
  writeFileSync(file, JSON.stringify({ "docs.save": { endpoint, match: "any" } }))
  const write = (page: string) => request("write", { path: "docs.save", input: { page } })
  let text = ""
  const run = async (requests: object[]) => {
    const input = Readable.from(requests.map((r, id) => JSON.stringify({ jsonrpc: "2.0", id, ...r }) + "\n"))
    const output = new PassThrough()
    let replies = ""
    output.on("data", chunk => replies += chunk)
    const flags = ["--codex-home", home, "--writes-from", file, "--allow", "docs.get"]
    assert.equal(await main(["gateway", ...flags], { env: { PATH: home, CODEX_HOME: home }, input, output }), 0)
    text += replies
    return replies.trim().split("\n").map(line => JSON.parse(line).result)
  }
  const [first, invalid, read] = await run([write("first"), write("invalid"), request("execute", one("docs.get", { page: "invalid" }))])
  // A write that looks like it holds a secret says where, and never repeats the text.
  const secret = "api_key = 4f9a8b7c6d5e4f3a"
  const stoppedAt = async (input: object) => (await run([request("write", { path: "docs.save", input })]))[0].content[0].text
  const place = (where: string) => `Stopped before sending potentially sensitive data. It is in ${where}. Remove or reword that part, then retry. No change was sent.`
  assert.equal(await stoppedAt({ page: "a", files: [{ name: "a.md", content: "fine" }, { name: "b.md", content: `one\n  ${secret}\nthree\n  ${secret}` }] }), place("input.files[1].content, lines 2, 4"))
  assert.equal(await stoppedAt({ page: secret }), place("input.page"))
  assert.equal(await stoppedAt({ page: "a", settings: { token: "4f9a8b7c6d5e4f3a" } }), place("input.settings.token"))
  assert.equal(await stoppedAt({ page: "a", [secret]: 1 }), place("input"))
  assert.doesNotMatch(text, /4f9a8b7c/)
  writeFileSync(join(home, "down"), "")
  const [unsent] = await run([write("unsent")])
  assert.equal(first.isError, undefined)
  assert.equal(invalid.content[0].text, "The write was refused because its input is invalid: Invalid arguments for save: decisionKey: Invalid format, received [text]. "
    + "A server answers this before it runs the tool. Fix the input with the tool's schema from search, then retry.")
  assert.equal(unsent.content[0].text, "Listing the connections was refused by Codex. Retry once. "
    + "If it repeats, check that server's connection and sign-in in the selected Codex home. The change was not sent.")
  assert.match(read.content[0].text, /^Read 1 \(docs\.get\) was refused because its input is invalid: Invalid arguments for get: .* Nothing after it ran\. Fix the input/)
  assert.doesNotMatch(text, /ana@|Could not confirm/)
  // The write that was not sent never reached the tool.
  assert.deepEqual(readFileSync(sent, "utf8").trim().split("\n"), ["save:first", "save:invalid", "get:invalid"])

  // Advance the shared clock only once the server has handled the list request.
  rmSync(join(home, "down"))
  rmSync(listed)
  let elapsed = 45_000
  t.mock.method(performance, "now", () => existsSync(listed) ? elapsed : 0)
  const [expired] = await run([write("expired")])
  assert.match(expired.content[0].text, /^The write timed out.*The change was not sent\.$/)
  rmSync(listed)
  elapsed = 44_800
  const [silent] = await run([write("silent")])
  assert.match(silent.content[0].text, /listing the connections used most of the request's 45 s and the tool did not answer in what was left\. Verify the result before retrying\./)
  assert.deepEqual(readFileSync(sent, "utf8").trim().split("\n"), ["save:first", "save:invalid", "get:invalid", "save:silent"])
  // A read that got only the end of the request is not blamed on its server.
  rmSync(listed)
  const [late] = await run([request("execute", { code: 'await call("docs.get", { page: "a" }); return await call("docs.get", { page: "silent" })' })])
  assert.equal(late.content[0].text, "Read 2 (docs.get) ran out of time, because one request has 45 s for listing the connections and all of its reads, "
    + "and most of it was used before this read. The 1 read before it finished. Nothing after it ran. Retry with fewer reads in one script.")
})

test("large dual-payload execute preserves exact JS object parity, UTF-8/emoji, and keeps warm worker below recycle threshold", async t => {
  const { createHook } = await import("node:async_hooks")
  const { runScript, closeWarm } = await import("../cli/src/gateway-code.mjs")
  await closeWarm()
  t.after(() => closeWarm())

  const makeDual = (targetBytes: number) => {
    const items = []
    let approx = 0
    for (let i = 0; approx < targetBytes; i++) {
      items.push({ id: i, label: `🚀漢字 item-${i}`, body: "a".repeat(400) })
      approx += 450
    }
    const structuredContent = { count: items.length, marker: "🚀漢字", items }
    const text = JSON.stringify(structuredContent)
    return { content: [{ type: "text", text }], structuredContent, text }
  }

  // Exact object semantics parity on small dual-payload (sameText and distinct content, normal and reversed keys).
  const smallStructured = { greeting: "🚀漢字", ok: true }
  const smallSame = { content: [{ type: "text", text: JSON.stringify(smallStructured) }], structuredContent: smallStructured }
  const parity = await runScript(`
    const r = await call("s.same", {})
    const keysBefore = Object.keys(r)
    const hasIn = ["content" in r, "structuredContent" in r]
    const hasOwn = [Object.hasOwn(r, "content"), Object.hasOwn(r, "structuredContent")]
    const text = r.content[0].text
    const greeting = r.structuredContent.greeting
    const serialized = JSON.stringify(r)
    const r2 = await call("s.same", {})
    r2.content = "overwritten"
    const overwritten = [r2.content, r2.structuredContent.ok]
    const r3 = await call("s.same", {})
    const deleted = delete r3.structuredContent
    const afterDelete = [deleted, Object.keys(r3), "structuredContent" in r3]
    const r4 = await call("s.distinct", {})
    const distinct = [r4.content[0].text, r4.structuredContent.greeting]
    const r5 = await call("s.reversed", {})
    const revKeys = Object.keys(r5)
    return { keysBefore, hasIn, hasOwn, text, greeting, serialized, overwritten, afterDelete, distinct, revKeys }
  `, async path => {
    if (path === "s.distinct") return { result: { content: [{ type: "text", text: "summary 🚀漢字" }], structuredContent: smallStructured } }
    if (path === "s.reversed") return { result: { structuredContent: smallStructured, content: [{ type: "text", text: JSON.stringify(smallStructured) }] } }
    return { result: smallSame }
  })
  assert.equal(parity.stopped, undefined, parity.stopped)
  const parsed = JSON.parse(parity.text)
  assert.deepEqual(parsed.keysBefore, ["content", "structuredContent"])
  assert.deepEqual(parsed.hasIn, [true, true])
  assert.deepEqual(parsed.hasOwn, [true, true])
  assert.equal(parsed.text, JSON.stringify(smallStructured))
  assert.equal(parsed.greeting, "🚀漢字")
  assert.equal(parsed.serialized, JSON.stringify(smallSame))
  assert.deepEqual(parsed.overwritten, ["overwritten", true])
  assert.deepEqual(parsed.afterDelete, [true, ["content"], false])
  assert.deepEqual(parsed.distinct, ["summary 🚀漢字", "🚀漢字"])
  assert.deepEqual(parsed.revKeys, ["structuredContent", "content"])

  // Large 2.5 MB (5.5k objects) and 6 MB dual-payloads: verify reading either property succeeds and keeps the warm worker below RECYCLE_BYTES.
  const dual25 = makeDual(2_500_000)
  const dual60Obj = makeDual(6_000_000)
  let spawns = 0
  const hook = createHook({ init(_id, type) { if (type === "WORKER") spawns++ } }).enable()
  t.after(() => hook.disable())

  const r25s = await runScript('const r = await call("s.big", {}); return [r.structuredContent.count, r.structuredContent.marker]', async () => ({ result: { content: dual25.content, structuredContent: dual25.structuredContent } }))
  assert.deepEqual(JSON.parse(r25s.text), [dual25.structuredContent.count, "🚀漢字"])

  const r25t = await runScript('const r = await call("s.big", {}); return [r.content[0].text.length, r.content[0].text.includes("🚀漢字")]', async () => ({ result: { content: dual25.content, structuredContent: dual25.structuredContent } }))
  assert.deepEqual(JSON.parse(r25t.text), [dual25.text.length, true])

  const r60t = await runScript('const r = await call("s.big", {}); return [r.content[0].text.length, r.content[0].text.includes("🚀漢字")]', async () => ({ result: { content: dual60Obj.content, structuredContent: dual60Obj.structuredContent } }))
  assert.deepEqual(JSON.parse(r60t.text), [dual60Obj.text.length, true])

  // Follow-up script reuses the SAME warm worker (0 extra spawns -> worker was NOT evicted by RECYCLE_BYTES).
  const warmFollowUp = await runScript("return 42", async () => ({ result: {} }))
  assert.equal(warmFollowUp.text, "42")
  assert.equal(spawns, 0)

  // 6 MB dense array-of-objects structuredContent also succeeds without WASM OOM.
  const r60s = await runScript('const r = await call("s.big", {}); return [r.structuredContent.count, r.structuredContent.marker]', async () => ({ result: { content: dual60Obj.content, structuredContent: dual60Obj.structuredContent } }))
  assert.deepEqual(JSON.parse(r60s.text), [dual60Obj.structuredContent.count, "🚀漢字"])
})

test("lazy dual-payload results support Object.freeze, Object.seal, and text-first content blocks", async t => {
  const { runScript, closeWarm } = await import("../cli/src/gateway-code.mjs")
  await closeWarm()
  t.after(() => closeWarm())

  const smallStructured = { greeting: "🚀漢字", ok: true }
  const structuredText = JSON.stringify(smallStructured)
  const sameResult = { content: [{ type: "text", text: structuredText }], structuredContent: smallStructured }
  const distinctResult = { content: [{ type: "text", text: "summary 🚀漢字" }], structuredContent: smallStructured }
  const textFirstResult = { content: [{ text: structuredText, type: "text" }], structuredContent: smallStructured }

  const outcome = await runScript(`
    const frozenSame = Object.freeze(await call("s.same", {}))
    const fs1 = frozenSame.structuredContent
    const fs2 = frozenSame.structuredContent
    const fc1 = frozenSame.content
    const fc2 = frozenSame.content

    const frozenDistinct = Object.freeze(await call("s.distinct", {}))
    const fdStructured = frozenDistinct.structuredContent
    const fdContent = frozenDistinct.content

    const partialFreeze = await call("s.same", {})
    const beforeFreeze = partialFreeze.structuredContent.greeting
    Object.freeze(partialFreeze)
    const afterFreeze = partialFreeze.content[0].text

    const sealedSame = Object.seal(await call("s.same", {}))
    const ss1 = sealedSame.structuredContent
    const ss2 = sealedSame.structuredContent
    const sc1 = sealedSame.content
    const sc2 = sealedSame.content

    const sealedWrite = Object.seal(await call("s.same", {}))
    sealedWrite.content = "updated"
    const sealedAfterWrite = [sealedWrite.content, sealedWrite.structuredContent.ok]

    const textFirst = await call("s.textFirst", {})
    const textFirstBlockKeys = Object.keys(textFirst.content[0])
    const textFirstJson = JSON.stringify(textFirst)

    return {
      frozenSameStructuredSameRef: fs1 === fs2,
      frozenSameContentSameRef: fc1 === fc2,
      frozenSameJson: JSON.stringify(frozenSame),
      frozenDistinct: [fdContent[0].text, fdStructured.greeting],
      partialFreeze: [beforeFreeze, afterFreeze],
      sealedSameStructuredSameRef: ss1 === ss2,
      sealedSameContentSameRef: sc1 === sc2,
      sealedSameJson: JSON.stringify(sealedSame),
      sealedAfterWrite,
      textFirstBlockKeys,
      textFirstJson,
      textFirstStructured: textFirst.structuredContent,
    }
  `, async path => {
    if (path === "s.distinct") return { result: distinctResult }
    if (path === "s.textFirst") return { result: textFirstResult }
    return { result: sameResult }
  })

  assert.equal(outcome.stopped, undefined, outcome.stopped)
  const data = JSON.parse(outcome.text)
  assert.equal(data.frozenSameStructuredSameRef, true)
  assert.equal(data.frozenSameContentSameRef, true)
  assert.equal(data.frozenSameJson, JSON.stringify(sameResult))
  assert.deepEqual(data.frozenDistinct, ["summary 🚀漢字", "🚀漢字"])
  assert.deepEqual(data.partialFreeze, ["🚀漢字", structuredText])
  assert.equal(data.sealedSameStructuredSameRef, true)
  assert.equal(data.sealedSameContentSameRef, true)
  assert.equal(data.sealedSameJson, JSON.stringify(sameResult))
  assert.deepEqual(data.sealedAfterWrite, ["updated", true])
  assert.deepEqual(data.textFirstBlockKeys, ["text", "type"])
  assert.equal(data.textFirstJson, JSON.stringify(textFirstResult))
  assert.deepEqual(data.textFirstStructured, smallStructured)
})

test("frozen lazy gateway results reject writes identically regardless of read-before-freeze order while sealed writes still work", async t => {
  const { runScript, closeWarm } = await import("../cli/src/gateway-code.mjs")
  await closeWarm()
  t.after(() => closeWarm())

  const structuredContent = { greeting: "🚀漢字", ok: true }
  const text = JSON.stringify(structuredContent)
  const sameResult = { content: [{ type: "text", text }], structuredContent }

  const outcome = await runScript(`
    const inspect = obj => {
      const contentDesc = Object.getOwnPropertyDescriptor(obj, "content")
      const structuredDesc = Object.getOwnPropertyDescriptor(obj, "structuredContent")
      const beforeContent = obj.content
      const beforeStructured = obj.structuredContent

      obj.content = []
      obj.structuredContent = {}
      const sloppyUnchanged = [obj.content === beforeContent, obj.structuredContent === beforeStructured]

      let strictContentError = null
      try {
        ;(() => { "use strict"; obj.content = [] })()
      } catch (err) {
        strictContentError = err.name
      }

      let strictStructuredError = null
      try {
        ;(() => { "use strict"; obj.structuredContent = {} })()
      } catch (err) {
        strictStructuredError = err.name
      }

      return {
        isFrozen: Object.isFrozen(obj),
        contentDesc: {
          writable: contentDesc.writable,
          enumerable: contentDesc.enumerable,
          configurable: contentDesc.configurable,
          hasGet: "get" in contentDesc,
          hasSet: "set" in contentDesc,
        },
        structuredDesc: {
          writable: structuredDesc.writable,
          enumerable: structuredDesc.enumerable,
          configurable: structuredDesc.configurable,
          hasGet: "get" in structuredDesc,
          hasSet: "set" in structuredDesc,
        },
        sloppyUnchanged,
        strictContentError,
        strictStructuredError,
        json: JSON.stringify(obj),
      }
    }

    const freezeFirst = Object.freeze(await call("s.same", {}))
    const readFirst = await call("s.same", {})
    void readFirst.content
    Object.freeze(readFirst)

    const deletedBeforeFreeze = await call("s.same", {})
    delete deletedBeforeFreeze.content
    Object.freeze(deletedBeforeFreeze)

    const sealed = Object.seal(await call("s.same", {}))
    const sealedStructuredLazyBeforeWrite = typeof Object.getOwnPropertyDescriptor(sealed, "structuredContent")?.get === "function"
    sealed.content = []
    const sealedStructuredLazyAfterWrite = typeof Object.getOwnPropertyDescriptor(sealed, "structuredContent")?.get === "function"

    return {
      freezeFirst: inspect(freezeFirst),
      readFirst: inspect(readFirst),
      deletedBeforeFreeze: {
        hasContent: "content" in deletedBeforeFreeze,
        keys: Object.keys(deletedBeforeFreeze),
        greeting: deletedBeforeFreeze.structuredContent.greeting,
      },
      sealed: {
        isSealed: Object.isSealed(sealed),
        sealedStructuredLazyBeforeWrite,
        sealedStructuredLazyAfterWrite,
        content: sealed.content,
        structuredOk: sealed.structuredContent.ok,
      },
    }
  `, async () => ({ result: sameResult }))

  assert.equal(outcome.stopped, undefined, outcome.stopped)
  const data = JSON.parse(outcome.text)
  const expectedFrozen = {
    isFrozen: true,
    contentDesc: { writable: false, enumerable: true, configurable: false, hasGet: false, hasSet: false },
    structuredDesc: { writable: false, enumerable: true, configurable: false, hasGet: false, hasSet: false },
    sloppyUnchanged: [true, true],
    strictContentError: "TypeError",
    strictStructuredError: "TypeError",
    json: JSON.stringify(sameResult),
  }
  assert.deepEqual(data.freezeFirst, expectedFrozen)
  assert.deepEqual(data.readFirst, expectedFrozen)
  assert.deepEqual(data.deletedBeforeFreeze, {
    hasContent: false,
    keys: ["structuredContent"],
    greeting: "🚀漢字",
  })
  assert.deepEqual(data.sealed, {
    isSealed: true,
    sealedStructuredLazyBeforeWrite: true,
    sealedStructuredLazyAfterWrite: true,
    content: [],
    structuredOk: true,
  })
})
