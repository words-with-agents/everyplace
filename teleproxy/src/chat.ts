import { readResponsesStream } from "ai-protocols/responses"

type Message = { role: string, content: string }
type TextChat = { model: string, messages: Message[], stream?: boolean, max_tokens?: number }

// The CI probe uses non-streaming text chat. Do not silently drop tools, images or generation options.
export function textChat(chat: TextChat, alias?: string) {
  if (!Array.isArray(chat?.messages) || !chat.messages.length || typeof chat.model !== "string"
    || chat.stream || Object.keys(chat).some(k => !["model", "messages", "stream", "max_tokens"].includes(k))
    || chat.messages.some(m => !m || !["developer", "system", "user", "assistant"].includes(m.role)
      || typeof m.content !== "string" || Object.keys(m).some(k => k !== "role" && k !== "content"))) return
  const match = /^([\w.-]+)(?:\((low|medium|high|xhigh)\))?$/.exec(chat.model)
  const model = match?.[1] === "pullfrog" ? alias : match?.[1]
  if (!model) return
  return {
    model, stream: true, store: false, instructions: "", input: chat.messages,
    max_output_tokens: chat.max_tokens,
    reasoning: match?.[2] ? { effort: match[2] } : undefined,
  }
}

export async function chatReply(stream: Response) {
  if (!stream.ok || !stream.body) return stream
  for await (const event of readResponsesStream(stream.body)) {
    if (event.type !== "response.completed" && event.type !== "response.incomplete") continue
    const { id, created_at, model, output, usage, incomplete_details } = event.response
    const content = output.flatMap(item => item.type === "message"
      ? item.content.map(part => part.type === "output_text" ? part.text : part.refusal) : []).join("")
    const finish = incomplete_details?.reason === "max_output_tokens" ? "length" : incomplete_details?.reason || "stop"
    return Response.json({
      id, object: "chat.completion", created: created_at, model,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }],
      usage: usage && { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.total_tokens },
    })
  }
  throw new Error("Missing completion")
}
