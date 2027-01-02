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
  return transformSync(`${prelude}${script.content}`, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } }).code
}

let motionLoads = 0
let shakeCalls = 0
const inlineEditMod = { exports: {} }
const inlineEditCode = compileSfc("../app/components/ui/InlineEdit.vue", "InlineEdit.vue")
new Function("require", "module", inlineEditCode)(
  name => {
    if (name === "vite-hub/ui/motion/core") {
      motionLoads++
      return { shake() { shakeCalls++ } }
    }
    return ({ vue, "vite-hub/ui/headless": { useInlineEdit } })[name]
  },
  inlineEditMod,
)
const InlineEdit = inlineEditMod.exports.default

const code = compileSfc(
  "../app/components/everyplace/ItemEditor.vue",
  "ItemEditor.vue",
  `import { ref, shallowRef, useTemplateRef, computed, watch, onMounted, onBeforeUnmount } from "vue";\n`,
)
const stub = { render: () => null }
let writeLoads = 0
let writeResolver = null
const modules = {
  vue,
  "@vueuse/core": { useEventListener() {}, useTimeAgo: () => vue.ref("") },
  "../ui/InlineEdit.vue": InlineEdit,
  "../../../shared/item-rules": itemRules,
  "../../../shared/skill-fields": skillFields,
  "../../utils/skill-import": {},
}
const load = name => {
  if (name === "../../../shared/skill-fields-write") {
    writeLoads++
    return writeResolver ? writeResolver() : skillFieldsWrite
  }
  return modules[name] ?? (name.endsWith(".vue") ? stub : undefined)
}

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

function mountEditor(t, { kind = "script", id = "", body = "", save = request => request } = {}) {
  const globals = { HTMLInputElement: Element, HTMLElement: Element, window: {}, requestAnimationFrame: () => 0 }
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true })
  }
  const requests = []
  const toasts = []
  const module = { exports: {} }
  const item = { id, name: kind === "skill" ? "old-skill" : "new-script.sh", kind, body, source: "", version: 1 }
  const workspace = { id: "workspace", items: [{ id: "other", kind, name: "taken.sh" }], machines: [] }
  const fetch = async (_url, { body }) => {
    requests.push(body)
    return save({ ...item, ...body, id: "saved", version: 2 })
  }
  new Function("require", "module", "useToast", "useRouter", "$fetch", code)(load, module, () => ({ add: toast => toasts.push(toast) }), () => ({ beforeEach: () => () => {} }), fetch)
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
  const textarea = {
    props: ["id", "modelValue", "disabled"],
    emits: ["update:modelValue", "focus"],
    render() {
      return vue.h("textarea", {
        id: this.id,
        value: this.modelValue,
        disabled: this.disabled,
        onUpdateModelValue: value => this.$emit("update:modelValue", value),
        onFocus: () => this.$emit("focus"),
      })
    },
  }
  const app = renderer.createApp(module.exports.default, { item, workspace })
  for (const component of ["UiIcon", "UiBadge", "UiModal"]) app.component(component, stub)
  app.component("UiTextarea", textarea)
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
  return { requests, toasts, field, type, find, finishEditing: instance.finishEditing, button: label => find(props => props.label === label) }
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

for (const kind of ["script", "instruction"]) test(`a new ${kind} whose name has a space says so instead of failing to publish`, async t => {
  const editor = mountEditor(t, { kind })
  await editor.type("polite emails")
  await editor.button("Publish").props.onClick()
  assert.deepEqual(editor.requests, [])
  assert.equal(editor.field().props["aria-invalid"], "true")

  await editor.type("polite-emails")
  await editor.button("Publish").props.onClick()
  assert.deepEqual(editor.requests.map(request => request.name), ["polite-emails"])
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

for (const [data, title, description] of [
  [{ message: "This profile already has a script named used.sh." }, "Couldn't publish", "This profile already has a script named used.sh."],
  [{ message: "Someone saved this item after you opened it.", data: { current: { version: 3 } } }, "Someone published a newer version", "Copy your edits before loading the new version."],
]) {
  test(`a publish refused with "${data.message}" says ${title}`, async t => {
    const editor = mountEditor(t, { save() { throw { statusCode: 409, data } } })
    await editor.type("used.sh")
    await editor.button("Publish").props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(editor.toasts.map(toast => [toast.title, toast.description]), [[title, description]])
  })
}

test("InlineEdit loads vite-hub/ui/motion/core only when commit fails validation", async t => {
  motionLoads = 0
  shakeCalls = 0
  const editor = mountEditor(t)
  assert.equal(motionLoads, 0, "mounting InlineEdit must not load motion/core")

  // Valid commit must not load motion/core.
  await editor.type("valid-script.sh")
  await editor.button("Publish").props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(motionLoads, 0, "valid commit must not load motion/core")
  assert.equal(shakeCalls, 0)

  // Duplicate name triggers validation failure -> lazy-loads motion/core and shakes.
  await editor.type("taken.sh")
  await editor.button("Publish").props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(motionLoads, 1, "invalid commit should dynamically load motion/core")
  assert.equal(shakeCalls, 1, "invalid commit should call shake(field)")
})

test("ItemEditor defers skill-fields-write until needed and writes frontmatter identically", async t => {
  writeLoads = 0
  writeResolver = null
  const body = "---\nname: old-skill\ndescription: Old description\n---\n\n# Body\n"
  const editor = mountEditor(t, { kind: "skill", id: "", body })
  assert.equal(writeLoads, 0, "mounting ItemEditor must not load skill-fields-write")

  const desc = () => editor.find(props => props.id === "desc-new")
  assert.equal(desc().props.value, "Old description")

  // Rapid description edits before the dynamic import resolves coalesce cleanly and publish the exact YAML frontmatter.
  desc().props.onUpdateModelValue("First draft")
  desc().props.onUpdateModelValue("Updated: # description\nLine two")
  await vue.nextTick()
  assert.equal(desc().props.value, "Updated: # description\nLine two")
  await editor.button("Publish").props.onClick()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(writeLoads, 1, "editing description and publishing loads skill-fields-write once")
  const expected = skillFieldsWrite.withField(
    skillFieldsWrite.withField(body, "description", "Updated: # description\nLine two"),
    "name",
    "old-skill",
  )
  assert.equal(editor.requests.length, 1)
  assert.equal(editor.requests[0].body, expected)
  assert.deepEqual(skillFields.skillFields(expected), skillFieldsWrite.editorFields(expected))
})

test("editing a script never loads skill-fields-write", async t => {
  writeLoads = 0
  const editor = mountEditor(t, { kind: "script", id: "" })
  await editor.type("deploy.sh")
  await editor.button("Publish").props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(writeLoads, 0, "script editing must never load skill-fields-write")
})

test("description autosave retries a failed writer import without another edit", async t => {
  const body = "---\nname: old-skill\ndescription: Old\n---\n\n# Body\n"
  const editor = mountEditor(t, { kind: "skill", id: "skill-id", body })
  editor.find(props => props["aria-pressed"] === false).props.onClick()
  await vue.nextTick()
  t.mock.timers.enable({ apis: ["setTimeout"] })
  writeResolver = () => { throw new Error("Chunk unavailable") }
  t.after(() => { writeResolver = null })
  editor.find(props => props.id === "desc-skill-id").props.onUpdateModelValue("Updated")
  await new Promise(resolve => setImmediate(resolve))
  writeResolver = null
  t.mock.timers.tick(500)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(editor.requests.map(request => request.body), [skillFieldsWrite.withField(body, "description", "Updated")])
})
