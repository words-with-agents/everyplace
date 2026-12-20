import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { applyContext, contextBudget, prepareContext } from "@everyplace/ai-context"

const identity = { provider: "local", model: "agent", sessionId: "session", nativeId: "thread" }
const state = {
  ...identity, windowTokens: 200_000,
  usage: { ...identity, usedTokens: 70_000, maxTokens: 128_000, autoCompactThreshold: 100_000 },
  messages: [{ role: "user", text: "Save this work." }, { role: "assistant", text: "Testing." }],
}

test("budget counts serialized text, attachments, native occupancy and room for work", () => {
  const result = contextBudget({ ...state, prompt: "é\n", attachments: [{ type: "image" }, { type: "pdf" }] })
  assert.deepEqual(result, { limit: 100_000, used: 70_000, maxBytes: 100_000 - 70_000 - 6 - 8192 - 4096 - 16_000, shouldPrepare: true })
  assert.equal(contextBudget({ ...state, windowTokens: 5000 }).maxBytes, 0)
  assert.equal(contextBudget({ ...identity, tokenCap: 123 }).maxBytes, 492)
  assert.throws(() => contextBudget({ ...identity, estimatedTokens: -1 }), /token count/)
})

test("changing models keeps occupancy but drops old thresholds, other sessions lose both", () => {
  assert.deepEqual(contextBudget({ ...state, model: "other" }), { limit: 200_000, used: 70_000, maxBytes: 64_000, shouldPrepare: false })
  for (const key of ["sessionId", "nativeId", "provider"]) {
    assert.deepEqual(contextBudget({ ...state, [key]: "other", estimatedTokens: 500 }), { limit: 200_000, used: 500, maxBytes: 64_000, shouldPrepare: false })
  }
})

test("background work is conditional and cancellable, and leaves original messages intact", async () => {
  assert.equal(await prepareContext({ ...identity }, assert.fail), null)
  assert.equal(await prepareContext({ ...state, windowTokens: 100 }, assert.fail, { force: true }), null)
  const controller = new AbortController()
  await assert.rejects(prepareContext(state, ({ signal }) => {
    assert.equal(signal, controller.signal)
    controller.abort()
    return "done"
  }, { signal: controller.signal }), { name: "AbortError" })
  const pending = prepareContext(state, async ({ messages, maxBytes }) => {
    assert.equal(maxBytes, 13998)
    messages.pop()
    return "Testing the save."
  })
  const prepared = await pending
  assert.equal(state.messages.length, 2)
  assert.equal(applyContext(state, JSON.parse(JSON.stringify(prepared))), "Testing the save.")
  for (const key of Object.keys(identity)) assert.throws(() => applyContext({ ...state, [key]: "new" }, prepared), /stale/)
  assert.throws(() => applyContext({ ...state, messages: state.messages.slice(1) }, prepared), /stale/)
  assert.throws(() => applyContext({ ...state, prompt: "a".repeat(14000) }, prepared), /exceeds/)
})

test("saved revisions still match the JSON of the whole conversation", async () => {
  const snapshot = { ...state, messages: [
    { role: "user", text: "¿Listo?\n\"💬\"" },
    { role: "assistant", text: "\\done" },
  ] }
  const turns = snapshot.messages.map(({ role, text }) => [role, text])
  const json = JSON.stringify([state.provider, state.model, state.sessionId, state.nativeId, turns])
  const saved = { revision: createHash("sha256").update(json).digest("hex"), text: "ready" }
  assert.equal(applyContext(snapshot, saved), "ready")
  assert.deepEqual(await prepareContext(snapshot, () => "ready"), saved)
})

test("UTF-8 limits apply both when preparing and when consuming cached text", async () => {
  const tiny = { ...state, tokenCap: 1 }
  await assert.rejects(prepareContext(tiny, () => "ééé"), /exceeds/)
  await assert.rejects(prepareContext(tiny, () => " "), /empty/)
  const ready = await prepareContext(tiny, () => "éé")
  assert.equal(applyContext(tiny, ready), "éé")
  assert.throws(() => applyContext(tiny, { ...ready, text: "12345" }), /exceeds/)
})
