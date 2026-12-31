import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { refDebounced } from "@vueuse/core"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as serverRenderer from "vue/server-renderer"
import { skillSlug } from "../shared/skill-import.ts"
import { availableConnectionApps } from "../app/utils/connection-migration.ts"
import { groupApps } from "../app/utils/app-groups.ts"
import { examples, instructions, newDraft } from "../app/utils/guided-skill.ts"
import { connectionCatalog, searchCatalog, type CatalogApp } from "../app/utils/connection-catalog.ts"
import catalog from "../public/executor-catalog.json" with { type: "json" }

test("all apps appear once outside All, including uncategorized apps", () => {
  const apps = connectionCatalog(catalog)
  const groups = groupApps(apps)
  assert.equal(groups.get("All"), apps)
  assert.ok(groups.get("Meetings")?.some(app => app.id === "granola"))
  groups.delete("All")
  assert.equal([...groups.values()].flat().length, apps.length)
  assert.deepEqual(new Set([...groups.values()].flat()), new Set(apps))
})

test("examples only suggest instructions, and custom starts blank", () => {
  for (const example of examples) {
    const draft = newDraft(example)
    assert.deepEqual(draft.inputs, [])
    assert.deepEqual(draft.outputs, [])
    assert.equal(draft.check, "")
    assert.match(instructions(draft), /Return the result in chat/)
  }
  assert.equal(newDraft(examples.at(-1)!).text, "")
})

test("preview includes the check and requested destinations but no connection addresses", () => {
  const draft = newDraft(examples[0]!)
  draft.inputs.push({ id: ":file", name: "File", category: "Documents" })
  draft.outputs.push(...connectionCatalog(catalog).filter(a => ["notion", "linear"].includes(a.id)))
  draft.check = "Verify dates"
  const text = instructions(draft)
  for (const part of ["File", "Verify dates", "Notion", "Linear", "ask for approval"]) assert.ok(text.includes(part))
  assert.doesNotMatch(text, /https:|in chat/)
})

test("a task name truncated at a word boundary ends with a letter", () => {
  const word = "a".repeat(63)
  assert.equal(skillSlug(word + " task"), word)
  assert.equal(skillSlug(word + "b task"), word + "b")
})

test("a renamed direct connection needs no second setup", () => {
  const apps = connectionCatalog(catalog).filter(a => a.id === "linear")
  assert.equal(apps.length, 1)
  const saved = [{ name: "Team issues", body: "https://mcp.linear.app/mcp" }]
  assert.deepEqual(availableConnectionApps(apps, saved, []), [])
})

