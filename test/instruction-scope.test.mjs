import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"

const filename = "ItemsView.vue"
const source = readFileSync(new URL(`../app/components/everyplace/${filename}`, import.meta.url), "utf8")
const script = compileScript(parse(source, { filename }).descriptor, { id: filename })
const { code } = transformSync(`import { computed, ref, shallowRef, watch, useTemplateRef } from "vue";\n${script.content}`, { loader: "ts", format: "cjs" })
const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {} })

function mount(t) {
  const scope = vue.ref("laptop")
  const module = { exports: {} }
  const load = name => name === "vue" ? vue : {}
  new Function("require", "module", "useComputerScope", code)(load, module, () => scope)
  const item = { id: "instructions", kind: "instruction", name: "AGENTS.md", updatedAt: 0 }
  const workspace = { items: [item], machines: [{ id: "laptop" }, { id: "desktop" }] }
  const app = renderer.createApp({ ...module.exports.default, render: () => null }, { kind: "instruction", workspace })
  const instance = app.mount({}).$
  t.after(() => app.unmount())
  return { scope, item, instance, view: instance.setupState }
}

test("opening and creating workspace instructions preserve the shared computer scope", async t => {
  const { scope, item, view } = mount(t)
  assert.equal(view.machine.id, "laptop")
  await view.select(item.id)
  assert.equal(view.selected.id, item.id)
  assert.equal(view.machine, null)
  assert.equal(scope.value, "laptop")

  await view.selectMachine("desktop")
  await view.create()
  assert.equal(view.selected.id, "")
  assert.equal(view.machine, null)
  assert.equal(scope.value, "desktop")

  scope.value = "laptop"
  await vue.nextTick()
  assert.equal(view.machine.id, "laptop")
})

test("rejecting a computer switch restores the scope without retrying the editor", async t => {
  const { scope, item, instance, view } = mount(t)
  await view.select(item.id)
  let attempts = 0
  instance.refs.editor = { finishEditing: async () => ++attempts > 1 }

  scope.value = "desktop"
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(attempts, 1)
  assert.equal(scope.value, "laptop")
  assert.equal(view.selected.id, item.id)
})
