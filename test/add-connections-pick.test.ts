import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as migration from "../app/utils/connection-migration.ts"
import { connectionCatalog, type CatalogApp } from "../app/utils/connection-catalog.ts"
import catalog from "../public/executor-catalog.json" with { type: "json" }

// Mounts AddConnections with the picker and the editor replaced by recorders.
async function mountAddConnections() {
  const source = readFileSync(new URL("../app/components/everyplace/AddConnections.vue", import.meta.url), "utf8")
  const { descriptor } = parse(source, { filename: "AddConnections.vue" })
  const { content } = compileScript(descriptor, { id: "AddConnections.vue", inlineTemplate: true })
  const { code } = transformSync(`import { computed, ref, shallowRef, useTemplateRef } from "vue";\n${content}`, { loader: "ts", format: "cjs" })
  const seen: { picker?: Record<string, unknown>; editorRequest?: () => unknown; emitPicker?: (event: string, ...args: unknown[]) => void; opened: number } = { opened: 0 }
  const Picker = vue.defineComponent({
    props: ["apps", "title", "selected", "loading", "failed"],
    emits: ["choose", "custom", "retry"],
    setup(props, { emit, expose }) {
      seen.picker = props
      seen.emitPicker = (event, ...args) => (emit as (event: string, ...args: unknown[]) => void)(event, ...args)
      expose({ open: () => { seen.opened++ } })
      return () => null
    },
  })
  const Editor = vue.defineComponent({
    props: ["request", "term", "workspace", "inventory"],
    emits: ["refresh", "saved"],
    setup(props) {
      seen.editorRequest = () => props.request
      return () => null
    },
  })
  const mod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
  const modules: Record<string, unknown> = {
    vue,
    "~/utils/connection-migration": migration,
    "./AppPicker.vue": Picker,
    "./ConnectionEditor.vue": Editor,
  }
  new Function("require", "module", code)((name: string) => modules[name] ?? {}, mod)
  const renderer = vue.createRenderer({
    createComment: () => ({}), insert() {}, remove() {}, createElement: () => ({}), createText: () => ({}),
    setElementText() {}, setText() {}, patchProp() {}, parentNode: () => null, nextSibling: () => null,
  })
  let exposed: { open: (id?: string) => void } | undefined
  const apps: CatalogApp[] = connectionCatalog(catalog)
  const host = vue.defineComponent({
    setup: () => () => vue.h(mod.exports.default!, {
      workspace: {}, inventory: [], rows: [], catalog: apps, catalogStatus: "success",
      ref: (instance: { open: (id?: string) => void } | null) => { exposed = instance ?? undefined },
    }),
  })
  const app = renderer.createApp(host)
  app.config.warnHandler = () => {}
  app.mount({})
  await vue.nextTick()
  return { seen, open: (id?: string) => exposed!.open(id), apps }
}

test("picking one app in the connection picker goes straight to its setup, with no tick-then-Done step", async () => {
  const { seen, apps } = await mountAddConnections()
  assert.equal(seen.picker!.selected, undefined)
  const linear = apps.find(app => app.id === "linear")!
  seen.emitPicker!("choose", [linear])
  await vue.nextTick()
  assert.equal((seen.editorRequest!() as { app?: CatalogApp }).app?.id, "linear")
})

test("an Add card for a known app opens its setup without opening the picker", async () => {
  const { seen, open } = await mountAddConnections()
  open("linear")
  await vue.nextTick()
  assert.equal(seen.opened, 0)
  assert.equal((seen.editorRequest!() as { app?: CatalogApp }).app?.id, "linear")
})

test("the app picker puts Done right after the search box, before hundreds of apps in tab order", () => {
  const source = readFileSync(new URL("../app/components/everyplace/AppPicker.vue", import.meta.url), "utf8")
  assert.match(source, /<UiInput v-model="search"[\s\S]*?label="Done"[\s\S]*?<AppPill v-for="app in matches/)
})
