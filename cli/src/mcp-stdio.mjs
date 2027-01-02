import { isRecord } from "./files.mjs"
import { jsonLines } from "./json-lines.mjs"

const error = (code, message) => ({ error: { code, message } })
const versions = ["2025-11-25", "2025-06-18"]
const MAX_IN_FLIGHT = 4

function writeReply(output, message) {
  const data = JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"
  return new Promise((resolve, reject) => {
    let flushed = false
    let drained = false
    const cleanup = () => {
      output.off("drain", onDrain)
      output.off("error", onError)
      output.off("close", onClose)
    }
    const finish = () => {
      if (!flushed || !drained) return
      cleanup()
      resolve()
    }
    const onDrain = () => { drained = true; finish() }
    const onError = err => { cleanup(); reject(err) }
    const onClose = () => { cleanup(); resolve() }
    output.once("error", onError)
    output.once("close", onClose)
    const ok = output.write(data, err => {
      // Node emits the stream error after calling back. Keep onError installed until then.
      if (err) return reject(err)
      flushed = true
      finish()
    })
    if (ok) {
      drained = true
      finish()
    } else {
      output.once("drain", onDrain)
    }
  })
}

// `prompts` is optional: { list(changed), get(name, args) }. Without it the server advertises tools only.
// `changed()` tells the client to list the prompts again.
// `refuse(name, args)` may answer a tools/call itself, before the tool and its arguments are checked.
// `operations` is a whocalls MCP server: it answers tools/list and tools/call for the registry's tools, beside `tools`.
export async function serveTools(input, output, name, tools, call, { prompts, instructions, operations, refuse }) {
  const ask = (method, params) => operations.handle({ jsonrpc: "2.0", id: 0, method, params }).then(reply => { delete reply.id; delete reply.jsonrpc; return reply })
  let operationNames
  const listOperationTools = () => ask("tools/list").then(reply => {
    const list = reply.result.tools
    operationNames = Promise.resolve(new Set(list.map(t => t.name)))
    return list
  })
  const getOperationNames = () => (operationNames ??= ask("tools/list").then(
    reply => new Set(reply.result.tools.map(t => t.name)),
    err => { operationNames = undefined; throw err },
  ))
  async function handle({ method, params }) {
    if (method === "initialize") return { result: {
      protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: prompts ? { tools: {}, prompts: { listChanged: true } } : { tools: {} },
      serverInfo: { name, version: "1.0.0" },
      instructions,
    } }
    if (method === "ping") return { result: {} }
    if (method === "tools/list") return { result: { tools: operations ? [...await listOperationTools(), ...tools] : tools } }
    if (prompts && method === "prompts/list") return prompts.list(() => writeReply(output, { method: "notifications/prompts/list_changed" }))
    if (prompts && method === "prompts/get") {
      const args = params?.arguments === undefined ? {} : params.arguments
      if (typeof params?.name !== "string" || !isRecord(args) || Object.values(args).some(value => typeof value !== "string"))
        return error(-32602, "Unknown prompt or invalid arguments")
      return prompts.get(params.name, args)
    }
    if (method !== "tools/call") return error(-32601, "Method not found")
    if (operations && (await getOperationNames()).has(params?.name)) return ask(method, params)
    const args = params?.arguments === undefined ? {} : params.arguments
    const refused = refuse?.(params?.name, args)
    if (refused) return refused
    const tool = tools.find(t => t.name === params?.name)
    if (!tool || !args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(k => !Object.hasOwn(tool.inputSchema.properties, k)))
      return error(-32602, "Unknown tool or invalid arguments")
    return call(tool, args)
  }

  // A call to a tool that declares itself read-only may overlap with other such calls. Everything else waits for
  // the requests before it, and the requests after it wait for it, as they did when each request ran alone.
  async function overlaps({ method, params }) {
    if (method !== "tools/call") return false
    if (operations && (await getOperationNames()).has(params?.name)) return false
    return tools.find(t => t.name === params?.name)?.annotations?.readOnlyHint === true
  }

  async function answer(request, valid) {
    const { afterReply, ...reply } = valid && ["number", "string"].includes(typeof request.id)
      ? { id: request.id, ...await handle(request) }
      : { id: null, ...error(-32600, "Invalid Request") }
    await writeReply(output, reply)
    // Finish local bookkeeping before the next request can inspect it.
    afterReply?.()
  }

  const lines = jsonLines(input)
  const running = new Set()
  let failure
  const start = work => {
    const task = work().catch(err => {
      failure ??= err
      lines.close()
    }).finally(() => running.delete(task))
    running.add(task)
    return task
  }
  const alone = async work => {
    await Promise.all(running)
    if (!failure) await start(work)
  }
  for await (const line of lines) {
    let request
    try {
      request = JSON.parse(line)
    } catch {
      await alone(() => writeReply(output, { id: null, ...error(-32700, "Parse error") }))
      continue
    }
    const valid = request?.jsonrpc === "2.0" && typeof request.method === "string"
    if (valid && request.id === undefined) continue
    if (valid && ["number", "string"].includes(typeof request.id) && await overlaps(request)) {
      if (running.size >= MAX_IN_FLIGHT) await Promise.race(running)
      if (!failure) start(() => answer(request, valid))
    } else {
      await alone(() => answer(request, valid))
    }
  }
  await Promise.all(running)
  if (failure) throw failure
}
