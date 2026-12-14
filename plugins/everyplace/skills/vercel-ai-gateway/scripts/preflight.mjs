#!/usr/bin/env node
// Estimates the catalog cost of one Vercel AI Gateway text request. Never approves spending.
// It never touches the network: the caller passes the selected team, the credential's team,
// the result of gateway.getAvailableModels() and, when available, gateway.getCredits().
// Contract checked against @ai-sdk/gateway 4.0.167 (src/gateway-fetch-metadata.ts, gateway-provider-options.ts, errors/create-gateway-error.ts).
// Usage: node preflight.mjs <plan.json|->

import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

const SCALE = 18n
const ONE = 10n ** SCALE
// Chat templates add a few tokens per message. This margin is not measured per model.
export const PROMPT_OVERHEAD_TOKENS = 256
// Options that keep the price of the request at the catalog price of the one model asked for.
const SAFE_OPTIONS = new Set(["only", "order", "tags", "user", "zeroDataRetention", "disallowPromptTraining", "headquarters", "has", "quotaEntityId"])
const UNBOUNDED_OPTIONS = {
  models: "fallback models are billed at their own prices",
  byok: "BYOK requests are billed by the provider, outside AI Gateway credits",
  caching: "cache writes are priced above input tokens",
  serviceTier: "a service tier changes the price per token",
}

const fail = (reason, message, prerequisite) => ({ ok: false, reason, message, ...(prerequisite ? { prerequisite } : {}) })

function usd(value) {
  if (typeof value !== "string" && typeof value !== "number") return undefined
  const text = String(value)
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text.trim())
  if (!match || (match[2]?.length ?? 0) > Number(SCALE)) return undefined
  const fraction = (match[2] ?? "").padEnd(Number(SCALE), "0")
  return BigInt(match[1]) * ONE + BigInt(fraction)
}

function format(amount) {
  const whole = amount / ONE
  const fraction = (amount % ONE).toString().padStart(Number(SCALE), "0").replace(/0+$/, "")
  return fraction ? `${whole}.${fraction}` : String(whole)
}

export function planGeneration(plan) {
  const team = plan?.team
  const credential = plan?.credential ?? {}
  if (typeof team !== "string" || !team.trim()) return fail("team_missing", "Choose the Vercel team that pays for this request.")
  if (!["api-key", "access-token", "oidc"].includes(credential.kind)) return fail("credential_unknown", "Say whether the credential is an AI Gateway API key, a Vercel access token or an OIDC token.")
  if (!credential.team) return fail("team_unverified", `Nothing shows which team the ${credential.kind} belongs to.`, "Read the team from the page or command where the credential was created, and pass it as credential.team.")
  if (credential.team !== team) return fail("wrong_team", "The credential team must exactly match the selected team.")

  const entry = plan.catalog?.models?.find(model => model.id === plan.model)
  if (!entry) return fail("model_unavailable", `${plan.model} is not in this team's AI Gateway model list.`)
  const modelType = entry.modelType ?? "language"
  if (plan.modality === "image") {
    if (modelType !== "image") return fail("wrong_modality", `${plan.model} is a ${modelType} model, not an image model.`)
    return fail(
      "image_cost_unbounded",
      "AI Gateway's model list prices tokens only, so the cost of an image generation cannot be bounded before it runs.",
      "A per-image price for this model and size from AI Gateway itself, or a credential with a hard spend cap on the selected team, confirmed by the team owner.",
    )
  }
  if (plan.modality !== "text") return fail("modality_unknown", "Set modality to text or image.")
  if (modelType !== "language") return fail("wrong_modality", `${plan.model} is a ${modelType} model, not a text model.`)

  const options = plan.gateway ?? {}
  for (const key of Object.keys(options)) {
    if (Object.hasOwn(UNBOUNDED_OPTIONS, key)) return fail("cost_unbounded", `providerOptions.gateway.${key} is not allowed: ${UNBOUNDED_OPTIONS[key]}.`)
    if (!SAFE_OPTIONS.has(key)) return fail("cost_unbounded", `providerOptions.gateway.${key} is not a known price-neutral option.`)
  }

  const maxOutputTokens = plan.maxOutputTokens
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) return fail("cost_unbounded", "Set maxOutputTokens to a positive whole number so the output has a ceiling.")
  if (typeof plan.prompt !== "string" || !plan.prompt) return fail("prompt_missing", "Pass the prompt to estimate.")
  const input = usd(entry.pricing?.input)
  const output = usd(entry.pricing?.output)
  if (input === undefined || output === undefined) return fail("pricing_unknown", `AI Gateway lists no token price for ${plan.model}.`, "A model whose entry in getAvailableModels() has pricing.input and pricing.output.")
  const budget = usd(plan.budgetUsd)
  if (budget === undefined || budget === 0n) return fail("budget_missing", "Set budgetUsd to the most this request may cost, in USD.")

  const inputTokens = Buffer.byteLength(plan.prompt, "utf8") + PROMPT_OVERHEAD_TOKENS
  const cost = BigInt(inputTokens) * input + BigInt(maxOutputTokens) * output
  const estimate = { inputTokens, maxOutputTokens, estimatedCostUsd: format(cost), budgetUsd: format(budget) }
  if (cost > budget) return { ...fail("over_budget", "The estimate exceeds the budget."), estimate }

  const balance = plan.credits ? usd(plan.credits.balance) : undefined
  if (plan.credits && balance === undefined) return fail("credits_unreadable", "The credits response has no readable balance.")
  if (balance !== undefined && cost > balance) return { ...fail("insufficient_credits", "The estimate exceeds the team's credit balance."), estimate }

  if (plan.execute === true) {
    return {
      ...fail("text_cost_unbounded", "Confirming an estimate cannot cap the charge.", "A verified spending cap enforced by the provider for this request."),
      estimate,
    }
  }
  return { ok: true, dryRun: true, team, estimate, creditsChecked: balance !== undefined }
}

const ERRORS = {
  authentication_error: ["denied", "AI Gateway rejected the credential."],
  forbidden: ["denied", "AI Gateway refused the request for this team."],
  access_policy_denied: ["denied", "A team access policy blocks this model or provider."],
  rate_limit_exceeded: ["rate_limited", "AI Gateway rate limited the request."],
  model_not_found: ["model_unavailable", "AI Gateway does not serve this model to the team."],
  invalid_request_error: ["invalid_request", "AI Gateway rejected the request shape."],
}

// Turns a failed AI Gateway response into a final report. Nothing here is retried.
export function classifyGatewayError(status, body) {
  const type = body?.error?.type
  const [outcome, summary] = typeof type === "string" && Object.hasOwn(ERRORS, type) ? ERRORS[type] : status === 401 || status === 403 ? ERRORS.forbidden : ["failed", "AI Gateway returned an error."]
  return {
    outcome,
    status,
    retry: false,
    message: summary,
    next: "Stop and report this to the user. Do not send the request again or switch team, model or credential.",
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.argv[2]
  if (!path) {
    console.error("Usage: node preflight.mjs <plan.json|->")
    process.exit(2)
  }
  const input = readFileSync(path === "-" ? 0 : path, "utf8")
  let plan
  try {
    plan = JSON.parse(input)
  } catch {
    console.error("Plan must be valid JSON.")
    process.exit(2)
  }
  const result = planGeneration(plan)
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}
