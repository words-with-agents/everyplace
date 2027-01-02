import { containsSecret } from "./redaction.mjs"

// 401, 403, 408 and 429 say nothing about the input, so they stay "could not confirm".
const NOT_ABOUT_INPUT = new Set([401, 403, 408, 429])
const STATUS = /^\[?(?:(?:error|http|status)[ \t:]+)*(4\d\d)\b(?![ \t]*\/[ \t]*\d)\]?[ \t]*(?:[:-][ \t]*)?([\s\S]*)$/i
const STATUS_FIRST = /^\[?(?:(?:error|http|status)[ \t:]+)*\d{3}\b(?![ \t]*\/[ \t]*\d)/i
const CODE = /^[A-Z][A-Z_]{2,30}$/
const MAX_REASON = 200

// The 4xx a tool error names and what it says, screened: `{ status, reason }`, or null for any other error.
// With `bare`, a status that comes with no words still counts, with an empty reason.
function refusal({ content, structuredContent, isError }, bare) {
  if (!isError) return null
  const text = Array.isArray(content) ? content.find(block => block?.type === "text" && typeof block.text === "string")?.text : undefined
  const structured = Number(structuredContent?.statusCode ?? structuredContent?.status)
  const fromText = typeof text === "string" ? STATUS.exec(text.trim()) : null
  const status = Number.isInteger(structured) ? structured : fromText && Number(fromText[1])
  if (!status || status < 400 || status > 499) return null
  const said = [structuredContent?.message, structuredContent?.error].find(value => typeof value === "string") ?? fromText?.[2] ?? text
  if (!said?.trim()) return bare ? { status, reason: "" } : null
  return { status, reason: safeReason(said) }
}

// A failure the tool wrote on purpose, with a code and a message and no HTTP status, such as a plan limit: `{ code, reason }`.
// The reason is screened like a 4xx one. Any status keeps its own rule, and a code that could be a value is not one.
function coded({ content, structuredContent, isError }) {
  const { code, message, statusCode, status } = structuredContent ?? {}
  if (!isError || statusCode !== undefined || status !== undefined || typeof code !== "string" || !CODE.test(code) || typeof message !== "string") return null
  if (containsSecret(code) || STATUS_FIRST.test(message.trim())) return null
  if (Array.isArray(content) && content.some(block => typeof block?.text === "string" && STATUS_FIRST.test(block.text.trim()))) return null
  const reason = safeReason(message)
  return reason ? { code, reason } : null
}

// What a tool error says about a refused change: `{ status, reason }` for a 4xx about the input, `{ code, reason }` for a
// failure with a code and no status, or null for any other error.
export function rejection(result) {
  const refused = refusal(result)
  if (refused) return NOT_ABOUT_INPUT.has(refused.status) ? null : refused
  return coded(result)
}

// A 429 is about the tool's quota, not the input or the sign-in, so a read shows its reason too. The status alone is enough to say wait.
export function quotaRefusal(result) {
  const refused = refusal(result, true)
  return refused?.status === 429 ? refused : null
}

// Keeps the words that say what to fix and drops whatever could name a person, an account or the content.
export function safeReason(text) {
  if (containsSecret(text)) return ""
  // Mask quotes before links can consume their closing delimiter. A line break can cut a quote short.
  const reason = text.split(/[\r\n\u2028\u2029]/, 1)[0]
    .replace(/"(?:\\(?:.|$)|[^"\\])*(?:"|$)|(?<!\w)'(?:\\(?:.|$)|[^'\\]|'(?=\w))*(?:'|$)|`[^`]*(?:`|$)|“[^”]*(?:”|$)|‘[^\r\n]*/g, "[text]")
    .replace(/https?:\/\/\S+/gi, "[link]")
    .replace(/(?<![^\s@"'<>])[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, "[email]")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, "[id]")
    .replace(/\b(?=[\w-]*\d)[\w-]{16,}\b|\b[A-Za-z0-9_-]{32,}\b|\d{6,}/g, "[id]")
    .replace(/\s+/g, " ").trim()
  return reason.length > MAX_REASON ? reason.slice(0, MAX_REASON - 1) + "…" : reason
}

export function rejectionMessage({ status, code, reason }) {
  if (code) return `The tool refused the change (${code}): ${reason.replace(/[.\s]+$/, "")}. Verify the result before retrying.`
  return `The tool rejected the change (${status})${reason ? `: ${reason.replace(/[.\s]+$/, "")}` : ", and its reason was withheld because it may hold sensitive data"}. `
    + "Fix the input, and verify the result before retrying, because the tool does not say whether anything was applied."
}
