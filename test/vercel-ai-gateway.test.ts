import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { classifyGatewayError, planGeneration, PROMPT_OVERHEAD_TOKENS } from "../plugins/everyplace/skills/vercel-ai-gateway/scripts/preflight.mjs"

const SCRIPT = "plugins/everyplace/skills/vercel-ai-gateway/scripts/preflight.mjs"

// Synthetic getAvailableModels() result in the shape @ai-sdk/gateway 4.0.167 returns. Prices are made up.
const catalog = {
  models: [
    { id: "acme/text-small", name: "Text Small", pricing: { input: "0.000001", output: "0.000004" }, specification: { specificationVersion: "v4", provider: "acme", modelId: "text-small" }, modelType: "language" },
    { id: "acme/text-unpriced", name: "Text Unpriced", pricing: null, specification: { specificationVersion: "v4", provider: "acme", modelId: "text-unpriced" }, modelType: "language" },
    { id: "acme/image-one", name: "Image One", pricing: null, specification: { specificationVersion: "v4", provider: "acme", modelId: "image-one" }, modelType: "image" },
  ],
}

const text = {
  team: "team_selected",
  credential: { kind: "api-key", team: "team_selected" },
  modality: "text",
  model: "acme/text-small",
  prompt: "Say hi.",
  maxOutputTokens: 100,
  budgetUsd: "0.01",
  catalog,
  credits: { balance: "5.00", totalUsed: "1.25" },
}

test("text returns only a local estimate without the prompt or a runnable request", () => {
  const result = planGeneration(text)
  assert.deepEqual(result, {
    ok: true,
    dryRun: true,
    team: text.team,
    creditsChecked: true,
    estimate: { inputTokens: 263, maxOutputTokens: 100, estimatedCostUsd: "0.000663", budgetUsd: "0.01" },
  })
})

test("neither confirming the estimate nor reusing it for an equal-length prompt permits spending", () => {
  const amount = planGeneration(text).estimate.estimatedCostUsd
  for (const prompt of [text.prompt, "Say no."]) {
    for (const confirmedMaxCostUsd of [undefined, amount]) {
      const result = planGeneration({ ...text, prompt, execute: true, confirmedMaxCostUsd })
      assert.equal(result.ok, false)
      assert.equal(result.reason, "text_cost_unbounded")
      assert.equal(result.estimate.estimatedCostUsd, amount)
      assert.equal("request" in result, false)
      assert.equal(JSON.stringify(result).includes(prompt), false)
    }
  }
})

test("a credential from another team is refused", () => {
  assert.equal(planGeneration({ ...text, credential: { kind: "api-key", team: "team_other" } }).reason, "wrong_team")
  assert.equal(planGeneration({ ...text, credential: { kind: "access-token" } }).reason, "team_unverified")
  assert.equal(planGeneration({ ...text, team: "team_Selected" }).reason, "wrong_team")
  assert.equal(planGeneration({ ...text, team: "" }).reason, "team_missing")
  assert.equal(planGeneration({ ...text, credential: { kind: "password", team: "team_selected" } }).reason, "credential_unknown")
})

test("the estimate distinguishes a missing balance from a checked balance", () => {
  const result = planGeneration({ ...text, credential: { kind: "access-token", team: "team_selected" }, credits: undefined })
  assert.equal(result.ok, true)
  assert.equal(result.team, text.team)
  assert.equal(result.creditsChecked, false)
})

test("a request above the budget or the balance is refused", () => {
  const over = planGeneration({ ...text, budgetUsd: "0.0001" })
  assert.equal(over.reason, "over_budget")
  assert.equal(over.estimate.estimatedCostUsd, "0.000663")
  assert.equal(planGeneration({ ...text, maxOutputTokens: 10_000_000 }).reason, "over_budget")
  assert.equal(planGeneration({ ...text, credits: { balance: "0.0001", totalUsed: "9" } }).reason, "insufficient_credits")
  assert.equal(planGeneration({ ...text, credits: { balance: "lots" } }).reason, "credits_unreadable")
})

test("anything that leaves the cost open fails closed", () => {
  for (const input of [["0.01"], "0.0000000000000000001"]) {
    const models = [{ ...catalog.models[0], pricing: { input, output: "0.01" } }]
    assert.equal(planGeneration({ ...text, catalog: { models } }).reason, "pricing_unknown")
  }
  assert.equal(planGeneration({ ...text, budgetUsd: undefined }).reason, "budget_missing")
  assert.equal(planGeneration({ ...text, budgetUsd: 0 }).reason, "budget_missing")
  assert.equal(planGeneration({ ...text, budgetUsd: "1e-3" }).reason, "budget_missing")
  assert.equal(planGeneration({ ...text, maxOutputTokens: undefined }).reason, "cost_unbounded")
  assert.equal(planGeneration({ ...text, maxOutputTokens: 1.5 }).reason, "cost_unbounded")
  assert.equal(planGeneration({ ...text, model: "acme/text-unpriced" }).reason, "pricing_unknown")
  assert.equal(planGeneration({ ...text, catalog: { models: [{ ...catalog.models[0], pricing: { input: "-1", output: "0.1" } }] } }).reason, "pricing_unknown")
  for (const gateway of [{ models: ["acme/text-big"] }, { byok: {} }, { caching: "auto" }, { serviceTier: "priority" }, { somethingNew: true }]) {
    assert.equal(planGeneration({ ...text, gateway }).reason, "cost_unbounded", JSON.stringify(gateway))
  }
  const routed = planGeneration({ ...text, gateway: { only: ["acme"], tags: ["verify"] } })
  assert.equal(routed.dryRun, true)
})

