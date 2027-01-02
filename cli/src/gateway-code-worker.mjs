// The sandbox worker for gateway `execute` scripts. Compiles the QuickJS WebAssembly module once
// per worker thread, then runs each script inside a brand-new QuickJS runtime and context that are
// disposed before the next run. Untrusted code has no files, network, process or Node modules; its
// only way out is `call(path, input)`.
import { parentPort } from "node:worker_threads"
import { parse as parseSource } from "acorn"
import variant from "@jitl/quickjs-ng-wasmfile-release-sync"
import { newQuickJSWASMModuleFromVariant, newVariant, Scope } from "quickjs-emscripten-core"
import { MAX_INPUT, MAX_OUTPUT, MAX_READS } from "./gateway-code.mjs"

const MAX_PATH = 256
const STACK = 256 * 1024
// WebAssembly memory comes in 64 KiB pages and cannot grow past its maximum, whatever the script
// allocates. 1024 pages are 64 MiB, engine included.
const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: 1024 })
// WebAssembly linear memory never shrinks; ask the host to recycle the worker if a script grew it large.
const RECYCLE_BYTES = 32 * 1024 * 1024
const encoder = new TextEncoder()

function fastNewString(context, text) {
  const mod = context.module
  const ffi = context.ffi
  const memory = context.memory
  if (!mod?._malloc || !mod?._free || !ffi?.QTS_NewString || !memory?.heapValueHandle || context.ctx?.value === undefined)
    return context.newString(text)
  const byteLen = Buffer.byteLength(text, "utf8")
  const ptr = mod._malloc(byteLen + 1)
  if (!ptr) return context.newString(text)
  let valPtr = 0
  let ok = false
  try {
    const target = new Uint8Array(wasmMemory.buffer, ptr, byteLen + 1)
    const { read, written } = encoder.encodeInto(text, target)
    if (read === text.length && written === byteLen) {
      target[byteLen] = 0
      valPtr = ffi.QTS_NewString(context.ctx.value, ptr)
      ok = true
    }
  } finally {
    mod._free(ptr)
  }
  return ok ? memory.heapValueHandle(valPtr) : context.newString(text)
}

// quickjs-emscripten-core@0.32.0 reads ctxPtrOut from a pre-call Int32Array view that memory.grow detaches,
// which leaks a fresh JSContext and aborts JS_FreeRuntime whenever an async job grows wasmMemory.
function executePendingJobs(runtime, context) {
  const mod = runtime.module
  const ffi = runtime.ffi
  if (!mod?._malloc || !mod?._free || !ffi?.QTS_ExecutePendingJob || !ffi?.QTS_FreeValuePointerRuntime || runtime.rt?.value === undefined)
    return runtime.executePendingJobs()
  const outPtr = mod._malloc(4)
  if (!outPtr) return runtime.executePendingJobs()
  let valuePtr
  let ctxPtr
  try {
    new Int32Array(wasmMemory.buffer, outPtr, 1)[0] = 0
    valuePtr = ffi.QTS_ExecutePendingJob(runtime.rt.value, -1, outPtr)
    ctxPtr = new Int32Array(wasmMemory.buffer, outPtr, 1)[0]
  } finally {
    mod._free(outPtr)
  }
  if (ctxPtr === 0) {
    ffi.QTS_FreeValuePointerRuntime(runtime.rt.value, valuePtr)
    return { value: 0 }
  }
  const target = runtime.contextMap?.get(ctxPtr) ?? context
  const resultValue = target.memory.heapValueHandle(valuePtr)
  if (target.typeof(resultValue) === "number") {
    const executed = target.getNumber(resultValue)
    resultValue.dispose()
    return { value: executed }
  }
  return { error: resultValue }
}

function marked(source, mark) {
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

const incoming = []
let waiter
parentPort.on("message", message => {
  if (waiter) {
    const resolve = waiter
    waiter = undefined
    resolve(message)
  } else {
    incoming.push(message)
  }
})
const nextMessage = () => incoming.length
  ? Promise.resolve(incoming.shift())
  : new Promise(resolve => { waiter = resolve })

// The gateway limits a script by its thread's CPU time, so each message says how much that is so far.
const send = message => parentPort.postMessage({ ...message, cpu: process.threadCpuUsage?.() })

const engine = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }))