test("closed AppPicker does zero grouping/search/pill work and computes cleanly when opened", async t => {
  let groupCalls = 0
  let searchCalls = 0
  let pillRenders = 0
  const source = readFileSync(new URL("../app/components/everyplace/AppPicker.vue", import.meta.url), "utf8")
  const { descriptor } = parse(source, { filename: "AppPicker.vue" })
  const { content } = compileScript(descriptor, { id: "AppPicker.vue", inlineTemplate: true, templateOptions: { ssr: true } })
  const { code } = transformSync(
    `import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue";\n${content}`,
    { loader: "ts", format: "cjs" },
  )
  const AppPill = vue.defineComponent({
    props: { app: { type: Object, required: true }, selected: Boolean, remove: Boolean },
    setup(props) {
      return () => {
        pillRenders++
        return vue.h("button", { "data-pill": String(props.app.id) })
      }
    },
  })
  const mod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
  const modules: Record<string, unknown> = {
    vue,
    "vue/server-renderer": serverRenderer,
    "~/utils/app-groups": {
      groupApps(list: CatalogApp[]) {
        groupCalls++
        return groupApps(list)
      },
    },
    "~/utils/connection-catalog": {
      searchCatalog(list: CatalogApp[], query: string, cat: string) {
        searchCalls++
        return searchCatalog(list, query, cat)
      },
    },
    "@vueuse/core": { refDebounced },
    "./AppPill.vue": AppPill,
  }
  new Function("require", "module", code)((name: string) => modules[name] ?? {}, mod)

  const apps = connectionCatalog(catalog).slice(0, 150)

  // 1. SSR render while closed must skip groupApps, searchCatalog, and rendering any AppPill.
  const ssrApp = vue.createSSRApp(mod.exports.default!, { apps, title: "Add connections", selected: [] })
  ssrApp.component("UiButton", { render: () => vue.h("button") })
  ssrApp.component("UiInput", { render: () => vue.h("input") })
  const closedHtml = await serverRenderer.renderToString(ssrApp)
  assert.equal(groupCalls, 0)
  assert.equal(searchCalls, 0)
  assert.equal(pillRenders, 0)
  assert.doesNotMatch(closedHtml, /data-pill=/)

  // 2. Mount interactively, update props.apps while closed, then open and close.
  const { content: clientContent } = compileScript(descriptor, { id: "AppPicker.vue" })
  const { code: clientCode } = transformSync(
    `import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue";\n${clientContent}`,
    { loader: "ts", format: "cjs" },
  )
  const clientMod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
  new Function("require", "module", clientCode)((name: string) => modules[name] ?? {}, clientMod)

  const appsRef = vue.shallowRef(apps)
  let showModalCalls = 0
  let closeCalls = 0
  type PickerState = {
    matches: CatalogApp[]
    categories: string[]
    dialog?: { open: boolean; showModal: () => void; close: () => void }
    close: () => void
  }
  let setupState: PickerState | undefined
  let refsObj: Record<string, unknown> | undefined
  let exposed: { open?: (initial?: CatalogApp[]) => void } | undefined
  const renderer = vue.createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
    createElement: () => ({}),
    createText: () => ({}),
    setElementText() {},
    setText() {},
    patchProp() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  const pickerComp: vue.ComponentOptions = { ...clientMod.exports.default, render: () => null }
  const Host = vue.defineComponent({
    setup() {
      return () => vue.h(pickerComp, {
        apps: appsRef.value,
        title: "Add connections",
        selected: [],
        ref: (inst: ({ open?: (initial?: CatalogApp[]) => void; $?: { setupState?: PickerState; refs?: Record<string, unknown> } }) | null) => {
          exposed = inst ?? undefined
          setupState = inst?.$?.setupState
          refsObj = inst?.$?.refs
        },
      })
    },
  })
  const app = renderer.createApp(Host)
  app.mount({})
  t.after(() => app.unmount())

  assert.deepEqual(setupState!.matches, [])
  assert.deepEqual(setupState!.categories, [])
  assert.equal(groupCalls, 0)
  assert.equal(searchCalls, 0)

  // Updating props.apps while closed still does zero work.
  appsRef.value = apps.slice(0, 120)
  await vue.nextTick()
  assert.deepEqual(setupState!.matches, [])
  assert.equal(groupCalls, 0)
  assert.equal(searchCalls, 0)

  // Attach mock dialog and open the picker.
  let dialogOpen = false
  refsObj!.dialog = {
    get open() { return dialogOpen },
    showModal() { dialogOpen = true; showModalCalls++ },
    close() { dialogOpen = false; closeCalls++ },
  }
  exposed!.open!()
  await vue.nextTick()
  assert.equal(showModalCalls, 1)
  assert.equal(groupCalls, 1)
  assert.equal(searchCalls, 1)
  assert.equal(setupState!.matches.length, 120)
  assert.ok(setupState!.categories.includes("All"))
  assert.ok(setupState!.categories.includes("Custom"))

  // Closing stops further work on future props.apps updates.
  setupState!.close()
  await vue.nextTick()
  assert.equal(closeCalls, 1)
  assert.deepEqual(setupState!.matches, [])
  appsRef.value = apps.slice(0, 90)
  await vue.nextTick()
  assert.equal(groupCalls, 1)
  assert.equal(searchCalls, 1)
})
