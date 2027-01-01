import { Readable } from "node:stream"
import { TruncatedStreamError, type ResponsesInputItem, type ResponsesResponse, type ResponsesStreamEvent } from "ai-protocols/responses"
import { claimNodeStream, createNodeStreamResponse, runNodeStreamClose } from "./continuations.ts"

type Call = { type: "function", id: string, function: { name: string, arguments: string } }
type Message = {
  role: "user" | "assistant" | "developer" | "system" | "tool"
  content?: string | null | { type: "text", text: string }[]
  tool_calls?: Call[]
  tool_call_id?: string
}
type Chat = {
  model: string
  messages: Message[]
  stream?: boolean
  stream_options?: { include_usage?: boolean }
  max_tokens?: number
  max_completion_tokens?: number
  tools?: { type: "function", function: { name: string, description?: string, parameters?: object, strict?: boolean } }[]
  tool_choice?: "auto" | "required" | "none" | { type: "function", function: { name: string } }
  parallel_tool_calls?: boolean
  reasoning_effort?: string
}

const encoder = new TextEncoder()
const doneLine = "data: [DONE]\n\n"
const doneChunk = Buffer.from(doneLine, "utf8")
const noop = () => {}
const toError = (error: unknown) => error instanceof Error ? error : new Error(String(error))
const fields = new Set(["model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens",
  "tools", "tool_choice", "parallel_tool_calls", "reasoning_effort", "temperature", "top_p"])
const roles = new Set(["developer", "system", "user", "assistant", "tool"])
const messageKeys = new Set(["role", "content", "tool_calls", "tool_call_id"])
const modelPattern = /^([\w.-]+)(?:\((low|medium|high|xhigh)\))?$/
const terminalEventNames = new Set(["response.completed", "response.incomplete", "response.failed", "error"])
const handledStreamEvents = new Set([
  "error",
  "response.failed",
  "response.created",
  "response.output_text.delta",
  "response.refusal.delta",
  "response.output_item.added",
  "response.function_call_arguments.delta",
  "response.completed",
  "response.incomplete",
])
const TEXT_DELTA_PREFIX = '{"type":"response.output_text.delta",'
const REFUSAL_DELTA_PREFIX = '{"type":"response.refusal.delta",'
const MARKER_COMPLETED = Buffer.from("completed")
const MARKER_INCOMPLETE = Buffer.from("incomplete")
const MARKER_FAILED = Buffer.from("failed")
const MARKER_ERROR = Buffer.from("error")
const MARKER_UNICODE = Buffer.from("\\u")
const LF_LF = Buffer.from("\n\n")
const CRLF_CRLF = Buffer.from("\r\n\r\n")
const CR_CR = Buffer.from("\r\r")
const EMPTY_BUF = Buffer.alloc(0)

function hasTerminalMarker(buf: Buffer): boolean {
  return buf.includes(MARKER_COMPLETED)
    || buf.includes(MARKER_INCOMPLETE)
    || buf.includes(MARKER_FAILED)
    || buf.includes(MARKER_ERROR)
    || buf.includes(MARKER_UNICODE)
}

function lastEventBoundaryEnd(buf: Buffer): number {
  const lf2 = buf.lastIndexOf(LF_LF)
  const crlf2 = buf.lastIndexOf(CRLF_CRLF)
  const cr2 = buf.lastIndexOf(CR_CR)
  let end = -1
  if (lf2 >= 0) end = Math.max(end, lf2 + 2)
  if (crlf2 >= 0) end = Math.max(end, crlf2 + 4)
  if (cr2 >= 0) end = Math.max(end, cr2 + 2)
  return end
}

function scanJsonString(data: string, pos: number, len: number, allowSlashEscape: boolean): number {
  if (pos >= len || data.charCodeAt(pos) !== 34) return -1
  let i = pos + 1
  while (i < len) {
    const c = data.charCodeAt(i)
    if (c === 34) return i + 1
    if (c < 32) return -1
    if (c === 92) {
      i++
      if (i >= len) return -1
      const esc = data.charCodeAt(i)
      if (esc !== 34 && esc !== 92 && esc !== 98 && esc !== 102 && esc !== 110 && esc !== 114 && esc !== 116
        && !(allowSlashEscape && esc === 47)) {
        return -1
      }
    }
    i++
  }
  return -1
}

