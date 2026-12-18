import assert from "node:assert/strict"
import { test } from "node:test"
import { codex, google, identity } from "../cli/src/billing-data.mjs"

const chatgpt = (tier, line, credit) => `Billing\nChatGPT ${tier}\n${line}\n$${credit} in API credits each month`

test("a ChatGPT plan that is canceled and won't renew ends on its last day", () => {
  assert.deepEqual(
    codex(chatgpt("Pro 200", "Your plan is canceled and won't renew. Your access ends January 17, 2027.", 200)),
    { tier: "Pro 200", endsOn: "2027-01-17", apiCredit: 200 })
  assert.deepEqual(
    codex(chatgpt("Pro 500", "Your plan is canceled and won't renew on December 30, 2026.", 500)),
    { tier: "Pro 500", endsOn: "2026-12-30", apiCredit: 500 })
  assert.deepEqual(
    codex(chatgpt("Plus", "Your plan is canceled and won’t renew. Your access ends January 17, 2027.", 20)),
    { tier: "Plus", endsOn: "2027-01-17", apiCredit: 20 })
})

test("ChatGPT renewals, scheduled switches and unknown text", () => {
  assert.deepEqual(codex("ChatGPT Plus\nYour plan renews on January 3, 2027."), { tier: "Plus", renewsOn: "2027-01-03" })
  assert.deepEqual(codex("ChatGPT Pro 200\nYour plan changes to Plus on January 3, 2027."),
    { tier: "Pro 200", changesOn: "2027-01-03", nextTier: "Plus" })
  assert.deepEqual(codex("ChatGPT Plus\nYour plan will be canceled on January 3, 2027."), { tier: "Plus", endsOn: "2027-01-03" })
  assert.equal(codex("ChatGPT Plus\nSomething new on January 3, 2027."), undefined)
  assert.equal(codex("ChatGPT Plus\nYour plan is canceled and won't renew."), undefined)
})

test("Google AI plans report an end date or a renewal, never a guess", () => {
  const row = line => `Google One\nGoogle AI Pro (5 TB)\n${line}`
  assert.deepEqual(google(row("Your subscription will end on January 4, 2027")),
    { tier: "Google AI Pro", storage: "5 TB", endsOn: "2027-01-04" })
  assert.deepEqual(google(row("Next payment: $20 on January 10, 2027")),
    { tier: "Google AI Pro", storage: "5 TB", renewsOn: "2027-01-10" })
  assert.equal(google(row("Next payment: $20 on January 10, 2027\nPayment declined")), undefined)
  assert.equal(google(row("Active")), undefined)
  assert.equal(google(row("Expires on February 31, 2027")), undefined)
})

test("account identities ignore case and spaces and differ by provider", () => {
  assert.equal(identity("codex", " Me@Example.org "), identity("codex", "me@example.org"))
  assert.notEqual(identity("codex", "me@example.org"), identity("google", "me@example.org"))
})
