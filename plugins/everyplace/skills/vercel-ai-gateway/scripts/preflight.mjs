#!/usr/bin/env node
// Checks one Vercel AI Gateway generation against a USD budget before anything is sent.
// It never touches the network: the caller passes the selected team, the credential's team,
// the result of gateway.getAvailableModels() and, when available, gateway.getCredits().
// Contract checked against @ai-sdk/gateway 4.0.167 (src/gateway-fetch-metadata.ts, gateway-provider-options.ts, errors/create-gateway-error.ts).
// Usage: node preflight.mjs plan.json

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
  const text = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : String(value ?? "")
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text.trim())
  if (!match) return undefined
  const fraction = (match[2] ?? "").slice(0, Number(SCALE)).padEnd(Number(SCALE), "0")
  return BigInt(match[1]) * ONE + BigInt(fraction)
}

function format(amount) {
  const whole = amount / ONE
  const fraction = (amount % ONE).toString().padStart(Number(SCALE), "0").replace(/0+$/, "")
  return fraction ? `${whole}.${fraction}` : String(whole)
}

const sameTeam = (a, b) => typeof a === "string" && typeof b === "string" && a.trim() !== "" && a.trim().toLowerCase() === b.trim().toLowerCase()

export function planGeneration(plan) {
  const team = plan?.team
  const credential = plan?.credential ?? {}
  if (typeof team !== "string" || !team.trim()) return fail("team_missing", "Choose the Vercel team that pays for this request.")
  if (!["api-key", "access-token", "oidc"].includes(credential.kind)) return fail("credential_unknown", "Say whether the credential is an AI Gateway API key, a Vercel access token or an OIDC token.")
  if (!credential.team) return fail("team_unverified", `Nothing shows which team the ${credential.kind} belongs to.`, "Read the team from the page or command where the credential was created, and pass it as credential.team.")
  if (!sameTeam(credential.team, team)) return fail("wrong_team", `The ${credential.kind} belongs to ${credential.team}, not the selected team ${team}.`)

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
    if (key in UNBOUNDED_OPTIONS) return fail("cost_unbounded", `providerOptions.gateway.${key} is not allowed: ${UNBOUNDED_OPTIONS[key]}.`)
    if (!SAFE_OPTIONS.has(key)) return fail("cost_unbounded", `providerOptions.gateway.${key} is not a known price-neutral option.`)
  }

  const maxOutputTokens = plan.maxOutputTokens
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) return fail("cost_unbounded", "Set maxOutputTokens to a positive whole number so the output has a ceiling.")
  if (typeof plan.prompt !== "string" || !plan.prompt) return fail("prompt_missing", "Pass the exact prompt that will be sent.")
  const input = usd(entry.pricing?.input)
  const output = usd(entry.pricing?.output)
  if (input === undefined || output === undefined) return fail("pricing_unknown", `AI Gateway lists no token price for ${plan.model}.`, "A model whose entry in getAvailableModels() has pricing.input and pricing.output.")
  const budget = usd(plan.budgetUsd)
  if (budget === undefined || budget === 0n) return fail("budget_missing", "Set budgetUsd to the most this request may cost, in USD.")

  // Every token covers at least one byte of UTF-8 in byte-level tokenizers, so bytes bound the prompt tokens.
  const inputTokens = Buffer.byteLength(plan.prompt, "utf8") + PROMPT_OVERHEAD_TOKENS
  const maxCost = BigInt(inputTokens) * input + BigInt(maxOutputTokens) * output
  const bound = { inputTokens, maxOutputTokens, maxCostUsd: format(maxCost), budgetUsd: format(budget) }
  if (maxCost > budget) return { ...fail("over_budget", `The request could cost up to $${bound.maxCostUsd}, above the $${bound.budgetUsd} budget.`), bound }

  const balance = plan.credits ? usd(plan.credits.balance) : undefined
  if (plan.credits && balance === undefined) return fail("credits_unreadable", "The credits response has no readable balance.")
  if (balance !== undefined && maxCost > balance) return { ...fail("insufficient_credits", `The team has $${format(balance)} of AI Gateway credits, below the $${bound.maxCostUsd} bound.`), bound }

  const request = {
    gateway: credential.kind === "access-token" ? { teamIdOrSlug: team } : {},
    generateText: { model: plan.model, prompt: plan.prompt, maxOutputTokens, maxRetries: 0, ...(Object.keys(options).length ? { providerOptions: { gateway: options } } : {}) },
  }
  const result = { ok: true, dryRun: plan.execute !== true, team, bound, creditsChecked: balance !== undefined, request }
  if (result.dryRun) return result
  if (usd(plan.confirmedMaxCostUsd) !== maxCost) return { ...fail("unconfirmed", `The user has not confirmed the $${bound.maxCostUsd} bound for this exact request.`), bound }
  return result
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
  const error = body?.error ?? {}
  const [outcome, summary] = ERRORS[error.type] ?? (status === 401 || status === 403 ? ERRORS.forbidden : ["failed", "AI Gateway returned an error."])
  return {
    outcome,
    status,
    retry: false,
    message: typeof error.message === "string" ? error.message : summary,
    ...(body?.generationId ? { generationId: body.generationId } : {}),
    next: "Stop and report this to the user. Do not send the request again or switch team, model or credential.",
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.argv[2]
  if (!path) {
    console.error("Usage: node preflight.mjs plan.json")
    process.exit(2)
  }
  const result = planGeneration(JSON.parse(readFileSync(path, "utf8")))
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}
