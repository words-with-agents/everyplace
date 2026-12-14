import { readResponsesStream, type ResponsesInputItem, type ResponsesResponse } from "ai-protocols/responses"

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
  temperature?: number
  top_p?: number
}

const fields = new Set(["model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens",
  "tools", "tool_choice", "parallel_tool_calls", "reasoning_effort", "temperature", "top_p"])

export function chatRequest(chat: Chat, alias?: string) {
  if (!Array.isArray(chat?.messages) || !chat.messages.length || typeof chat.model !== "string"
    || Object.keys(chat).some(k => !fields.has(k)) || (chat.stream !== undefined && typeof chat.stream !== "boolean")
    || (chat.tools && (!Array.isArray(chat.tools) || chat.tools.some(t => t?.type !== "function" || !t.function?.name)))) return
  const match = /^([\w.-]+)(?:\((low|medium|high|xhigh)\))?$/.exec(chat.model)
  const model = match?.[1] === "pullfrog" ? alias : match?.[1]
  if (!model || (chat.max_tokens != null && chat.max_completion_tokens != null)) return
  const input: ResponsesInputItem[] = []
  for (const m of chat.messages) {
    if (!m || !["developer", "system", "user", "assistant", "tool"].includes(m.role)
      || Object.keys(m).some(k => !["role", "content", "tool_calls", "tool_call_id"].includes(k))) return
    let content = m.content
    if (Array.isArray(content)) {
      if (content.some(part => part?.type !== "text" || typeof part.text !== "string")) return
      content = content.map(part => part.text).join("")
    }
    if (m.role === "tool") {
      if (typeof content !== "string" || !m.tool_call_id || m.tool_calls) return
      input.push({ type: "function_call_output", call_id: m.tool_call_id, output: content })
      continue
    }
    if (typeof content === "string") input.push({ role: m.role, content })
    else if (content != null || !m.tool_calls?.length) return
    if (!m.tool_calls) continue
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) return
    for (const call of m.tool_calls) {
      if (call?.type !== "function" || !call.id || !call.function?.name || typeof call.function.arguments !== "string") return
      input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments })
    }
  }
  const choice = chat.tool_choice
  if (typeof choice === "object" && (choice?.type !== "function" || !choice.function?.name)) return
  const effort = chat.reasoning_effort ?? match?.[2]
  return {
    model, stream: true, store: false, instructions: "", input,
    max_output_tokens: chat.max_completion_tokens ?? chat.max_tokens,
    reasoning: effort ? { effort } : undefined,
    tools: chat.tools?.map(t => ({ ...t.function, type: "function" })),
    tool_choice: typeof choice === "object" ? { type: "function", name: choice.function.name } : choice,
    parallel_tool_calls: chat.parallel_tool_calls, temperature: chat.temperature, top_p: chat.top_p,
  }
}

function finish({ incomplete_details, output }: ResponsesResponse) {
  if (incomplete_details) return incomplete_details.reason === "max_output_tokens" ? "length" : incomplete_details.reason
  return output.some(item => item.type === "function_call") ? "tool_calls" : "stop"
}

function usage({ usage }: ResponsesResponse) {
  return usage && { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.total_tokens }
}

async function* chunks(body: ReadableStream<Uint8Array>, includeUsage: boolean) {
  const encoder = new TextEncoder()
  const calls = new Map<number, number>()
  let meta: { id: string, object: string, created: number, model: string } | undefined
  for await (const event of readResponsesStream(body)) {
    if (event.type === "error" || event.type === "response.failed") throw new Error("Chat generation failed")
    if (event.type === "response.created") {
      const { id, created_at, model } = event.response
      meta = { id, object: "chat.completion.chunk", created: created_at, model }
    }
    if (!meta) continue
    const chunk = (delta: object, finish_reason: string | null = null) =>
      encoder.encode("data: " + JSON.stringify({ ...meta, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n")
    if (event.type === "response.created") yield chunk({ role: "assistant", content: "" })
    if (event.type === "response.output_text.delta") yield chunk({ content: event.delta })
    if (event.type === "response.refusal.delta") yield chunk({ refusal: event.delta })
    if (event.type === "response.output_item.added" && event.item.type === "function_call") {
      const index = calls.size
      calls.set(event.output_index, index)
      yield chunk({ tool_calls: [{ index, id: event.item.call_id, type: "function",
        function: { name: event.item.name, arguments: event.item.arguments } }] })
    }
    if (event.type === "response.function_call_arguments.delta") {
      const index = calls.get(event.output_index)
      if (index === undefined) throw new Error("Missing function call")
      yield chunk({ tool_calls: [{ index, function: { arguments: event.delta } }] })
    }
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      yield chunk({}, finish(event.response))
      if (includeUsage) yield encoder.encode("data: " + JSON.stringify({ ...meta, choices: [], usage: usage(event.response) }) + "\n\n")
      yield encoder.encode("data: [DONE]\n\n")
      return
    }
  }
  throw new Error("Missing completion")
}

export async function chatReply(stream: Response, streaming: boolean, includeUsage: boolean) {
  if (!stream.ok || !stream.body) return stream
  if (streaming) {
    const iterator = chunks(stream.body, includeUsage)
    return new Response(new ReadableStream({
      async pull(controller) {
        const { done, value } = await iterator.next()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      async cancel() { await iterator.return(undefined) },
    }), { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
  }
  for await (const event of readResponsesStream(stream.body)) {
    if (event.type !== "response.completed" && event.type !== "response.incomplete") continue
    const { id, created_at, model, output } = event.response
    const content = output.flatMap(item => item.type === "message"
      ? item.content.map(part => part.type === "output_text" ? part.text : part.refusal) : []).join("")
    const calls = output.flatMap(item => item.type === "function_call"
      ? [{ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } }] : [])
    const message = { role: "assistant", content: content || null, tool_calls: calls.length ? calls : undefined }
    return Response.json({
      id, object: "chat.completion", created: created_at, model,
      choices: [{ index: 0, message, finish_reason: finish(event.response) }], usage: usage(event.response),
    })
  }
  throw new Error("Missing completion")
}
