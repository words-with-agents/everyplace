import { strict as assert } from "node:assert"
import { globSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import type { SetupContext, VNode } from "vue"
import * as landingCopy from "../app/components/landing/copy.ts"

// Vue only warns about a broken template ref in development. In production, as on everyplace.dev, it throws.
process.env.NODE_ENV = "production"
const vue = await import("vue")
const { compileScript, parse } = await import("vue/compiler-sfc")
const { component, render } = await import("./vue-sfc.ts")

const root = new URL("../", import.meta.url)

/** Names of static template refs that share their name with a variable that is not a Vue ref. */
function collidingRefs(source: string, filename: string) {
  const { descriptor } = parse(source, { filename })
  if (!descriptor.scriptSetup || !descriptor.template?.ast) return { refs: 0, collisions: [] }
  const { bindings = {} } = compileScript(descriptor, { id: filename })
  const names: string[] = []
  const visit = (node: object) => {
    for (const prop of "props" in node && Array.isArray(node.props) ? node.props : []) {
      if (prop.type === 6 && prop.name === "ref" && prop.value) names.push(prop.value.content)
    }
    for (const child of "children" in node && Array.isArray(node.children) ? node.children : []) visit(child)
  }
  visit(descriptor.template.ast)
  const script = descriptor.scriptSetup.content
  const collisions = names.filter(name => bindings[name] && !new RegExp(`\\b(?:const|let)\\s+${name}\\b[^=]*=\\s*(?:ref|shallowRef|useTemplateRef)\\b`).test(script))
  return { refs: names.length, collisions }
}

test("no template ref shares its name with a plain script variable", () => {
  const sfc = (script: string) => `<script setup lang="ts">\n${script}\n</script>\n<template><div v-if="true"><p ref="box" /></div></template>`
  for (const script of ["let box: HTMLElement | null = null", "var box = null", "const box = {}", "const box = measure()", "function box() {}"]) {
    assert.deepEqual(collidingRefs(sfc(script), "Bad.vue").collisions, ["box"], script)
  }
  for (const script of ["const box = ref<HTMLElement>()", "const box = shallowRef()", "const box = useTemplateRef<HTMLElement>(\"box\")", "const other = 1"]) {
    assert.deepEqual(collidingRefs(sfc(script), "Good.vue").collisions, [], script)
  }

  let refs = 0
  const collisions: string[] = []
  for (const file of globSync("app/**/*.vue", { cwd: root })) {
    const found = collidingRefs(readFileSync(new URL(file, root), "utf8"), file)
    refs += found.refs
    collisions.push(...found.collisions.map(name => `${file}: ref="${name}"`))
  }
  assert.ok(refs > 40, `expected to scan the app's template refs, found ${refs}`)
  assert.deepEqual(collisions, [])
})

const layout: Record<string, [top: number, height: number]> = {
  hero: [0, 1700], repeat: [700, 2300], demo: [2000, 2300], drawers: [3300, 2300], ways: [4600, 2300], sheet: [5900, 1500], close: [7400, 2250],
}

class FakeElement {
  props: Record<string, unknown> = {}
  children: FakeElement[] = []
  parent: FakeElement | null = null
  tag: string
  constructor(tag = "") { this.tag = tag }
  get dataset() { return { section: this.props["data-section"] } }
  get box() { return layout[String(this.props["data-section"])] ?? [0, 9650] }
  get offsetTop() { return this.box[0] }
  get offsetHeight() { return this.box[1] }
  getBoundingClientRect() { return { top: this.box[0] - scrollY, bottom: this.box[0] + this.box[1] - scrollY } }
  all(): FakeElement[] { return this.children.flatMap(child => [child, ...child.all()]) }
  querySelectorAll() { return this.all().filter(el => el.props["data-section"]) }
  querySelector() { return this.all().find(el => el.props.class === "sheet") ?? null }
}

test("the landing page keeps updating in production: it goes live, changes to Personal and shows one section at a time", async t => {
  let frame: (() => void) | undefined
  const audio = { connect: () => audio, start() {}, stop() {}, frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} } }
  const browser = {
    innerHeight: 1000, scrollY: 0,
    requestAnimationFrame(callback: () => void) { frame = callback },
    AudioContext: class { currentTime = 0; createOscillator() { return audio } createGain() { return audio } },
  }
  for (const [name, value] of Object.entries(browser)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
    t.after(() => before ? Object.defineProperty(globalThis, name, before) : Reflect.deleteProperty(globalThis, name))
  }

  // Like the real table, it reports the lamp's state once the picture shows.
  const Table = vue.defineComponent({
    props: ["scene", "night", "covered", "dark"], emits: ["update:dark"],
    setup(props, { emit }) {
      vue.watch(() => props.night, night => emit("update:dark", night), { immediate: true })
      return () => null
    },
  })
  let scroll = () => {}
  const modules: Record<string, unknown> = {
    vue: { ...vue, Transition: (_: unknown, { slots }: SetupContext) => slots.default?.() }, "./copy": landingCopy, "./Table.vue": { default: Table, __esModule: true },
    "../../composables/useClock": { useClock: () => vue.ref(new Date(2026, 5, 1, 12)) },
    "@vueuse/core": {
      useClipboard: () => ({ copy() {}, copied: vue.ref(false) }),
      useMounted() {
        const mounted = vue.ref(false)
        vue.onMounted(() => { mounted.value = true })
        return mounted
      },
      useEventListener(name: string, handler: () => void) { if (name === "scroll") scroll = handler },
      useResizeObserver() {},
    },
  }
  const source = readFileSync(new URL("app/components/landing/Home.vue", root), "utf8")
  const { content } = compileScript(parse(source, { filename: "Home.vue" }).descriptor, { id: "Home.vue", inlineTemplate: true, isProd: true })
  const { code } = transformSync(content, { loader: "ts", format: "cjs" })
  const module: { exports: { default?: () => VNode } } = { exports: {} }
  new Function("require", "module", "useRequestURL", "useHead", code)((name: string) => modules[name], module, () => new URL("https://everyplace.example"), () => {})

  const remove = (el: FakeElement) => { el.parent?.children.splice(el.parent.children.indexOf(el), 1); el.parent = null }
  const insert = (el: FakeElement, parent: FakeElement, anchor?: FakeElement | null) => {
    if (el.parent) remove(el)
    el.parent = parent
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, el)
  }
  const page = new FakeElement("body")
  const errors: unknown[] = []
  const app = vue.createRenderer<FakeElement, FakeElement>({
    createElement: tag => new FakeElement(tag), createText: () => new FakeElement(), createComment: () => new FakeElement(),
    setText() {}, setElementText() {}, insert, remove,
    insertStaticContent(_content, parent, anchor) {
      const el = new FakeElement()
      insert(el, parent, anchor)
      return [el, el]
    },
    patchProp(el, key, _previous, next) { el.props[key] = next },
    parentNode: el => el.parent,
    nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  }).createApp(module.exports.default!)
  app.config.errorHandler = error => { errors.push(error) }
  app.mount(page)
  t.after(() => app.unmount())
  await vue.nextTick()
  const classes = () => String(page.children[0]!.props.class).split(" ")
  assert.deepEqual(errors, [])
  assert.deepEqual(classes(), ["landing", "light", "live"])

  const personal = page.all().filter(el => el.tag === "button")[1]!
  assert.equal(typeof personal.props.onClick, "function")
  if (typeof personal.props.onClick === "function") personal.props.onClick()
  await vue.nextTick()
  assert.deepEqual(errors, [])
  assert.deepEqual(classes(), ["landing", "dark", "personal", "live"])

  const seen = new Set<unknown>()
  for (let i = 0; i < 160; i++) {
    Reflect.set(globalThis, "scrollY", i * 50)
    scroll()
    frame?.()
    await vue.nextTick()
    const current = page.querySelectorAll().findLast(el => el.offsetTop - 10 <= i * 50)!.dataset.section
    const on = page.querySelectorAll().filter(el => String(el.props.class).split(" ").includes("on")).map(el => el.dataset.section)
    // The sheet covers the table, so no section shows beside it.
    assert.deepEqual(on, current === "sheet" ? [] : [current], `at ${i * 50}px`)
    seen.add(current)
  }
  assert.deepEqual([...seen], Object.keys(layout))
  assert.deepEqual(errors, [])
  assert.ok(classes().includes("live") && classes().includes("personal"))
})

test("plugin usage reads as loading in the server's HTML, before the browser asks for it", async () => {
  const page = (status: string) => render({ render: () => vue.h(vue.resolveComponent("PluginTargets"), { items: [{ kind: "skill", name: "review" }], workspace: { id: "personal", machines: [] } }) }, {
    PluginTargets: component("PluginTargets.vue", {
      useAgentTargets: () => ({}),
      useEveryplaceSession: () => ({ data: vue.ref({ user: { views: ["usage"] } }) }),
      useLazyFetch: () => ({ data: vue.ref(), error: vue.ref(), status: vue.ref(status) }),
    }, { "../../../shared/usage-view": { windowDays: () => [] }, "../../../shared/agents": { skillAgents: [] } }),
  })
  const server = await page("idle")
  assert.match(server, /Loading usage…/)
  assert.doesNotMatch(server, /No calls reported/)
  // The browser's first render is already pending, so hydration needs the same HTML.
  assert.equal(server, await page("pending"))
  assert.match(await page("success"), /No calls reported/)
})
