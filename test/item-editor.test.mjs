import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import { useInlineEdit } from "vite-hub/ui/headless"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as itemRules from "../shared/item-rules.ts"
import * as skillFields from "../shared/skill-fields.ts"
import * as skillFieldsWrite from "../shared/skill-fields-write.ts"

function compileSfc(path, filename, prelude = "") {
  const source = readFileSync(new URL(path, import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename }).descriptor, { id: filename, inlineTemplate: true })
  return transformSync(`${prelude}${script.content}`, { loader: "ts", format: "cjs" }).code
}

const inlineEditMod = { exports: {} }
const inlineEditCode = compileSfc("../app/components/ui/InlineEdit.vue", "InlineEdit.vue")
new Function("require", "module", inlineEditCode)(
  name => ({ vue, "vite-hub/ui/headless": { useInlineEdit }, "vite-hub/ui/motion/core": { shake() {} } })[name],
  inlineEditMod,
)
const InlineEdit = inlineEditMod.exports.default

function compile(filename) {
  return compileSfc(
    `../app/components/everyplace/${filename}`,
    filename,
    `import { ref, shallowRef, useTemplateRef, computed, watch, onMounted, onBeforeUnmount } from "vue";\n`,
  )
}
const itemCode = compile("ItemEditor.vue")
const stub = { render: () => null }
// The fake renderer has no document for the mode switch, so the layout only renders its slots.
const layout = { inheritAttrs: false, render() { return Object.values(this.$slots).map(slot => slot({})) } }
const modules = {
  vue,
  "@comark/vue": { Markdown: stub },
  "./BlockEditor.vue": { render: () => vue.h("textarea") },
  "@vueuse/core": { useEventListener() {}, useTimeAgo: () => vue.ref("") },
  "vite-hub/ui": { DocumentEditor: layout, DocumentHeaderRow: layout },
  "../ui/InlineEdit.vue": InlineEdit,
  "../../../shared/item-rules": itemRules,
  "../../../shared/skill-fields": skillFields,
  "../../../shared/skill-fields-write": skillFieldsWrite,
  "../../utils/skill-import": {},
}
const load = name => modules[name] ?? (name.endsWith(".vue") ? stub : undefined)

class Element {
  constructor() { vue.markRaw(this) }
  props = {}
  children = []
  dataset = {}
  style = {}
  closest = () => null
  ownerDocument = { body: this, createElement: () => new Element() }
  append = child => this.children.push(child)
  setAttribute = (name, value) => { this.props[name] = value }
  addEventListener() {}
  removeEventListener() {}
}

function mountEditor(t, { path, kind = "script", id = "", save = request => request } = {}) {
  const globals = { HTMLInputElement: Element, HTMLElement: Element, window: {}, requestAnimationFrame: () => 0 }
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true })
  }
  const requests = []
  const module = { exports: {} }
  const item = { id, name: kind === "skill" ? "old-skill" : "new-script.sh", kind, body: "", source: "", version: 1 }
  const workspace = { id: "workspace", items: [{ id: "other", kind, name: "taken.sh" }], machines: [] }
  const fetch = async (_url, { body }) => {
    requests.push(body)
    return save({ ...item, ...body, id: "saved", version: 2 })
  }
  let guard
  const code = path ? compile("SkillFile.vue") : itemCode
  const router = {
    beforeEach(callback) {
      guard = callback
      return () => {}
    },
  }
  new Function("require", "module", "useToast", "useRouter", "$fetch", code)(load, module, () => ({ add() {} }), () => router, fetch)
  const renderer = vue.createRenderer({
    createElement: () => new Element(), createText: () => new Element(), createComment: () => new Element(),
    setText() {}, setElementText() {},
    patchProp: (element, prop, _previous, next) => element.setAttribute(prop, next),
    insert(child, parent, anchor) {
      if (child.parent) child.parent.children = child.parent.children.filter(node => node !== child)
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, child)
      child.parent = parent
    },
    remove(child) { if (child.parent) child.parent.children = child.parent.children.filter(node => node !== child) },
    parentNode: node => node?.parent,
    nextSibling: node => node?.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  })
  const button = { props: ["label", "disabled"], render() { return vue.h("button", { label: this.label, disabled: this.disabled }) } }
  const skill = { ...item, managed: true, files: { [path]: "original" } }
  const app = renderer.createApp(module.exports.default, path ? { skill, path, workspace } : { item, workspace })
  for (const component of ["UiIcon", "UiBadge", "UiModal", "UiTextarea"]) app.component(component, stub)
  app.component("UiButton", button)
  const root = new Element()
  const instance = app.mount(root)
  t.after(() => {
    app.unmount()
    for (const key of Object.keys(globals)) delete globalThis[key]
  })
  function find(predicate, node = root) {
    if (predicate(node.props)) return node
    for (const child of node.children) {
      const match = find(predicate, child)
      if (match) return match
    }
  }
  const field = () => find(props => props["data-slot"] === "inline-edit-field")
  async function type(value) {
    const input = field()
    input.value = value
    const event = { target: input }
    input.props.onInput(event)
    input.parent.parent.props.onInput?.(event)
    await vue.nextTick()
  }
  return { guard, requests, field, type, find, finishEditing: instance.finishEditing, button: label => find(props => props.label === label) }
}