async function runOne(code, runId) {
  // The engine reports the wrong line for most errors inside an async function, so before each
  // statement the script stores its line in a global whose name its source does not contain.
  // Directives and unbraced bodies get no marker, so the script means what it did.
  let mark = "$L"
  while (code.includes(mark)) mark += "$"
  // Line 1 of the script is line 1 of the wrapped source.
  const wrapped = marked(`(async () => {${code}\n})()`, mark)

  const runtime = engine.newRuntime()
  runtime.setMaxStackSize(STACK)
  const context = runtime.newContext()
  const waiting = []
  const deferreds = []
  try {
    return await Scope.withScopeAsync(async scope => {
      const manage = handle => scope.manage(handle)
      // Taken before the script runs, so the script cannot replace them.
      const json = manage(context.getProp(context.global, "JSON"))
      const parse = manage(context.getProp(json, "parse"))
      const stringify = manage(context.getProp(json, "stringify"))
      const stringCtor = manage(context.getProp(context.global, "String"))
      const stringProto = manage(context.getProp(stringCtor, "prototype"))
      const slice = manage(context.getProp(stringProto, "slice"))
      const makeLazyResult = manage(context.unwrapResult(context.evalCode(`((Obj, defineProperty, getOwnPropertyDescriptor, origFreeze, parse, WeakMapCtor) => {
        const lazyMaterialize = new WeakMapCtor()
        const mapGet = WeakMapCtor.prototype.get.bind(lazyMaterialize)
        const mapSet = WeakMapCtor.prototype.set.bind(lazyMaterialize)
        const mapDelete = WeakMapCtor.prototype.delete.bind(lazyMaterialize)
        Obj.freeze = ({
          freeze(value) {
            const materialize = mapGet(value)
            if (materialize) {
              materialize()
              mapDelete(value)
            }
            return origFreeze(value)
          },
        }).freeze
        return (getContent, getStructured, sameText, reversed) => {
          const obj = {}
          let frozen = false
          const def = (name, load) => {
            let loaded = false
            let cached
            const get = () => {
              if (!loaded) {
                cached = load()
                loaded = true
              }
              const desc = getOwnPropertyDescriptor(obj, name)
              if (desc?.configurable) {
                defineProperty(obj, name, { value: cached, writable: true, enumerable: desc.enumerable, configurable: true })
              }
              return cached
            }
            const set = value => {
              if (frozen) return
              cached = value
              loaded = true
              const desc = getOwnPropertyDescriptor(obj, name)
              if (desc?.configurable) {
                defineProperty(obj, name, { value, writable: true, enumerable: desc.enumerable, configurable: true })
              }
            }
            defineProperty(obj, name, { enumerable: true, configurable: true, get, set })
            return () => {
              const desc = getOwnPropertyDescriptor(obj, name)
              if (desc?.get === get && desc.configurable) get()
            }
          }
          const loadContent = () => sameText ? [{ type: "text", text: getContent() }] : parse(getContent())
          const loadStructured = () => parse(getStructured())
          const m1 = reversed ? def("structuredContent", loadStructured) : def("content", loadContent)
          const m2 = reversed ? def("content", loadContent) : def("structuredContent", loadStructured)
          mapSet(obj, () => {
            frozen = true
            m1()
            m2()
          })
          return obj
        }
      })(Object, Object.defineProperty, Object.getOwnPropertyDescriptor, Object.freeze, JSON.parse, WeakMap)`)))

      const stopped = message => ({ stopped: message })
      const isString = handle => context.typeof(handle) === "string"
      // A string leaves the sandbox only once its length is known to fit.
      const short = (handle, max) => {
        if (!isString(handle)) return undefined
        const lengthHandle = context.getProp(handle, "length")
        const length = context.getNumber(lengthHandle)
        lengthHandle.dispose()
        return length <= max ? context.getString(handle) : undefined
      }
      const clip = handle => {
        if (!isString(handle)) return undefined
        const start = context.newNumber(0)
        const end = context.newNumber(300)
        const res = context.callFunction(slice, handle, start, end)
        start.dispose()
        end.dispose()
        const sliced = context.unwrapResult(res)
        const text = context.getString(sliced)
        sliced.dispose()
        return text
      }

      function scriptError(thrown, line) {
        const object = context.typeof(thrown) === "object"
        let name = "Error"
        let message
        if (object) {
          const nameHandle = context.getProp(thrown, "name")
          name = clip(nameHandle) ?? "Error"
          nameHandle.dispose()
          const messageHandle = context.getProp(thrown, "message")
          message = clip(messageHandle)
          messageHandle.dispose()
        } else {
          message = clip(thrown)
        }
        const where = line ? ` at line ${line}` : ""
        return stopped(message === undefined ? `Script error${where}: ${name}` : `Script error${where}: ${name}: ${message}`)
      }

      // The wrapper's closing line is not one the client wrote.
      const syntaxLine = thrown => {
        const stackHandle = context.getProp(thrown, "stack")
        const stack = clip(stackHandle)
        stackHandle.dispose()
        const line = /:(\d+):\d+/.exec(stack)?.[1]
        return line && Math.min(Number(line), code.split("\n").length)
      }
      const failedLine = () => {
        const line = context.getProp(context.global, mark)
        const value = context.typeof(line) === "number" ? context.getNumber(line) : undefined
        line.dispose()
        return value
      }

      function returned(value) {
        if (context.typeof(value) === "undefined") return { text: "null" }
        const out = context.callFunction(stringify, context.undefined, value)
        if (out.error) {
          out.error.dispose()
          return stopped("The script returned a value that is not JSON.")
        }
        try {
          if (!isString(out.value)) return stopped("The script returned a value that is not JSON.")
          const lengthHandle = context.getProp(out.value, "length")
          const length = context.getNumber(lengthHandle)
          lengthHandle.dispose()
          return length > MAX_OUTPUT
            ? stopped(`The script returned ${length} characters; the limit is ${MAX_OUTPUT}. Return a part, such as text.slice(0, 60000), or filter.`)
            : { text: context.getString(out.value) }
        } finally {
          out.value.dispose()
        }
      }

      let asked = 0
      const callFn = context.newFunction("call", (path, input) => {
        // Past the limit nothing is queued, so a script cannot fill memory with requests.
        if (++asked > MAX_READS) return
        let body = "{}"
        if (input && context.typeof(input) !== "undefined") {
          const out = context.callFunction(stringify, context.undefined, input)
          if (out.error) {
            out.error.dispose()
            body = undefined
          } else {
            body = short(out.value, MAX_INPUT)
            out.value.dispose()
          }
        }
        const deferred = context.newPromise()
        deferreds.push(deferred)
        waiting.push({ path: path && short(path, MAX_PATH), body, deferred })
        return deferred.handle
      })
      context.setProp(context.global, "call", callFn)
      callFn.dispose()

      // Defined beforehand, so a marker in strict code is an assignment and not an error.
      const zero = context.newNumber(0)
      context.setProp(context.global, mark, zero)
      zero.dispose()

      const started = context.evalCode(wrapped)
      if (started.error) {
        try {
          return scriptError(started.error, syntaxLine(started.error))
        } finally {
          started.error.dispose()
        }
      }
      manage(started.value)

      for (let reads = 1; ; reads++) {
        const jobs = executePendingJobs(runtime, context)
        if (jobs.error) {
          try {
            return scriptError(jobs.error, failedLine())
          } finally {
            jobs.error.dispose()
          }
        }
        if (asked > MAX_READS) return stopped(`The script asked for more than ${MAX_READS} reads.`)
        const state = context.getPromiseState(started.value)
        if (state.type === "rejected") {
          try {
            return scriptError(state.error, failedLine())
          } finally {
            state.error.dispose()
          }
        }
        if (state.type === "fulfilled") {
          try {
            return returned(state.value)
          } finally {
            state.value.dispose()
          }
        }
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
        send({ id: runId, read: { path: next.path, input } })
        const reply = await nextMessage()
        if (!reply || reply.id !== runId || reply.cancel) return { cancelled: true }
        if (reply.split) {
          let { contentJson, structuredJson, sameText, reversed } = reply.split
          let sharedLeft = sameText ? 2 : 0
          const getContent = context.newFunction("getContent", () => {
            const text = sameText ? structuredJson : contentJson
            if (sameText) { if (--sharedLeft === 0) structuredJson = undefined }
            else contentJson = undefined
            return fastNewString(context, text)
          })
          const getStructured = context.newFunction("getStructured", () => {
            const text = structuredJson
            if (sameText) { if (--sharedLeft === 0) structuredJson = undefined }
            else structuredJson = undefined
            return fastNewString(context, text)
          })
          const created = context.callFunction(
            makeLazyResult,
            context.undefined,
            getContent,
            getStructured,
            sameText ? context.true : context.false,
            reversed ? context.true : context.false,
          )
          getContent.dispose()
          getStructured.dispose()
          if (created.error) {
            try {
              return scriptError(created.error)
            } finally {
              created.error.dispose()
            }
          }
          next.deferred.resolve(created.value)
          // Otherwise every page stays in the script's memory after the script lets go of it.
          created.value.dispose()
        } else {
          const source = fastNewString(context, reply.result)
          const parsed = context.callFunction(parse, context.undefined, source)
          source.dispose()
          if (parsed.error) {
            try {
              return scriptError(parsed.error)
            } finally {
              parsed.error.dispose()
            }
          }
          next.deferred.resolve(parsed.value)
          // Otherwise every page stays in the script's memory after the script lets go of it.
          parsed.value.dispose()
        }
      }
    })
  } finally {
    for (const deferred of deferreds) deferred.dispose()
    context.dispose()
    runtime.dispose()
  }
}

parentPort.postMessage({ ready: true })
while (true) {
  const message = await nextMessage()
  if (!message || typeof message.code !== "string") continue
  send({ id: message.id, started: true })
  const result = await runOne(message.code, message.id)
  const recycle = wasmMemory.buffer.byteLength > RECYCLE_BYTES
  send({ id: message.id, ...result, ...(recycle && { recycle: true }) })
}
