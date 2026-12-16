// The sandbox for one script. gateway-code.mjs starts this file as a worker thread and ends the
// thread when the script finishes or runs out of time, so nothing here is disposed.
// The script runs in QuickJS compiled to WebAssembly: it has no files, network, process or Node
// modules, and its only way out is `call(path, input)`.
import { once } from "node:events"
import { parentPort, workerData } from "node:worker_threads"
import { parse as parseSource } from "acorn"
import variant from "@jitl/quickjs-ng-wasmfile-release-sync"
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core"
import { MAX_INPUT, MAX_OUTPUT, MAX_READS } from "./gateway-code.mjs"

const MAX_PATH = 256
const STACK = 256 * 1024
// WebAssembly memory comes in 64 KiB pages and cannot grow past its maximum, whatever the script
// allocates. 1024 pages are 64 MiB, engine included.
const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: 1024 })

// The engine reports the wrong line for most errors inside an async function, so before each
// statement the script stores its line in a global whose name its source does not contain.
// Directives and unbraced bodies get no marker, so the script means what it did.
let mark = "$L"
while (workerData.includes(mark)) mark += "$"

function marked(source) {
  let program
  try {
    program = parseSource(source, { ecmaVersion: "latest", locations: true })
  } catch {
    // The engine then reports the SyntaxError and its line.
    return source
  }
  const statements = []
  const visit = node => {
    if (Array.isArray(node)) return node.forEach(visit)
    if (typeof node?.type !== "string") return
    const list = node.type === "SwitchCase" ? node.consequent : ["BlockStatement", "StaticBlock"].includes(node.type) ? node.body : []
    statements.push(...list.filter(statement => statement.directive === undefined))
    for (const value of Object.values(node)) if (typeof value === "object") visit(value)
  }
  visit(program)
  statements.sort((a, b) => a.start - b.start)
  let last = 0
  const parts = statements.flatMap(({ start, loc }) => [source.slice(last, last = start), `${mark}=${loc.start.line};`])
  return parts.join("") + source.slice(last)
}
// Line 1 of the script is line 1 of the wrapped source.
const wrapped = marked(`(async () => {${workerData}\n})()`)

const engine = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }))
const runtime = engine.newRuntime()
runtime.setMaxStackSize(STACK)
const context = runtime.newContext()
// Taken before the script runs, so the script cannot replace them.
const json = context.getProp(context.global, "JSON")
const parse = context.getProp(json, "parse")
const stringify = context.getProp(json, "stringify")
const slice = context.getProp(context.getProp(context.getProp(context.global, "String"), "prototype"), "slice")

const stopped = message => ({ stopped: message })
const isString = handle => context.typeof(handle) === "string"
// A string leaves the sandbox only once its length is known to fit.
const short = (handle, max) =>
  isString(handle) && context.getNumber(context.getProp(handle, "length")) <= max ? context.getString(handle) : undefined
const clip = handle => isString(handle)
  ? context.getString(context.unwrapResult(context.callFunction(slice, handle, context.newNumber(0), context.newNumber(300))))
  : undefined

function scriptError(thrown, line) {
  const object = context.typeof(thrown) === "object"
  const name = (object ? clip(context.getProp(thrown, "name")) : undefined) ?? "Error"
  const message = object ? clip(context.getProp(thrown, "message")) : clip(thrown)
  const where = line ? ` at line ${line}` : ""
  return stopped(message === undefined ? `Script error${where}: ${name}` : `Script error${where}: ${name}: ${message}`)
}

// The wrapper's closing line is not one the client wrote.
const syntaxLine = thrown => {
  const line = /:(\d+):\d+/.exec(clip(context.getProp(thrown, "stack")))?.[1]
  return line && Math.min(Number(line), workerData.split("\n").length)
}
const failedLine = () => {
  const line = context.getProp(context.global, mark)
  return context.typeof(line) === "number" ? context.getNumber(line) : undefined
}

function returned(value) {
  if (context.typeof(value) === "undefined") return { text: "null" }
  const out = context.callFunction(stringify, context.undefined, value)
  if (out.error || !isString(out.value)) return stopped("The script returned a value that is not JSON.")
  const length = context.getNumber(context.getProp(out.value, "length"))
  return length > MAX_OUTPUT
    ? stopped(`The script returned ${length} characters; the limit is ${MAX_OUTPUT}. Return a part, such as text.slice(0, 60000), or filter.`)
    : { text: context.getString(out.value) }
}

const waiting = []
let asked = 0
context.setProp(context.global, "call", context.newFunction("call", (path, input) => {
  // Past the limit nothing is queued, so a script cannot fill memory with requests.
  if (++asked > MAX_READS) return
  let body = "{}"
  if (input && context.typeof(input) !== "undefined") {
    const out = context.callFunction(stringify, context.undefined, input)
    body = out.error ? undefined : short(out.value, MAX_INPUT)
  }
  const deferred = context.newPromise()
  waiting.push({ path: path && short(path, MAX_PATH), body, deferred })
  return deferred.handle
}))

async function run() {
  // Defined beforehand, so a marker in strict code is an assignment and not an error.
  context.setProp(context.global, mark, context.newNumber(0))
  const started = context.evalCode(wrapped)
  if (started.error) return scriptError(started.error, syntaxLine(started.error))
  for (let reads = 1; ; reads++) {
    const jobs = runtime.executePendingJobs()
    if (jobs.error) return scriptError(jobs.error, failedLine())
    if (asked > MAX_READS) return stopped(`The script asked for more than ${MAX_READS} reads.`)
    const state = context.getPromiseState(started.value)
    if (state.type === "rejected") return scriptError(state.error, failedLine())
    if (state.type === "fulfilled") return returned(state.value)
    // Reads run one at a time, in the order the script asked for them.
    const next = waiting.shift()
    if (!next) return stopped("The script waited for something other than call(). Nothing else can resolve.")
    let input
    try {
      input = JSON.parse(next.body)
    } catch {}
    if (next.path === undefined || input === null || typeof input !== "object" || Array.isArray(input)) {
      return stopped(`Read ${reads} needs call(path, input) with a string path and a JSON object input of at most ${MAX_INPUT} characters. No further calls were made.`)
    }
    parentPort.postMessage({ read: { path: next.path, input } })
    const [result] = await once(parentPort, "message")
    const source = context.newString(result)
    const parsed = context.callFunction(parse, context.undefined, source)
    source.dispose()
    if (parsed.error) return scriptError(parsed.error)
    next.deferred.resolve(parsed.value)
    // Otherwise every page stays in the script's memory after the script lets go of it.
    parsed.value.dispose()
  }
}

parentPort.postMessage({ ready: true })
parentPort.postMessage(await run())
