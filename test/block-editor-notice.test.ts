import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"

interface Element { tag: string; text: string; props: Record<string, unknown>; children: Element[]; parent: Element | null }
const element = (tag: string, text = ""): Element => vue.markRaw({ tag, text, props: {}, children: [], parent: null })
function detach(node: Element) {
  node.parent?.children.splice(node.parent.children.indexOf(node), 1)
  node.parent = null
}
const renderer = vue.createRenderer<Element, Element>({
  createElement: tag => element(tag), createText: text => element("#text", text), createComment: () => element("#comment"),
  setText(node, text) { node.text = text }, setElementText(node, text) { node.text = text },
  patchProp(node, key, _, next) { node.props[key] = next },
  insert(node, parent, anchor) {
    detach(node)
    node.parent = parent
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node)
  },
  remove: detach,
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
})
const classes = (node?: Element) => String(node?.props.class ?? "").split(" ")
const inside = (node: Element): Element[] => node.children.flatMap(child => [child, ...inside(child)])

test("the visual editor points to Markdown while it is locked, and says nothing while it can save", async (t) => {
  const source = readFileSync(new URL("../app/components/everyplace/BlockEditor.vue", import.meta.url), "utf8")
  const { descriptor } = parse(source, { filename: "BlockEditor.vue" })
  const { content } = compileScript(descriptor, { id: "BlockEditor", inlineTemplate: true })
  const { code } = transformSync(content, { loader: "ts", format: "cjs" })
  // The library puts its state on its own element, as ProseMirror does: text that it cannot save turns `contenteditable` off.
  const ready = vue.ref(false)
  const MarkdownEditor = vue.defineComponent({
    props: ["modelValue"],
    setup: (props, { slots }) => () => ready.value
      ? vue.h("div", [vue.h("div", { class: "tiptap ProseMirror", contenteditable: String(!/^\[.+\]: /m.test(props.modelValue)) }), slots.default?.({})])
      : null,
  })
  const module = { exports: {} as { default?: vue.Component } }
  new Function("require", "module", "defineAsyncComponent", code)((name: string) => name === "vue" ? vue : {}, module, () => MarkdownEditor)
  const text = vue.ref("See [the docs][docs].\n\n[docs]: https://example.org")
  const root = element("root")
  const app = renderer.createApp({ render: () => vue.h(module.exports.default!, { modelValue: text.value }) })
  app.component("ClientOnly", vue.defineComponent({ setup: (_, { slots }) => () => slots.default?.() }))
  app.mount(root)
  t.after(() => app.unmount())

  // The style shows the note: `.note:has(+ .editor .surface[contenteditable="false"])`.
  const rule = /\.(\S+):has\(\+ \.(\S+) \.(\S+)\[contenteditable="false"\]\) \{ display: block; \}/.exec(descriptor.styles[0]!.content)
  assert.ok(rule)
  const [, noteClass, editorClass, surfaceClass] = rule
  const notice = () => {
    const shown = inside(root).filter(node => classes(node).includes(noteClass!))
    assert.equal(shown.length, 1)
    assert.ok(classes(shown[0]).includes("hidden"))
    const siblings = shown[0]!.parent!.children.filter(node => !node.tag.startsWith("#"))
    const next = siblings[siblings.indexOf(shown[0]!) + 1]
    const locked = classes(next).includes(editorClass!)
      && inside(next!).some(node => classes(node).includes(surfaceClass!) && node.props.contenteditable === "false")
    return locked ? shown[0]!.text : null
  }
  assert.equal(notice(), null, "nothing shows before the editor opens")
  ready.value = true
  await vue.nextTick()
  assert.match(notice()!, /Use Markdown to edit/)
  text.value = "See [the docs](https://example.org)."
  await vue.nextTick()
  assert.equal(notice(), null)
  text.value = "[docs]: https://example.org"
  await vue.nextTick()
  assert.match(notice()!, /Use Markdown to edit/)
})