test("clicking Publish directly rejects a duplicate draft and saves a corrected name", async t => {
  const editor = mountEditor(t)
  await editor.type("taken.sh")
  editor.field().props.onBlur()
  await editor.button("Publish").props.onClick()
  assert.deepEqual(editor.requests, [])
  assert.equal(editor.field().props["aria-invalid"], "true")

  await editor.type("renamed.sh")
  await editor.button("Publish").props.onClick()
  assert.deepEqual(editor.requests.map(request => request.name), ["renamed.sh"])
})

test("a name-only edit enables Publish changes before the field blurs", async t => {
  const editor = mountEditor(t, { id: "script-id" })
  assert.equal(editor.button("Publish changes").props.disabled, true)
  await editor.type("renamed.sh")
  const button = editor.button("Publish changes")
  assert.equal(button.props.disabled, false)
  editor.field().props.onBlur()
  await button.props.onClick()
  assert.deepEqual(editor.requests.map(request => request.name), ["renamed.sh"])
})

test("inline Retry resubmits a failed automatic rename", async t => {
  let attempts = 0
  const editor = mountEditor(t, {
    kind: "skill",
    id: "skill-id",
    save(request) {
      if (++attempts === 1) throw { statusCode: 503 }
      return request
    },
  })
  await editor.type("renamed-skill")
  editor.field().props.onBlur()
  await new Promise(resolve => setImmediate(resolve))
  const retry = editor.find(props => props["data-slot"] === "inline-edit-retry")
  assert.ok(retry)
  await retry.props.onClick()
  assert.deepEqual(editor.requests.map(request => request.name), ["renamed-skill", "renamed-skill"])
})

for (const outcome of ["saved", "failed", "newer draft"]) {
  test(`navigation during a blur-triggered rename: ${outcome}`, async t => {
    const response = Promise.withResolvers()
    const editor = mountEditor(t, {
      kind: "skill",
      id: "skill-id",
      async save(request) {
        await response.promise
        return request
      },
    })
    await editor.type("renamed-skill")
    editor.field().props.onBlur()
    const navigation = editor.finishEditing()
    if (outcome === "newer draft") await editor.type("newer-name")
    if (outcome === "failed") response.reject({ statusCode: 409 })
    else response.resolve()

    assert.equal(await navigation, outcome === "saved")
    assert.deepEqual(editor.requests.map(request => request.name), ["renamed-skill"])
  })
}

test("an unpublished skill file blocks navigation until discard or publish", async t => {
  const path = "references/example.md"
  const editor = mountEditor(t, { kind: "skill", id: "skill", path })
  for (const action of ["Discard", "Publish changes"]) {
    editor.find(props => props["onUpdate:modelValue"]).props["onUpdate:modelValue"]("edited")
    await vue.nextTick()
    assert.equal(editor.finishEditing(), false)
    assert.equal(editor.guard(), false)
    await editor.button(action).props.onClick()
    assert.equal(editor.finishEditing(), true)
    assert.equal(editor.guard(), true)
  }
  assert.equal(editor.requests.length, 1)
  assert.equal(editor.requests[0].files[path], "edited")
})
