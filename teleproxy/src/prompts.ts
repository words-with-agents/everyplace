import { delimiter, isAbsolute } from "node:path"
import { pathToFileURL } from "node:url"

const allowed = new Set([
  "request", "idea", "correction", "constraint", "condition", "permission", "order", "verification", "reference",
  "turn.reference", "turn.revision", "turn.permission",
])

export type PromptTurn = { thread: string; role: "user"; text: string }
export type PromptInput = Buffer | PromptTurn[]
type Report = {
  signals: { turn: number; kind: string }[]
  diagnostics: { turn: number; code: string }[]
}

type Analyzer = (turns: PromptTurn[]) => Report | Promise<Report>

function userText(message: { role?: string; content?: unknown }) {
  if (message?.role !== "user") return ""
  if (typeof message.content === "string") return message.content.trim()
  if (!Array.isArray(message.content)) return ""
  return message.content.filter(part => (part?.type === "text" || part?.type === "input_text") && typeof part.text === "string")
    .map(part => part.text).join("\n").trim()
}

function turnsFrom(body: Buffer): PromptTurn[] {
  const request = JSON.parse(body.toString("utf8"))
  if (!request || typeof request !== "object") return []
  const messages = typeof request.input === "string" ? [{ role: "user", content: request.input }] : request.input ?? request.messages
  if (!Array.isArray(messages)) return []
  let last = messages.length - 1
  while (messages[last]?.role === "system" || messages[last]?.role === "developer") last--
  if (last < 0 || !userText(messages[last])) return []
  return messages.slice(Math.max(0, last - 31), last + 1).map(userText).filter(Boolean).map(text => ({ thread: "request", role: "user", text }))
}

export function extractPromptTurns(body: Buffer): PromptTurn[] {
  try {
    return turnsFrom(body)
  } catch {
    return []
  }
}

export async function promptPlugins(paths: string, record: (signals: Set<string>) => void) {
  const analyzers: Analyzer[] = []
  for (const file of paths.split(delimiter)) {
    if (!isAbsolute(file)) throw new Error("Provide absolute paths to trusted prompt analyzers.")
    const { analyzeTurns } = await import(pathToFileURL(file).href)
    if (typeof analyzeTurns !== "function") throw new Error("Each prompt analyzer must export analyzeTurns.")
    analyzers.push(analyzeTurns)
  }
  return async (input: PromptInput) => {
    const turns = Array.isArray(input) ? input : turnsFrom(input)
    if (!turns.length) return
    const hits = new Set<string>()
    for (const analyze of analyzers) {
      try {
        const { signals, diagnostics } = await analyze(turns)
        for (const { turn, kind } of signals) if (turn === turns.length && allowed.has(kind)) hits.add(kind)
        for (const { turn, code } of diagnostics) if (turn === turns.length && allowed.has(code)) hits.add(code)
      } catch {
        process.stderr.write('{"event":"prompt_analysis_error"}\n')
      }
    }
    record(hits)
  }
}