function fastDeltaLiteral(data: string, prefixLen: number): string | undefined {
  const len = data.length
  if (len <= prefixLen + 1 || data.charCodeAt(len - 1) !== 125) return undefined
  let i = prefixLen
  let deltaStart = -1
  let deltaEnd = -1

  for (;;) {
    if (i >= len || data.charCodeAt(i) !== 34) return undefined
    const keyStart = i + 1
    let k = keyStart
    while (k < len) {
      const c = data.charCodeAt(k)
      if (c === 34) break
      if (c === 92 || c < 32) return undefined
      k++
    }
    if (k >= len) return undefined
    const keyLen = k - keyStart
    const isDelta = keyLen === 5 && data.startsWith("delta", keyStart)
    if (isDelta && deltaStart !== -1) return undefined
    if (keyLen === 4 && data.startsWith("type", keyStart)) return undefined
    i = k + 1
    if (i >= len || data.charCodeAt(i) !== 58) return undefined
    i++
    if (i >= len) return undefined
    const v = data.charCodeAt(i)
    if (isDelta) {
      if (v !== 34) return undefined
      const end = scanJsonString(data, i, len, false)
      if (end < 0) return undefined
      deltaStart = i
      deltaEnd = end
      i = end
    } else if (v === 34) {
      const end = scanJsonString(data, i, len, true)
      if (end < 0) return undefined
      i = end
    } else if (v >= 48 && v <= 57) {
      if (v === 48) {
        i++
        if (i < len && data.charCodeAt(i) >= 48 && data.charCodeAt(i) <= 57) return undefined
      } else {
        i++
        while (i < len) {
          const d = data.charCodeAt(i)
          if (d >= 48 && d <= 57) i++
          else break
        }
      }
    } else if (v === 91) {
      if (i + 1 >= len || data.charCodeAt(i + 1) !== 93) return undefined
      i += 2
    } else if (v === 123) {
      if (i + 1 >= len || data.charCodeAt(i + 1) !== 125) return undefined
      i += 2
    } else if (v === 110 && data.startsWith("null", i)) {
      i += 4
    } else if (v === 116 && data.startsWith("true", i)) {
      i += 4
    } else if (v === 102 && data.startsWith("false", i)) {
      i += 5
    } else {
      return undefined
    }
    if (i >= len) return undefined
    const sep = data.charCodeAt(i)
    if (sep === 44) {
      i++
      continue
    }
    if (sep === 125) {
      return i + 1 === len && deltaStart !== -1 ? data.slice(deltaStart, deltaEnd) : undefined
    }
    return undefined
  }
}

// A name from the request is repeated only when it is a short plain word, so the answer never carries content.
const named = (value: unknown) => typeof value === "string" && /^[\w.-]{1,40}$/.test(value) ? `"${value}"` : "an unnamed value"

