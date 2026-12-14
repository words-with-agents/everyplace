---
name: vercel-ai-gateway
description: Use when the user asks to verify or run a text or image generation through Vercel AI Gateway on a chosen Vercel team, and the cost must stay within a budget they set.
---

Generation spends the team's AI Gateway credits. `everyplace gateway` and Executor only read, so never send a generation through them. Every check here is a dry run until the user confirms the exact cost bound for the exact request.

## Inputs to collect

Ask for each one. Never guess or pick a default.

1. The Vercel team, by ID (`team_…`) or slug.
2. The credential kind: an AI Gateway API key, a Vercel access token or an OIDC token. Read the team it belongs to from the page or command where it was created. Never ask for the secret in chat. It stays in `AI_GATEWAY_API_KEY` or the user's own environment.
3. Text or image, the model ID and the exact prompt.
4. A budget in USD for this one request, and for text a `maxOutputTokens` ceiling.

## Dry run

1. With the same credential and team, call `gateway.getAvailableModels()` from `@ai-sdk/gateway`. For an API key or OIDC token, also call `gateway.getCredits()`. These read metadata and do not generate. Do not call `getSpendReport()`: Custom Reporting is billed.
2. Write a plan file with `team`, `credential: { kind, team }`, `modality`, `model`, `prompt`, `maxOutputTokens`, `budgetUsd`, `catalog` (the `getAvailableModels()` result) and `credits` when you have them. Add `gateway` only for routing options such as `only`, `order` or `tags`.
3. Run `node scripts/preflight.mjs plan.json` from this skill's folder. It reads nothing from the network.
4. Show the user the result. On `ok: true`, show `bound.maxCostUsd` and the `request`. On `ok: false`, show `message` and `prerequisite`, then stop.

The preflight bounds a text request as prompt bytes plus 256 tokens at the listed input price, plus `maxOutputTokens` at the listed output price. It refuses:

- `wrong_team`, `team_unverified`: the credential is not proven to belong to the selected team.
- `over_budget`, `insufficient_credits`: the bound is above the budget or the team's balance.
- `pricing_unknown`, `cost_unbounded`, `budget_missing`: no listed price, no output ceiling, no budget, or a gateway option that changes the price (`models`, `byok`, `caching`, `serviceTier`, or any option it does not know).
- `image_cost_unbounded`: the model list prices tokens only, so no image generation can be bounded yet. It needs a per-image price for the model and size from AI Gateway itself, or a credential with a hard spend cap on the selected team that the team owner confirms. Until one exists, do not generate images.

## Run one request

Only after the user confirms the shown bound for this request in this conversation:

1. Set `execute: true` and `confirmedMaxCostUsd` to that bound, and run the preflight again. It must return `ok: true` and `dryRun: false`. Any change to team, model, prompt, ceiling or options needs a new confirmation.
2. Send the `request` once: `createGateway(request.gateway)` and `generateText({ ...request.generateText, model: gateway(request.generateText.model) })`. Keep `maxRetries: 0`. The AI SDK retries twice by default.
3. On an error, pass the HTTP status and JSON body to `classifyGatewayError` from the same script, report the outcome and stop. Do not resend, and do not switch team, model or credential to get past a denial, a rate limit or a missing model.
4. Report the generation ID and the usage the response returned. Compare it with the bound.
