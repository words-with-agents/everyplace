import { containsSecret } from "./redaction.mjs"

// 401, 403, 408 and 429 say nothing about the input, so they stay "could not confirm".
const NOT_ABOUT_INPUT = new Set([401, 403, 408, 429])
const STATUS = /^\W*(?:(?:error|http|status)\W*)*(4\d\d)\b\W*([\s\S]*)$/i
const MAX_REASON = 200

// What a tool error says about a refused change: `{ status, reason }`, or null when the error is not a 4xx refusal.
export function rejection({ content, structuredContent, isError }) {
  if (!isError) return null
  const text = Array.isArray(content) ? content.find(block => block?.type === "text" && typeof block.text === "string")?.text : undefined
  const structured = Number(structuredContent?.statusCode ?? structuredContent?.status)
  const fromText = typeof text === "string" ? STATUS.exec(text.trim()) : null
  const status = Number.isInteger(structured) ? structured : fromText && Number(fromText[1])
  if (!status || status < 400 || status > 499 || NOT_ABOUT_INPUT.has(status)) return null
  const said = [structuredContent?.message, structuredContent?.error].find(value => typeof value === "string") ?? fromText?.[2] ?? ""
  return { status, reason: safeReason(said) }
}

// Keeps the words that say what to fix and drops whatever could name a person, an account or the content.
function safeReason(text) {
  if (containsSecret(text)) return ""
  const reason = text.split("\n")[0]
    .replace(/https?:\/\/\S+/gi, "[link]")
    .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, "[email]")
    .replace(/"[^"]*"|(?<!\w)'[^']*'(?!\w)|`[^`]*`|“[^”]*”/g, "[text]")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, "[id]")
    .replace(/\b(?=[\w-]*\d)[\w-]{16,}\b|\b[A-Za-z0-9_-]{32,}\b|\d{6,}/g, "[id]")
    .replace(/\s+/g, " ").trim()
  return reason.length > MAX_REASON ? reason.slice(0, MAX_REASON - 1) + "…" : reason
}

export function rejectionMessage({ status, reason }) {
  return `The tool rejected the change (${status})${reason ? `: ${reason.replace(/[.\s]+$/, "")}` : ", and its reason was withheld because it may hold sensitive data"}. `
    + "Nothing was changed. Fix the input and retry."
}