/** The Responses request for a Chat Completions request, or a string that says what Teleproxy does not support in it. */
export function chatRequest(chat: Chat, alias?: string) {
  if (!Array.isArray(chat?.messages) || !chat.messages.length) return '"messages" must be a list with at least one message'
  if (typeof chat.model !== "string") return '"model" must be a string'
  if (chat.stream !== undefined && typeof chat.stream !== "boolean") return '"stream" must be true or false'
  if (chat.tools && (!Array.isArray(chat.tools) || chat.tools.some(t => t?.type !== "function" || !t.function?.name)))
    return '"tools" must be a list of function tools with a name'
  for (const k in chat) if (!fields.has(k)) return `the option ${named(k)} is not supported`
  const match = modelPattern.exec(chat.model)
  const model = match?.[1] === "pullfrog" ? alias : match?.[1]
  if (!model) return match ? "the pullfrog alias needs TELEPROXY_PULLFROG_MODEL" : "Teleproxy cannot resolve the model"
  if (chat.max_tokens != null && chat.max_completion_tokens != null) return 'send "max_tokens" or "max_completion_tokens", not both'
  const input: ResponsesInputItem[] = []
  for (const [index, m] of chat.messages.entries()) {
    const message = `message ${index + 1}`
    if (!m || !roles.has(m.role)) return `${message} has a role that is not supported`
    for (const k in m) if (!messageKeys.has(k)) return `${message} has the field ${named(k)}, which is not supported`
    let content = m.content
    if (Array.isArray(content)) {
      const other = content.find(part => part?.type !== "text" || typeof part.text !== "string")
      if (other !== undefined) return `${message} has content of type ${named(other?.type)}, and only text is accepted`
      content = content.map(part => part.text).join("")
    }
    if (m.role === "tool") {
      if (typeof content !== "string" || !m.tool_call_id || m.tool_calls) return `${message} is a tool result, which needs text content and a "tool_call_id" and no "tool_calls"`
      input.push({ type: "function_call_output", call_id: m.tool_call_id, output: content })
      continue
    }
    if (typeof content === "string") input.push({ role: m.role, content })
    else if (content != null || !m.tool_calls?.length) return `${message} needs text content or tool calls`
    if (!m.tool_calls) continue
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) return `${message} has "tool_calls", which only an assistant message can carry as a list`
    for (const call of m.tool_calls) {
      if (call?.type !== "function" || !call.id || !call.function?.name || typeof call.function.arguments !== "string")
        return `${message} has a tool call that is not a function call with an id, a name and string arguments`
      input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments })
    }
  }
  const choice = chat.tool_choice
  if (typeof choice === "object" && (choice?.type !== "function" || !choice.function?.name)) return '"tool_choice" must be a word or name one function'
  const effort = match?.[1] === "pullfrog" && match[2] ? match[2] : chat.reasoning_effort ?? match?.[2]
  return {
    model, stream: true, store: false, instructions: "", input,
    max_output_tokens: chat.max_completion_tokens ?? chat.max_tokens,
    reasoning: effort ? { effort } : undefined,
    tools: chat.tools?.map(t => ({ ...t.function, type: "function" })),
    tool_choice: typeof choice === "object" ? { type: "function", name: choice.function.name } : choice,
    parallel_tool_calls: chat.parallel_tool_calls,
  }
}

function finish({ incomplete_details, output }: ResponsesResponse) {
  if (incomplete_details) return incomplete_details.reason === "max_output_tokens" ? "length" : incomplete_details.reason
  return output.some(item => item.type === "function_call") ? "tool_calls" : "stop"
}

function usage({ usage }: ResponsesResponse) {
  return usage && {
    prompt_tokens: usage.input_tokens,
    prompt_tokens_details: usage.input_tokens_details,
    completion_tokens: usage.output_tokens,
    completion_tokens_details: usage.output_tokens_details,
    total_tokens: usage.total_tokens,
  }
}

function createSseScanner(onEvent: (data: string, eventName: string) => void) {
  let line = ""
  let data: string | undefined
  let eventName = ""
  let skipLineFeed = false
  let started = false

  function processLine(current: string) {
    if (current === "") {
      if (data === undefined) {
        eventName = ""
        return
      }
      const payload = data
      const name = eventName
      data = undefined
      eventName = ""
      if (payload !== "[DONE]") onEvent(payload, name)
      return
    }
    if (current.charCodeAt(0) === 58) return
    const colon = current.indexOf(":")
    const field = colon === -1 ? current : current.slice(0, colon)
    let value = colon === -1 ? "" : current.slice(colon + 1)
    if (value.charCodeAt(0) === 32) value = value.slice(1)
    if (field === "data") data = data === undefined ? value : data + "\n" + value
    else if (field === "event") eventName = value
  }

  return {
    feed(text: string) {
      if (!text) return
      let start = 0
      if (!started) {
        started = true
        if (text.charCodeAt(0) === 0xfeff) start = 1
      }
      if (skipLineFeed && text.charCodeAt(start) === 10) start++
      skipLineFeed = false
      let lf = text.indexOf("\n", start)
      let cr = text.indexOf("\r", start)
      while (lf !== -1 || cr !== -1) {
        const end = cr !== -1 && (lf === -1 || cr < lf) ? cr : lf
        const current = line ? line + text.slice(start, end) : text.slice(start, end)
        line = ""
        processLine(current)
        start = end + 1
        if (end === cr) {
          skipLineFeed = start === text.length
          if (lf === start) start++
          cr = text.indexOf("\r", start)
        }
        if (lf !== -1 && lf < start) lf = text.indexOf("\n", start)
      }
      if (start < text.length) line += text.slice(start)
    },
    finish() {
      if (data !== undefined || (line.length > 0 && line.charCodeAt(0) !== 58)) {
        throw new TruncatedStreamError("Event stream ended in the middle of an event")
      }
    },
    isIdle() {
      return line === "" && data === undefined && eventName === "" && !skipLineFeed
    },
  }
}

