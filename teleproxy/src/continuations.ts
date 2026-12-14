export const turnStateHeader = "x-codex-turn-state"

const maxObservedBytes = 1024 * 1024

export function trackResponseIds(response: Response, bind: (id: string) => void): Response {
  const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
  if (!response.body || (type !== "text/event-stream" && type !== "application/json")) return response
  const sse = type === "text/event-stream"
  const decoder = new TextDecoder()
  let pending = ""
  let oversized = false
  function record(data: string) {
    let event
    try {
      event = JSON.parse(data)
    } catch {
      return
    }
    const id = sse ? event?.response?.id : event?.id
    if (typeof id === "string" && id && (!sse || event.type === "response.created" || event.type === "response.completed")) bind(id)
  }
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true })
      if (sse) {
        const events = pending.split(/\r?\n\r?\n/)
        pending = events.pop()!
        for (const event of events) {
          if (!oversized && event.length <= maxObservedBytes) {
            record(event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n"))
          }
          oversized = false
        }
      }
      if (pending.length > maxObservedBytes || oversized) {
        oversized = true
        pending = sse ? pending.slice(-3) : ""
      }
      controller.enqueue(chunk)
    },
    flush() {
      if (!sse && !oversized) record(pending + decoder.decode())
    },
  }))
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}
