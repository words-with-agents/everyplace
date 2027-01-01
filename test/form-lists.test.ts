import assert from "node:assert/strict"
import { test } from "node:test"
import * as vue from "vue"
import type { CatalogApp } from "../app/utils/connection-catalog.ts"
import { SKILL_NAME } from "../shared/item-rules.ts"
import { load, mount } from "./vue-setup.ts"

interface Candidate { name: string; body: string; source: string; selected: boolean }
interface Form { way: string; candidates: Candidate[]; invalid: boolean; canSave: boolean; duplicate: (name: string) => boolean }

async function form(t: Parameters<typeof mount>[0], candidates: Candidate[]) {
  const { default: AddSkillForm } = await load<{ default: vue.ComponentOptions }>("components/everyplace/AddSkillForm.vue", { useToast: () => ({ add() {} }) }, false)
  const state = mount<Form>(t, AddSkillForm, { workspace: { id: "ws", items: [] } })
  state.way = "file"
  await vue.nextTick()
  state.candidates = candidates
  return state
}
const candidate = (name: string, selected = true, body = "Do it"): Candidate => ({ name, body, source: "", selected })

test("adding skills flags names that two selected files share, and follows renames and deselection", async (t) => {
  const state = await form(t, [candidate("notes"), candidate("notes"), candidate("plan"), candidate("plan", false)])
  const flagged = () => state.candidates.map(({ name }) => state.duplicate(name))
  assert.deepEqual(flagged(), [true, true, false, false])
  assert.equal(state.canSave, false)

  state.candidates[1]!.name = "plan"
  assert.deepEqual(flagged(), [false, true, true, true])
  state.candidates[2]!.selected = false
  assert.deepEqual(flagged(), [false, false, false, false])
  assert.equal(state.canSave, true)

  state.candidates[0]!.name = "Not valid"
  assert.equal(state.invalid, true)
  state.candidates[0]!.selected = false
  assert.equal(state.invalid, false, "a file that is not selected does not block the rest")
  state.candidates[1]!.body = " "
  assert.equal(state.invalid, true)
})

test("adding skills agrees with a pairwise comparison on any mix of files", async (t) => {
  const names = ["a", "b", "c", "constructor", "", "Not valid", "a-b"]
  const state = await form(t, [])
  for (let seed = 1; seed <= 200; seed++) {
    state.candidates = Array.from({ length: seed % 9 }, (_, i) => candidate(names[(seed * 31 + i * i * 7) % names.length]!, (seed + i) % 4 !== 0, (seed * i) % 11 === 10 ? "" : "Do it"))
    const chosen = state.candidates.filter(c => c.selected)
    const duplicate = (name: string) => chosen.filter(c => c.name === name).length > 1
    for (const name of names) assert.equal(state.duplicate(name), duplicate(name), `${seed} ${name}`)
    assert.equal(state.invalid, chosen.some(c => !SKILL_NAME.test(c.name) || duplicate(c.name) || !c.body.trim()), String(seed))
  }
})

test("checking 500 files reads each name a few times, not once per other file", async (t) => {
  let reads = 0
  const state = await form(t, Array.from({ length: 500 }, (_, i) => ({ ...candidate(""), get name() { reads++; return `skill-${i}` } })))
  assert.equal(state.invalid, false)
  for (const { name } of state.candidates) assert.equal(state.duplicate(name), false)
  assert.ok(reads <= 500 * 6, `${reads} reads`)
})

test("the app strip shows the selected apps, then the first five others in catalog order", async (t) => {
  const { default: AppChoices } = await load<{ default: vue.ComponentOptions }>("components/everyplace/AppChoices.vue", {}, false)
  let reads = 0
  const apps = Array.from({ length: 1851 }, (_, i) => ({ get id() { reads++; return `app-${i}` } })) as unknown as CatalogApp[]
  const custom = { id: "custom" } as CatalogApp
  const shown = (modelValue: CatalogApp[], catalog = apps) => {
    const { list } = mount<{ list: CatalogApp[] }>(t, AppChoices, { apps: catalog, modelValue, title: "Apps", loading: false, failed: false })
    return list
  }
  for (const selected of [[], [apps[0]!], [apps[3]!, apps[1]!], [custom], [apps[1850]!, custom, apps[2]!], [{ id: "app-0" } as CatalogApp, apps[1]!, apps[2]!, apps[3]!, apps[4]!, apps[5]!]]) {
    for (const catalog of [apps, apps.slice(0, 7), apps.slice(0, 3), []]) {
      const expected = [...selected, ...catalog.filter(app => !selected.some(a => a.id === app.id)).slice(0, 5)]
      const list = shown(selected, catalog)
      assert.equal(list.length, expected.length)
      list.forEach((app, i) => assert.equal(app, expected[i]))
    }
  }
  reads = 0
  assert.equal(shown([apps[0]!]).length, 6)
  assert.ok(reads < 20, `${reads} ids read from a catalog of 1,851`)
})

test("model versions are listed newest first, by number", async () => {
  const slugs = [...Array.from({ length: 64 }, (_, i) => `gpt-6.${(i * 19) % 64}-astra`), "gpt-6-astra", "gpt-10.1-astra", "gpt-6.03-astra"]
  const { useModelChoices } = await load<{ useModelChoices: (id: string, machines: () => unknown[]) => { groups: vue.Ref<{ models: { options: string[]; id: string }[] }[]> } }>("composables/useModelChoices.ts", {
    useEveryplaceSession: () => ({ data: vue.ref(null) }),
    useLazyFetch: () => ({ data: vue.ref({ models: ["claude-opus-4-1", "claude-opus-4-10", "claude-opus-4-6"] }) }),
  }, false)
  const groups = useModelChoices("ws", () => [{ modelReport: { models: slugs.map(slug => ({ slug })) } }]).groups.value
  const models = groups.flatMap(group => group.models)
  const astra = models.find(model => model.options.includes("gpt-6.0-astra"))!
  assert.equal(astra.options.length, slugs.length)
  assert.equal(astra.id, "gpt-10.1-astra")
  const opus = models.find(model => model.options.includes("claude-opus-4-10"))!.options.filter(id => /-4-(?:1|6|10)$/.test(id))
  assert.deepEqual(opus, ["claude-opus-4-10", "claude-opus-4-6", "claude-opus-4-1"])
  for (const { options } of models) assert.deepEqual(options, [...options].sort((a, b) => b.localeCompare(a, "en", { numeric: true })))
})
