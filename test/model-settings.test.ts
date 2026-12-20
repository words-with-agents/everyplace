import assert from "node:assert/strict"
import { test } from "node:test"
import { parse, safeParse } from "valibot"
import { deviceSync, getWorkspace, machineFromToken, saveModelRule } from "../server/utils/everyplace.ts"
import { ModelEdit, SyncBody } from "../server/utils/everyplace-schemas.ts"
import { codexPickerFamily, ModelId, modelRuleFor } from "../shared/model-settings.ts"
import { privateWorkspaces, testDb, testKeys, pairComputer } from "./helpers.ts"

const defaults = { contextWindow: 271000, autoCompact: 230000, reasoning: "high", verbosity: "low", toolOutput: 10000 } as const
const edit = { target: "astra", machineId: null, defaults, remove: false, revision: 0 }

test("only paired computers in the workspace receive defaults and their own overrides", async () => {
  const db = testDb()
  const [ws, outside] = await privateWorkspaces(db, "owner")
  const pair = async (id: string) => {
    const { token } = await pairComputer(db, "owner", id, "Laptop")
    return machineFromToken(db, testKeys(db), "Bearer " + token)
  }
  const first = await pair(ws!.id)
  const second = await pair(ws!.id)
  const other = await pair(outside!.id)
  const poll = { since: 0, applied: 0, modelSettings: true }
  await assert.rejects(saveModelRule(db, "other", ws!.id, edit), { status: 404 })
  await assert.rejects(saveModelRule(db, "owner", ws!.id, { ...edit, machineId: other.id }), { status: 404 })
  assert.deepEqual(await saveModelRule(db, "owner", ws!.id, edit), { revision: 1 })
  await assert.rejects(saveModelRule(db, "owner", ws!.id, edit), { status: 409 })
  const override = { ...edit, machineId: first.id, defaults: { contextWindow: 200000 }, revision: 1 }
  await saveModelRule(db, "owner", ws!.id, override)
  assert.deepEqual((await deviceSync(db, first, poll)).modelRules, { astra: override.defaults })
  assert.deepEqual((await deviceSync(db, second, poll)).modelRules, { astra: defaults })
  assert.deepEqual((await deviceSync(db, other, poll)).modelRules, {})
  assert.equal((await deviceSync(db, first, { ...poll, modelSettings: false })).modelRules, undefined)
  await saveModelRule(db, "owner", ws!.id, { ...override, revision: 2, remove: true })
  const modelReport = { status: "applied", models: [{ slug: "gpt-6.3-astra", ...defaults }] }
  assert.deepEqual((await deviceSync(db, first, parse(SyncBody, { ...poll, modelReport }))).modelRules, { astra: defaults })
  const current = await getWorkspace(db, "owner", ws!.id, "3")
  assert.deepEqual(current.machines.find(m => m.id === first.id)?.modelReport, modelReport)
})

test("model settings and reports reject arbitrary keys and invalid budgets", () => {
  assert.deepEqual(parse(ModelEdit, edit), edit)
  for (const bad of [{ contextWindow: 0 }, { toolOutput: 1.5 }, { autoCompact: 244000 }, { model_catalog_json: "file" }, { reasoning: "unknown" }])
    assert.equal(safeParse(ModelEdit, { ...edit, defaults: { ...defaults, ...bad } }).success, false)
  assert.equal(safeParse(SyncBody, { applied: 1, since: 1, modelReport: { status: "applied", models: [{ slug: "gpt-6-astra", instructions: "private" }] } }).success, false)
})

test("an exact model selection cannot edit a family and reports use the same priority as sync", () => {
  assert.equal(safeParse(ModelId, "astra").success, false)
  const id = parse(ModelId, "gpt-6.3-astra")
  assert.equal(modelRuleFor({ astra: defaults }, id), defaults)
  assert.equal(modelRuleFor({ astra: defaults, [id]: null }, id), null)
  assert.deepEqual(modelRuleFor({ astra: defaults, [id]: { contextWindow: 180000 } }, id), { contextWindow: 180000 })
})

test("Codex picker groups versions but preserves the entire variant", () => {
  assert.equal(codexPickerFamily("gpt-5.5"), "GPT")
  assert.equal(codexPickerFamily("gpt-6.3"), "GPT")
  assert.equal(codexPickerFamily("gpt-5.1-codex-mini"), "codex-mini")
  assert.equal(codexPickerFamily("gpt-5.5-mini"), "mini")
  assert.equal(codexPickerFamily("gpt-4o-mini"), "4o-mini")
})