function parseSseEvent(data: string, eventName: string): ResponsesStreamEvent {
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch (cause) {
    throw new SyntaxError(`Invalid JSON in ${eventName || "message"} event`, { cause })
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`Expected a JSON object in ${eventName || "message"} event`)
  }
  const event = value as Record<string, unknown>
  if (event.type === undefined && eventName) event.type = eventName
  return event as unknown as ResponsesStreamEvent
}

export async function chatReply(stream: Response, streaming: boolean, includeUsage: boolean) {
  if (!stream.ok || !stream.body) return stream
  if (streaming) {
    const decoder = new TextDecoder("utf-8", { fatal: true })
    const calls = new Map<number, number>()
    let metaPrefix = ""
    let usagePrefix = ""
    let emptyChoicesLine = ""
    let completed = false
    let out = ""

    const scanner = createSseScanner((data, eventName) => {
      if (completed) return
      if (eventName !== "" && eventName !== "message" && !handledStreamEvents.has(eventName)) return
      if (metaPrefix) {
        if (data.startsWith(TEXT_DELTA_PREFIX)) {
          const rawDelta = fastDeltaLiteral(data, TEXT_DELTA_PREFIX.length)
          if (rawDelta !== undefined) {
            out += metaPrefix + '{"content":' + rawDelta + '},"finish_reason":null}]}\n\n'
            return
          }
        } else if (data.startsWith(REFUSAL_DELTA_PREFIX)) {
          const rawDelta = fastDeltaLiteral(data, REFUSAL_DELTA_PREFIX.length)
          if (rawDelta !== undefined) {
            out += metaPrefix + '{"refusal":' + rawDelta + '},"finish_reason":null}]}\n\n'
            return
          }
        }
      }
      const event = parseSseEvent(data, eventName)
      if (event.type === "error" || event.type === "response.failed") throw new Error("Chat generation failed")
      if (event.type === "response.created") {
        const { id, created_at, model } = event.response
        const metaJson = JSON.stringify({ id, object: "chat.completion.chunk", created: created_at, model })
        const stem = "data: " + metaJson.slice(0, -1)
        metaPrefix = stem + ',"choices":[{"index":0,"delta":'
        usagePrefix = stem + ',"choices":[],"usage":'
        emptyChoicesLine = stem + ',"choices":[]}\n\n'
        out += metaPrefix + '{"role":"assistant","content":""},"finish_reason":null}]}\n\n'
        return
      }
      if (!metaPrefix) return
      switch (event.type) {
        case "response.output_text.delta":
          out += metaPrefix + '{"content":' + JSON.stringify(event.delta) + '},"finish_reason":null}]}\n\n'
          break
        case "response.refusal.delta":
          out += metaPrefix + '{"refusal":' + JSON.stringify(event.delta) + '},"finish_reason":null}]}\n\n'
          break
        case "response.output_item.added":
          if (event.item.type === "function_call") {
            const index = calls.size
            calls.set(event.output_index, index)
            out += metaPrefix + JSON.stringify({ tool_calls: [{ index, id: event.item.call_id, type: "function",
              function: { name: event.item.name, arguments: event.item.arguments } }] }) + ',"finish_reason":null}]}\n\n'
          }
          break
        case "response.function_call_arguments.delta": {
          const index = calls.get(event.output_index)
          if (index === undefined) throw new Error("Missing function call")
          out += metaPrefix + '{"tool_calls":[{"index":' + index + ',"function":{"arguments":' + JSON.stringify(event.delta) + '}}]},"finish_reason":null}]}\n\n'
          break
        }
        case "response.completed":
        case "response.incomplete": {
          out += metaPrefix + '{},"finish_reason":' + JSON.stringify(finish(event.response)) + '}]}\n\n'
          if (includeUsage) {
            const u = usage(event.response)
            out += u !== undefined ? usagePrefix + JSON.stringify(u) + "}\n\n" : emptyChoicesLine
          }
          out += doneLine
          completed = true
          break
        }
      }
    })

    const nodeMeta = claimNodeStream(stream)
    if (nodeMeta) {
      const { stream: src, onChunk, onEnd } = nodeMeta
      let started = false
      let done = false
      let upstreamPaused = false

      const cleanupUpstream = (destroySrc: boolean) => {
        src.off("data", onSrcData)
        src.off("end", onSrcEnd)
        src.off("error", onSrcError)
        src.off("close", onSrcClose)
        runNodeStreamClose(nodeMeta)
        if (destroySrc && !src.destroyed) {
          src.on("error", noop)
          src.destroy()
        }
      }

      const fail = (error: unknown) => {
        if (done) return
        done = true
        cleanupUpstream(true)
        outStream.destroy(toError(error))
      }

      const onSrcData = (raw: Buffer | string) => {
        if (done) return
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        for (let i = 0; i < onChunk.length; i++) onChunk[i](chunk)
        out = ""
        try {
          scanner.feed(decoder.decode(chunk, { stream: true }))
        } catch (error) {
          fail(error)
          return
        }
        if (out) {
          const encoded = out === doneLine ? doneChunk : Buffer.from(out, "utf8")
          if (!outStream.push(encoded)) {
            upstreamPaused = true
            src.pause()
          }
        }
        if (completed) {
          done = true
          cleanupUpstream(true)
          outStream.push(null)
        }
      }

      const onSrcEnd = () => {
        if (done) return
        done = true
        for (let i = 0; i < onEnd.length; i++) onEnd[i]()
        cleanupUpstream(false)
        out = ""
        try {
          scanner.feed(decoder.decode())
          if (!completed) scanner.finish()
        } catch (error) {
          outStream.destroy(toError(error))
          return
        }
        if (out) outStream.push(out === doneLine ? doneChunk : Buffer.from(out, "utf8"))
        if (!completed) {
          outStream.destroy(new TruncatedStreamError("responses stream ended before its final event"))
          return
        }
        outStream.push(null)
      }

      const onSrcError = (error: unknown) => fail(error)
      const onSrcClose = () => {
        if (!done) fail(new Error("Premature close"))
      }

      const outStream = new Readable({
        read() {
          if (done) return
          if (!started) {
            started = true
            src.on("data", onSrcData)
            if (!done) src.resume()
          } else if (upstreamPaused) {
            upstreamPaused = false
            src.resume()
          }
        },
        destroy(error, cb) {
          if (!done) {
            done = true
            cleanupUpstream(true)
          }
          cb(error)
        },
      })

      const response = createNodeStreamResponse(outStream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      })

      if (nodeMeta.hasPendingError) {
        fail(nodeMeta.pendingError)
      } else if (nodeMeta.ended) {
        onSrcEnd()
      } else if (nodeMeta.closed || src.destroyed) {
        fail(new Error("Premature close"))
      } else {
        src.pause()
        src.once("end", onSrcEnd)
        src.once("error", onSrcError)
        src.once("close", onSrcClose)
      }
      return response
    }

    const reader = stream.body.getReader()
    let finished = false
    const cleanup = (cancelUpstream: boolean, reason?: unknown) => {
      if (finished) return
      finished = true
      if (cancelUpstream) return reader.cancel(reason).catch(() => {}).finally(() => reader.releaseLock())
      reader.releaseLock()
    }
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (finished) return
            out = ""
            if (done) {
              scanner.feed(decoder.decode())
              if (!completed) scanner.finish()
              if (out) controller.enqueue(out === doneLine ? doneChunk : encoder.encode(out))
              cleanup(false)
              if (!completed) {
                controller.error(new TruncatedStreamError("responses stream ended before its final event"))
                return
              }
              controller.close()
              return
            }
            scanner.feed(decoder.decode(value, { stream: true }))
            if (out) controller.enqueue(out === doneLine ? doneChunk : encoder.encode(out))
            if (completed) {
              controller.close()
              void cleanup(true)
              return
            }
            if (out) return
          }
        } catch (error) {
          if (!finished) {
            void cleanup(true, error)
            controller.error(error)
          }
        }
      },
      async cancel(reason) {
        await cleanup(true, reason)
      },
    })
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
  }

  const decoder = new TextDecoder("utf-8", { fatal: true })
  let reply: Response | undefined
  let sawTerminalError = false

  const scanner = createSseScanner((data, eventName) => {
    if (reply) return
    const relevant = terminalEventNames.has(eventName)
      || data.includes("response.completed")
      || data.includes("response.incomplete")
      || data.includes("response.failed")
      || data.includes('"error"')
      || data.includes("\\u")
    if (!relevant) return
    const event = parseSseEvent(data, eventName)
    if (event.type === "response.failed" || event.type === "error") {
      sawTerminalError = true
      return
    }
    if (event.type !== "response.completed" && event.type !== "response.incomplete") return
    const { id, created_at, model, output } = event.response
    const content = output.flatMap(item => item.type === "message"
      ? item.content.map(part => part.type === "output_text" ? part.text : part.refusal) : []).join("")
    const calls = output.flatMap(item => item.type === "function_call"
      ? [{ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } }] : [])
    const message = { role: "assistant", content: content || null, tool_calls: calls.length ? calls : undefined }
    reply = Response.json({
      id, object: "chat.completion", created: created_at, model,
      choices: [{ index: 0, message, finish_reason: finish(event.response) }], usage: usage(event.response),
    })
  })

  const nodeMeta = claimNodeStream(stream)
  if (nodeMeta) {
    const { stream: src, onChunk, onEnd } = nodeMeta
    if (nodeMeta.hasPendingError) {
      runNodeStreamClose(nodeMeta)
      throw nodeMeta.pendingError
    }
    if (nodeMeta.ended) {
      for (let i = 0; i < onEnd.length; i++) onEnd[i]()
      runNodeStreamClose(nodeMeta)
      scanner.feed(decoder.decode())
      if (reply) return reply
      scanner.finish()
    } else if (nodeMeta.closed || src.destroyed) {
      runNodeStreamClose(nodeMeta)
      throw new Error("Premature close")
    } else {
      const doneReply = await new Promise<Response | undefined>((resolve, reject) => {
        let settled = false
        let inScanner = false
        let tail: Buffer = EMPTY_BUF
        // Set only while we own the bytes behind tail. Otherwise tail is a view of a source chunk, which must not be written to.
        let tailStorage: Buffer | undefined
        const seamBuf = Buffer.allocUnsafe(20)
        const setTail = (next: Buffer) => {
          tail = next
          tailStorage = undefined
        }
        const appendTail = (chunk: Buffer) => {
          const used = tail.length
          const size = used + chunk.length
          let storage = tailStorage
          if (!storage || storage.length < size) {
            storage = Buffer.allocUnsafe(Math.max(size, used * 2))
            tail.copy(storage)
            tailStorage = storage
          }
          chunk.copy(storage, used)
          tail = storage.subarray(0, size)
        }
        const cleanup = (destroySrc: boolean) => {
          src.off("data", onData)
          src.off("end", onSrcEnd)
          src.off("error", onSrcError)
          src.off("close", onSrcClose)
          runNodeStreamClose(nodeMeta)
          setTail(EMPTY_BUF)
          if (destroySrc && !src.destroyed) {
            src.on("error", noop)
            src.destroy()
          }
        }
        const finishOk = (value: Response | undefined, destroySrc: boolean) => {
          if (settled) return
          settled = true
          cleanup(destroySrc)
          resolve(value)
        }
        const finishErr = (error: unknown) => {
          if (settled) return
          settled = true
          cleanup(true)
          reject(error)
        }
        const onData = (raw: Buffer | string) => {
          if (settled) return
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
          for (let i = 0; i < onChunk.length; i++) onChunk[i](chunk)
          if (chunk.length === 0) return
          if (!inScanner) {
            let hit = hasTerminalMarker(chunk)
            if (!hit && tail.length > 0) {
              const leftLen = Math.min(tail.length, 9)
              const rightLen = Math.min(chunk.length, 9)
              tail.copy(seamBuf, 0, tail.length - leftLen, tail.length)
              chunk.copy(seamBuf, leftLen, 0, rightLen)
              hit = hasTerminalMarker(seamBuf.subarray(0, leftLen + rightLen))
            }
            if (!hit) {
              const boundaryEnd = lastEventBoundaryEnd(chunk)
              if (boundaryEnd >= 0) {
                setTail(boundaryEnd === chunk.length ? EMPTY_BUF : chunk.subarray(boundaryEnd))
              } else if (tail.length > 0) {
                const leftLen = Math.min(tail.length, 3)
                const rightLen = Math.min(chunk.length, 3)
                tail.copy(seamBuf, 0, tail.length - leftLen, tail.length)
                chunk.copy(seamBuf, leftLen, 0, rightLen)
                const seamEnd = lastEventBoundaryEnd(seamBuf.subarray(0, leftLen + rightLen))
                if (seamEnd > leftLen) {
                  const offset = seamEnd - leftLen
                  setTail(offset === chunk.length ? EMPTY_BUF : chunk.subarray(offset))
                } else {
                  appendTail(chunk)
                }
              } else {
                setTail(chunk)
              }
              return
            }
            inScanner = true
            try {
              if (tail.length > 0) {
                const carry = tail
                setTail(EMPTY_BUF)
                scanner.feed(decoder.decode(carry, { stream: true }))
              }
              scanner.feed(decoder.decode(chunk, { stream: true }))
            } catch (error) {
              finishErr(error)
              return
            }
            if (reply) {
              finishOk(reply, true)
              return
            }
            if (scanner.isIdle() && chunk[chunk.length - 1] === 0x0a) {
              inScanner = false
            }
            return
          }
          try {
            scanner.feed(decoder.decode(chunk, { stream: true }))
          } catch (error) {
            finishErr(error)
            return
          }
          if (reply) {
            finishOk(reply, true)
            return
          }
          if (scanner.isIdle() && chunk[chunk.length - 1] === 0x0a) {
            inScanner = false
          }
        }
        const onSrcEnd = () => {
          if (settled) return
          for (let i = 0; i < onEnd.length; i++) onEnd[i]()
          try {
            if (!inScanner && tail.length > 0) {
              const carry = tail
              setTail(EMPTY_BUF)
              scanner.feed(decoder.decode(carry, { stream: true }))
            }
            scanner.feed(decoder.decode())
            if (!reply) scanner.finish()
          } catch (error) {
            finishErr(error)
            return
          }
          finishOk(reply, false)
        }
        const onSrcError = (error: unknown) => finishErr(error)
        const onSrcClose = () => {
          if (!settled) finishErr(new Error("Premature close"))
        }
        src.once("end", onSrcEnd)
        src.once("error", onSrcError)
        src.once("close", onSrcClose)
        src.on("data", onData)
        if (!settled) src.resume()
      })
      if (doneReply) return doneReply
    }
    if (sawTerminalError) throw new Error("Missing completion")
    throw new TruncatedStreamError("responses stream ended before its final event")
  }

  const reader = stream.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      scanner.feed(decoder.decode(value, { stream: true }))
      if (reply) {
        await reader.cancel().catch(() => {})
        return reply
      }
    }
    scanner.feed(decoder.decode())
    if (reply) return reply
    scanner.finish()
  } finally {
    reader.releaseLock()
  }
  if (sawTerminalError) throw new Error("Missing completion")
  throw new TruncatedStreamError("responses stream ended before its final event")
}
