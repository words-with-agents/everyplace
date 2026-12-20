import { createHash } from "node:crypto"

function count(value, min = 1) {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError("Invalid token count.")
  return value
}

// Adapted from T3 Code's handoffBudget.ts. See NOTICE for the original MIT license.
export function contextBudget({
  provider, model, sessionId, nativeId, usage, windowTokens, tokenCap = 16_000,
  estimatedTokens = 0, prompt = "", attachments = [],
}) {
  if (![provider, model, sessionId, nativeId].every(value => typeof value === "string" && value.trim()))
    throw new TypeError("Identify the provider, model, session and native thread.")
  if (typeof prompt !== "string") throw new TypeError("Expected a text prompt.")

  const sameThread = usage?.provider === provider && usage.sessionId === sessionId && usage.nativeId === nativeId
  const reported = sameThread && usage.model === model ? usage : null
  const limit = Math.min(
    count(windowTokens ?? reported?.maxTokens ?? 128_000),
    count(reported?.maxTokens ?? Number.MAX_SAFE_INTEGER),
    count(reported?.autoCompactThreshold ?? Number.MAX_SAFE_INTEGER),
  )
  const used = count(sameThread ? usage.usedTokens : estimatedTokens, 0)
  const current = Buffer.byteLength(JSON.stringify(prompt)) +
    attachments.reduce((sum, item) => sum + (item.type === "image" ? 8192 : 4096), 0)
  const reserve = Math.min(Math.ceil(limit / 2), Math.max(16_000, sameThread ? 0 : Math.ceil(limit / 4)))
  const maxBytes = Math.max(0, Math.min(64_000, count(tokenCap) * 4, limit - used - current - reserve))
  return { limit, used, maxBytes, shouldPrepare: used >= limit * 0.65 && maxBytes > 0 }
}

function revision({ provider, model, sessionId, nativeId, messages }) {
  if (!Array.isArray(messages) || !messages.length) throw new TypeError("Expected conversation messages.")
  // Keep the saved JSON format [provider, model, sessionId, nativeId, turns] without building one string for the whole conversation.
  const hash = createHash("sha256")
  hash.update(JSON.stringify([provider, model, sessionId, nativeId, []]).slice(0, -2))
  for (const [index, { role, text }] of messages.entries()) {
    if (!["user", "assistant"].includes(role) || typeof text !== "string")
      throw new TypeError("Expected user or assistant text.")
    if (index) hash.update(",")
    hash.update(JSON.stringify([role, text]))
  }
  return hash.update("]]").digest("hex")
}

function checked(text, maxBytes) {
  if (typeof text !== "string" || !text.trim()) throw new TypeError("The summary is empty.")
  if (Buffer.byteLength(text) > maxBytes) throw new RangeError("The summary exceeds the available context.")
  return text
}

/** Start while a turn is idle. No mutation of the caller's conversation or native session. */
export async function prepareContext(state, summarize, { signal, force = false } = {}) {
  const { maxBytes, shouldPrepare } = contextBudget(state)
  if (!maxBytes || (!force && !shouldPrepare)) return null
  signal?.throwIfAborted()
  const key = revision(state)
  const messages = state.messages.map(({ role, text }) => ({ role, text }))
  const text = await summarize({ messages, maxBytes, signal })
  signal?.throwIfAborted()
  return { revision: key, text: checked(text, maxBytes) }
}

/** Recheck both the thread and the space left by the next turn before using a prepared summary. */
export function applyContext(state, prepared) {
  if (prepared?.revision !== revision(state)) throw new Error("The prepared context is stale.")
  return checked(prepared.text, contextBudget(state).maxBytes)
}
