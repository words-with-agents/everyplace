---
name: vercel-ai-gateway
description: Use when the user asks to check a Vercel AI Gateway generation against a team budget. Estimate text costs locally and explain why paid text and image generation are blocked.
---

Never send a generation through this skill, Everyplace, Executor or the SDK. Even an explicit confirmation of the estimate cannot enforce a per-request spending cap.

## Check the team and model

1. Use the exact team ID or slug the user selected. Verify the team on the page or command where the credential was created. Stop if that information is missing or differs from the selection. The local script can only compare the two supplied values.
2. Keep the credential in the existing client. Use the same client, team and credential for all metadata reads. Call `gateway.getAvailableModels()` from `@ai-sdk/gateway` and, for an AI Gateway API key or OIDC token, `gateway.getCredits()`. Do not call `getSpendReport()` because Custom Reporting is billed.
3. If a read fails, use `classifyGatewayError(status, body)` from the script to report the outcome. Stop without retrying, changing teams or switching credentials. Never include a key, token or raw error in the report.

## Estimate locally

Run `node scripts/preflight.mjs -` from this skill's folder with the JSON plan on standard input. Keep prompts out of files and command arguments. Include these fields.

- `team` and `credential` with `kind` (`api-key`, `oidc` or `access-token`) and `team`. Never include the credential itself.
- `catalog` from the model list and `credits` when available.
- `modality` (`text` or `image`), `model` and the user's `budgetUsd` for one request.
- For text, the exact `prompt`, a positive integer `maxOutputTokens` and any `gateway` routing options. Use decimal strings for USD amounts.

On success, report `estimate.estimatedCostUsd`, the budget and whether the balance was checked. Every success has `dryRun: true`. Stop here.

The script estimates input tokens as the prompt's UTF-8 byte count plus 256 tokens for formatting. It uses catalog prices for that input and the requested output ceiling. The formatting allowance is arbitrary. Reasoning and other billable tokens may exceed the estimate.

On failure, report the reason and any prerequisite. The script rejects missing prices, unsupported options, mismatched teams and estimates over budget or above the available balance.

- `text_cost_unbounded` blocks execution even when the estimate fits the budget. A provider would need to enforce a verified spending cap for the request.
- `image_cost_unbounded` blocks images because the catalog lacks a per-image price for the selected model and size.