test("image generation fails closed and names the prerequisite", () => {
  const result = planGeneration({ ...text, modality: "image", model: "acme/image-one" })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "image_cost_unbounded")
  assert.match(result.prerequisite, /per-image price|hard spend cap/)
  assert.equal(planGeneration({ ...text, modality: "image" }).reason, "wrong_modality")
  assert.equal(planGeneration({ ...text, model: "acme/image-one" }).reason, "wrong_modality")
  assert.equal(planGeneration({ ...text, model: "acme/missing" }).reason, "model_unavailable")
  assert.equal(planGeneration({ ...text, modality: "image", credential: { kind: "oidc", team: "team_other" } }).reason, "wrong_team")
})

test("gateway errors are final and never retried", () => {
  const cases = [
    [403, { error: { type: "access_policy_denied", message: "Blocked by policy" } }, "denied"],
    [401, { error: { type: "authentication_error", message: "Invalid key" } }, "denied"],
    [403, { error: { type: "forbidden", message: "Token Pass only" } }, "denied"],
    [403, undefined, "denied"],
    [429, { error: { type: "rate_limit_exceeded", message: "Slow down" } }, "rate_limited"],
    [404, { error: { type: "model_not_found", message: "No such model" } }, "model_unavailable"],
    [500, { error: { type: "internal_server_error", message: "Boom" }, generationId: "gen_1" }, "failed"],
  ] as const
  for (const [status, body, outcome] of cases) {
    const result = classifyGatewayError(status, body)
    assert.equal(result.outcome, outcome, `${status} ${body?.error.type}`)
    assert.equal(result.retry, false)
    assert.match(result.next, /Do not send the request again/)
  }
  const unknown = classifyGatewayError(500, { error: { type: "constructor", message: "private details" } })
  assert.equal(unknown.outcome, "failed")
  assert.doesNotMatch(JSON.stringify(unknown), /private details/)
})

test("the command line exits non-zero when the plan fails closed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aigw-plan-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = (plan: object) => {
    const file = join(dir, "plan.json")
    writeFileSync(file, JSON.stringify(plan))
    try {
      return { code: 0, out: JSON.parse(execFileSync(process.execPath, [SCRIPT, file], { encoding: "utf8" })) }
    } catch (error) {
      const failed = error as { status: number, stdout: string }
      return { code: failed.status, out: JSON.parse(failed.stdout) }
    }
  }
  const stdin = execFileSync(process.execPath, [SCRIPT, "-"], { input: JSON.stringify(text), encoding: "utf8" })
  assert.deepEqual(JSON.parse(stdin), planGeneration(text))
  assert.equal(run({ ...text, execute: true, confirmedMaxCostUsd: "0.000663" }).code, 1)
  assert.deepEqual([run({ ...text, budgetUsd: "0.0001" }).code, run({ ...text, budgetUsd: "0.0001" }).out.reason], [1, "over_budget"])
})

test("the command line does not echo prompts from malformed JSON", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aigw-plan-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "plan.json")
  const malformed = '{"prompt":"synthetic private prompt","budgetUsd":}'
  writeFileSync(file, malformed)

  for (const source of ["-", file]) {
    const result = spawnSync(process.execPath, [SCRIPT, source], {
      input: source === "-" ? malformed : undefined,
      encoding: "utf8",
    })
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic private prompt/)
    assert.equal(result.stdout, "")
    assert.equal(result.stderr, "Plan must be valid JSON.\n")
    assert.equal(result.status, 2)
  }
})

test("the skill stops after the estimate", () => {
  const skill = readFileSync("plugins/everyplace/skills/vercel-ai-gateway/SKILL.md", "utf8")
  assert.match(skill, /^name: vercel-ai-gateway$/m)
  assert.match(skill, /Never send a generation/)
  assert.match(skill, /dryRun: true/)
  assert.doesNotMatch(skill, /generateText|dryRun: false/)
  assert.match(skill, /Do not call `getSpendReport\(\)`/)
  assert.match(skill, new RegExp(`plus ${PROMPT_OVERHEAD_TOKENS} tokens`))
  const script = readFileSync(SCRIPT, "utf8")
  for (const [, reason] of skill.matchAll(/`([a-z]+_[a-z_]+)`/g)) assert.match(script, new RegExp(`"${reason}"`), reason)
})
