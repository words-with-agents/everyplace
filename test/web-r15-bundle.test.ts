import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import * as serverRenderer from "vue/server-renderer"
import { compileScript, parse } from "vue/compiler-sfc"
import { mdream } from "whoasks"
import * as landingCopy from "../app/components/landing/copy.ts"
import * as kyselyStub from "../scripts/kysely-stub.ts"
import {
  pruneViteHubUICss,
  UNUSED_UI_SLOT_FAMILIES,
  UNUSED_VH_CLASS_PREFIXES,
  viteHubUIPruneCssPlugin,
} from "../scripts/vitehub-ui-prune-css.ts"
import { extractFrontmatterDescription } from "../server/utils/skill-catalog.ts"

function compileSfcModule(relPath: string, opts: { ssr?: boolean } = {}) {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8")
  const filename = relPath.split("/").at(-1) ?? "Component.vue"
  const script = compileScript(parse(source, { filename }).descriptor, {
    id: filename,
    inlineTemplate: true,
    templateOptions: opts.ssr ? { ssr: true } : undefined,
  })
  return transformSync(script.content, {
    loader: "ts",
    format: "cjs",
    define: { "import.meta.server": opts.ssr ? "true" : "false" },
  }).code
}

test("vitehub-ui-prune-css strips dead widget rules while preserving every used widget, keyframes, :root, and @layer", () => {
  const sample = [
    "@layer ui-sdk;",
    "@layer ui-sdk{",
    ":where(:root,:host){--ui-bg:#fff}",
    "@keyframes spin{to{transform:rotate(360deg)}}",
    '[data-slot="workbench"]{display:grid}',
    '[data-slot="workbench-panel-header"]{padding:4px}',
    '[data-slot="code-block"]{font-family:monospace}',
    '[data-slot="pull-request-view-title"]{font-weight:600}',
    '[data-slot="device-frame"]{border:1px solid}',
    '[data-slot="ticket-view"]{display:flex}',
    '[data-slot="document-header"]{margin:0}',
    '[data-slot="filter-search"]{gap:4px}',
    ':is([data-slot="date-picker-trigger"],[data-slot="date-picker-clear"]):hover{opacity:.8}',
    '[data-slot="color-picker-swatch"]{width:1rem}',
    '[data-slot="carousel-next"]{right:0}',
    '[data-slot="calendar-day"]{padding:2px}',
    '[data-slot="waterfall-row"]{height:24px}',
    '[data-slot="browser-frame"]{border-radius:8px}',
    '[data-slot="file-input-dropzone"]{border-style:dashed}',
    '[data-slot="image-cropper-handle"]{width:8px}',
    '[data-slot="review-diff"]{overflow:auto}',
    '[data-slot="activity-timeline-date"]{font-size:12px}',
    '[data-slot="tags-input"]{display:flex}',
    '[data-slot="number-input-increment"]{width:20px}',
    '[data-slot="timeline-item"]{position:relative}',
    '[data-slot="token-input-token"]{border-radius:4px}',
    '[data-slot="segmented-control-item"]{flex:1}',
    '[data-slot="otp-input-slot"]{width:2rem}',
    '[data-slot="rating-item"]{cursor:pointer}',
    '[data-slot="slider-thumb"]{border-radius:99px}',
    '[data-slot="accordion-trigger"]{width:100%}',
    '[data-slot="pagination-next"]{padding:4px}',
    '[data-slot="navigation-menu-link"]{display:block}',
    ".vh-image-dialog{z-index:50}",
    ".vh-rail-layout__sidebar{width:240px}",
    // Mixed selector lists must drop only unused branches and keep used ones.
    '[data-slot="dialog-content"],[data-slot="date-picker-content"]{background:#fff}',
    // Mixed :is() / :where() must strip dead branches and keep live ones.
    ':is([data-slot="accordion-panel"],[data-slot="dialog-content"]){line-height:1.5}',
    ':is([data-slot="dialog-content"],[data-slot="calendar-cell"]){padding:12px}',
    ':where([data-slot="button"],[data-slot="popover-content"]){cursor:pointer}',
    ':is([data-slot="calendar-cell"],[data-slot="carousel-item"]){color:red}',
    ':where([data-slot="dialog-content"],:is([data-slot="calendar-cell"],[data-slot="carousel-item"])){margin:0}',
    // Negated unused widget must stay completely untouched.
    ':not([data-slot="workbench"]){box-sizing:border-box}',
    ':not([data-slot="calendar-cell"]){display:block}',
    // Used widgets that must ALWAYS survive.
    '[data-slot="button"]{display:inline-flex}',
    '[data-slot="input"]{height:2.5rem}',
    '[data-slot="textarea"]{min-height:4rem}',
    '[data-slot="dialog-backdrop"]{position:fixed}',
    '[data-slot="drawer-content"]{position:fixed}',
    '[data-slot="menu-content"]{min-width:8rem}',
    '[data-slot="tabs-tab"]{display:inline-flex}',
    '[data-slot="toast"]{display:grid}',
    '[data-slot="tooltip-content"]{font-size:12px}',
    '[data-slot="command"]{display:flex}',
    '[data-slot="checkbox"]{width:1rem}',
    '[data-slot="primitive-rail-sidebar"]{display:flex}',
    ".vh-primitive-rail{display:flex}",
    '[data-slot="line-chart"]{width:100%}',
    ".vh-markdown-editor{display:block}",
    '[data-slot="inline-edit"]{display:inline-flex}',
    '[data-slot="empty"]{text-align:center}',
    '[data-slot="badge"]{display:inline-flex}',
    '[data-slot="skeleton"]{opacity:.5}',
    '[data-slot="select-trigger"]{height:2.5rem}',
    '[data-slot="spinner"]{animation:spin 1s linear infinite}',
    '[data-slot="visually-hidden"]{position:absolute}',
    ".vh-typeset{line-height:1.6}",
    "@media (hover:hover){[data-slot=\"workbench\"]:hover{opacity:.9}}",
    "@media (hover:hover){[data-slot=\"dialog-close\"]:hover{opacity:.9}[data-slot=\"calendar-day\"]:hover{opacity:.5}}",
    "}",
  ].join("\n")

  const pruned = pruneViteHubUICss(sample)

  for (const family of UNUSED_UI_SLOT_FAMILIES) {
    if (family === "calendar" || family === "workbench") continue
    assert.equal(pruned.includes(`data-slot="${family}`), false, `expected ${family} to be pruned`)
  }
  assert.equal(pruned.includes('[data-slot="workbench"]{'), false)
  assert.equal(pruned.includes('[data-slot="workbench-panel-header"]'), false)
  assert.equal(pruned.includes('[data-slot="calendar-day"]'), false)
  assert.equal(pruned.includes('[data-slot="accordion-trigger"]'), false)
  for (const prefix of UNUSED_VH_CLASS_PREFIXES) {
    assert.equal(pruned.includes(`.${prefix}`), false, `expected .${prefix} to be pruned`)
  }
  assert.equal(pruned.includes('[data-slot="date-picker-content"]'), false, "unused branch dropped from comma selector")
  assert.equal(pruned.includes('[data-slot="accordion-panel"]'), false, "unused branch stripped from :is()")
  assert.equal(pruned.includes('[data-slot="popover-content"]'), false, "unused branch stripped from :where()")
  assert.equal(pruned.includes("color:red"), false, "rule dropped when all :is() branches are pruned")
  assert.equal(pruned.includes("@media (hover:hover){}"), false, "empty @media wrapper dropped")

  const mustKeep = [
    "@layer ui-sdk;",
    ":where(:root,:host){--ui-bg:#fff}",
    "@keyframes spin{to{transform:rotate(360deg)}}",
    '[data-slot="dialog-content"]{background:#fff}',
    ':is([data-slot="dialog-content"]){line-height:1.5}',
    ':is([data-slot="dialog-content"]){padding:12px}',
    ':where([data-slot="button"]){cursor:pointer}',
    ':where([data-slot="dialog-content"]){margin:0}',
    ':not([data-slot="workbench"]){box-sizing:border-box}',
    ':not([data-slot="calendar-cell"]){display:block}',
    '[data-slot="button"]',
    '[data-slot="input"]',
    '[data-slot="textarea"]',
    '[data-slot="dialog-backdrop"]',
    '[data-slot="drawer-content"]',
    '[data-slot="menu-content"]',
    '[data-slot="tabs-tab"]',
    '[data-slot="toast"]',
    '[data-slot="tooltip-content"]',
    '[data-slot="command"]',
    '[data-slot="checkbox"]',
    '[data-slot="primitive-rail-sidebar"]',
    ".vh-primitive-rail",
    '[data-slot="line-chart"]',
    ".vh-markdown-editor",
    '[data-slot="inline-edit"]',
    '[data-slot="empty"]',
    '[data-slot="badge"]',
    '[data-slot="skeleton"]',
    '[data-slot="select-trigger"]',
    '[data-slot="spinner"]',
    '[data-slot="visually-hidden"]',
    ".vh-typeset",
    '[data-slot="dialog-close"]:hover',
  ]
  for (const needle of mustKeep) {
    assert.ok(pruned.includes(needle), `pruner must preserve ${needle}`)
  }

  // Real package stylesheets from node_modules: significant savings with zero loss of used widgets.
  const defaultCss = readFileSync(new URL("../node_modules/@vite-hub/kit/dist/styles/default.css", import.meta.url), "utf8")
  const coreCss = readFileSync(new URL("../node_modules/@vite-hub/ui/dist/styles/core.css", import.meta.url), "utf8")
  const prunedDefault = pruneViteHubUICss(defaultCss)
  const prunedCore = pruneViteHubUICss(coreCss)
  assert.ok(defaultCss.length - prunedDefault.length > 40_000, `expected >40 KB pruned from default.css, got ${defaultCss.length - prunedDefault.length}`)
  assert.ok(coreCss.length - prunedCore.length > 60_000, `expected >60 KB pruned from core.css, got ${coreCss.length - prunedCore.length}`)
  for (const used of ["button", "input", "textarea", "dialog-content", "drawer-content", "menu-content", "tabs-tab", "toast", "tooltip-content", "command", "checkbox", "field", "select-trigger", "progress", "badge", "empty", "toggle", "toolbar", "spinner", "visually-hidden"]) {
    assert.ok(prunedDefault.includes(used), `default.css must retain ${used}`)
  }
  for (const used of ["vh-primitive-rail", "line-chart", "vh-markdown-editor", "inline-edit", "vh-typeset"]) {
    assert.ok(prunedCore.includes(used), `core.css must retain ${used}`)
  }

  // Plugin only transforms target stylesheets.
  const plugin = viteHubUIPruneCssPlugin()
  assert.equal(plugin.transform('[data-slot="workbench"]{display:grid}', "/app/assets/css/main.css"), null)
  const transformed = plugin.transform('[data-slot="workbench"]{display:grid}[data-slot="button"]{display:flex}', "/node_modules/@vite-hub/ui/dist/styles/core.css?used")
  assert.ok(transformed)
  assert.equal(transformed.code, '[data-slot="button"]{display:flex}')
})

test("vitehub-ui-prune-css prunes ui-* custom-element selectors, dead :has() branches, and unused slot families while protecting --ui-*, :not(), and live slots", () => {
  const sample = [
    "@layer ui-sdk;",
    "@layer ui-sdk{",
    ":where(:root,:host){--ui-bg:#fff;--ui-border:#ccc;--ui-font-mono:ui-monospace,monospace}",
    "@keyframes ui-toast-progress{from{transform:scaleX(1)}to{transform:scaleX(0)}}",
    // ui-* HTML custom-element tag selectors must be stripped while [data-slot=input] survives.
    'ui-input{border:1px solid var(--ui-border)}',
    'ui-input,[data-slot="input"]{height:2.5rem;color:var(--ui-bg)}',
    'div > ui-button:hover{opacity:.9}',
    '[data-slot="button"]:has(>ui-input){gap:4px}',
    // Non-tag ui-* tokens must NEVER be stripped.
    ':-moz-ui-invalid{box-shadow:none}',
    '.ui-custom-class{display:block}',
    '#ui-custom-id{display:block}',
    '[data-foo="ui-input"]{display:inline}',
    '[data-slot="input"][data-bar=ui-input]{font-size:14px}',
    // :has() branches referencing blocked slots or ui-* elements must be pruned; live branches stay.
    ':not([data-slot=field]):has(>[data-slot=date-picker-input]){display:grid}',
    ':not([data-slot=field]):has(>ui-date-picker-input+:is(ui-date-picker-trigger,ui-date-picker-clear)){position:relative}',
    ':is(label,[data-slot=label]):has(>:is([data-slot=checkbox],[data-slot=radio],[data-slot=switch])){display:flex;&>:is([data-slot=checkbox],[data-slot=radio]){margin:0}&>[data-slot=switch]{padding:0}color:inherit}',
    '[data-slot="input"]{padding:8px;&:has([data-slot=input-clear]){padding-inline-end:2rem}font-size:14px}',
    // :not(...) must NEVER be mutated, even when referencing blocked slots or ui-* elements.
    ':not(ui-input){box-sizing:border-box}',
    ':not([data-slot="select-content"]){outline:0}',
    ':not(:has([data-slot="date-picker-input"])){display:block}',
    // Verified-unused slot families & [data-markdown-image] must be pruned.
    '[data-slot="select-content"]{min-width:8rem}',
    '[data-slot="select-item"]{padding:4px}',
    '[data-slot="select-item-indicator"]{width:1rem}',
    '[data-slot="select-group"]{display:block}',
    '[data-slot="select-value"]{flex:1}',
    '[data-slot="select-viewport"]{padding:2px}',
    '[data-slot="select-scroll-up"]{height:16px}',
    '[data-slot="select-separator"]{height:1px}',
    '[data-slot="select-label"]{font-weight:500}',
    '[data-slot="select-clear"]{cursor:pointer}',
    '[data-slot="select-indicator"]{opacity:.7}',
    '[data-slot="select-icon"]{width:1rem}',
    '[data-slot="select-select-all"]{padding:4px}',
    '[data-slot="trigger-menu-input"]{width:100%}',
    '[data-slot="input-group"]{display:flex}',
    '[data-slot="input-clear"]{cursor:pointer}',
    '[data-slot="relative-time"]{white-space:nowrap}',
    '[data-slot="markdown-image-toolbar"]{display:flex}',
    '[data-slot="dialog-trigger"][data-markdown-image]{cursor:zoom-in}',
    '.vh-typeset p:has(>[data-slot=dialog-trigger][data-markdown-image]:only-child){margin:0}',
    // Live slots must all survive intact.
    '[data-slot="select-trigger"]{height:2.5rem}',
    '[data-slot="toggle"]{display:inline-flex}',
    '[data-slot="toolbar"]{display:flex}',
    '[data-slot="progress"]{height:4px}',
    '[data-slot="field"]{display:flex}',
    '[data-slot="checkbox"]{width:1rem}',
    '[data-slot="trigger-menu-content"]{min-width:10rem}',
    "}",
  ].join("\n")

  const pruned = pruneViteHubUICss(sample)

  const mustStrip = [
    "ui-input{",
    "div > ui-button:hover",
    ":has(>ui-input)",
    "date-picker-input",
    "ui-date-picker-input",
    "[data-slot=radio]",
    "[data-slot=switch]",
    "select-content]{",
    "select-item",
    "select-group",
    "select-value",
    "select-viewport",
    "select-scroll",
    "select-separator",
    "select-label",
    "select-clear",
    "select-indicator",
    "select-icon",
    "select-select-all",
    "trigger-menu-input",
    "input-group",
    "input-clear",
    "relative-time",
    "markdown-image-toolbar",
    "[data-markdown-image]",
  ]
  for (const needle of mustStrip) {
    if (needle === "date-picker-input") {
      // Only the :not(:has(...)) copy may remain; the positive :has(...) rule must be gone.
      assert.equal(pruned.includes(':not([data-slot=field]):has(>[data-slot=date-picker-input])'), false)
      continue
    }
    assert.equal(pruned.includes(needle), false, `expected ${needle} to be pruned`)
  }

  const mustKeep = [
    "--ui-bg:#fff",
    "--ui-border:#ccc",
    "--ui-font-mono:ui-monospace,monospace",
    "@keyframes ui-toast-progress{from{transform:scaleX(1)}to{transform:scaleX(0)}}",
    '[data-slot="input"]{height:2.5rem;color:var(--ui-bg)}',
    ":-moz-ui-invalid{box-shadow:none}",
    ".ui-custom-class{display:block}",
    "#ui-custom-id{display:block}",
    '[data-foo="ui-input"]{display:inline}',
    '[data-slot="input"][data-bar=ui-input]{font-size:14px}',
    ":is(label,[data-slot=label]):has(>:is([data-slot=checkbox])){display:flex;&>:is([data-slot=checkbox]){margin:0}color:inherit}",
    '[data-slot="input"]{padding:8px;font-size:14px}',
    ":not(ui-input){box-sizing:border-box}",
    ':not([data-slot="select-content"]){outline:0}',
    ':not(:has([data-slot="date-picker-input"])){display:block}',
    '[data-slot="select-trigger"]{height:2.5rem}',
    '[data-slot="toggle"]{display:inline-flex}',
    '[data-slot="toolbar"]{display:flex}',
    '[data-slot="progress"]{height:4px}',
    '[data-slot="field"]{display:flex}',
    '[data-slot="checkbox"]{width:1rem}',
    '[data-slot="trigger-menu-content"]{min-width:10rem}',
  ]
  for (const needle of mustKeep) {
    assert.ok(pruned.includes(needle), `expected ${needle} to survive pruning`)
  }

  // Verify real package stylesheets drop all dead ui-* custom elements and :has(date-picker|combobox) rules.
  const defaultCss = readFileSync(new URL("../node_modules/@vite-hub/kit/dist/styles/default.css", import.meta.url), "utf8")
  const coreCss = readFileSync(new URL("../node_modules/@vite-hub/ui/dist/styles/core.css", import.meta.url), "utf8")
  const prunedDefault = pruneViteHubUICss(defaultCss)
  const prunedCore = pruneViteHubUICss(coreCss)
  assert.equal(prunedDefault.includes("ui-date-picker-"), false)
  assert.equal(prunedDefault.includes("ui-combobox-"), false)
  assert.equal(prunedDefault.includes("data-slot=select-content"), false)
  assert.equal(prunedDefault.includes("[data-slot=input-group]{"), false)
  assert.ok(prunedDefault.includes(":not([data-slot=input-group]>*)"), "default.css must preserve :not([data-slot=input-group]>*)")
  assert.equal(prunedCore.includes("data-markdown-image"), false)
  assert.equal(prunedCore.includes("data-slot=relative-time"), false)
  assert.ok(prunedDefault.includes("--ui-background"))
  assert.ok(prunedDefault.includes("@keyframes ui-toast-progress"))
  for (const live of [
    "button",
    "input",
    "textarea",
    "dialog-content",
    "menu-content",
    "tabs-tab",
    "toast",
    "tooltip-content",
    "command",
    "checkbox",
    "field",
    "select-trigger",
    "toggle",
    "toolbar",
    "progress",
    "spinner",
    "visually-hidden",
  ]) {
    assert.ok(prunedDefault.includes(live), `default.css must retain live slot ${live}`)
  }
  for (const live of [
    "badge",
    "empty",
    "vh-primitive-rail",
    "line-chart",
    "vh-markdown-editor",
    "inline-edit",
    "vh-typeset",
  ]) {
    assert.ok(prunedCore.includes(live), `core.css must retain live primitive ${live}`)
  }
})

test("UiButton and UiInput render native HTML elements with full prop, v-model, and focus() parity", async (t) => {
  const buttonSource = readFileSync(new URL("../app/components/ui/Button.vue", import.meta.url), "utf8")
  const inputSource = readFileSync(new URL("../app/components/ui/Input.vue", import.meta.url), "utf8")
  assert.equal(buttonSource.includes("@ui-sdk/vue/button"), false, "UiButton must not import @ui-sdk/vue/button")
  assert.equal(inputSource.includes("@ui-sdk/vue/input"), false, "UiInput must not import @ui-sdk/vue/input")

  const buttonCode = compileSfcModule("../app/components/ui/Button.vue")
  const inputCode = compileSfcModule("../app/components/ui/Input.vue")

  const loadVue = (name: string) => {
    if (name === "vue") return vue
    throw new Error(`Unexpected import: ${name}`)
  }
  const btnMod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", buttonCode)(loadVue, btnMod)
  const UiButton = btnMod.exports.default!

  const inpMod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", "useTemplateRef", "onMounted", inputCode)(loadVue, inpMod, vue.useTemplateRef, vue.onMounted)
  const UiInput = inpMod.exports.default!

  interface FakeEl {
    tag: string
    props: Record<string, unknown>
    children: unknown[]
    parent: FakeEl | null
    value?: string
    focused?: number
    focus?: () => void
    listeners?: Map<string, Array<(event: unknown) => void>>
    addEventListener?: (type: string, fn: (event: unknown) => void) => void
  }

  const renderer = vue.createRenderer<FakeEl, FakeEl>({
    createElement(tag: string): FakeEl {
      const listeners = new Map<string, Array<(event: unknown) => void>>()
      const el: FakeEl = {
        tag,
        props: {},
        children: [],
        parent: null,
        listeners,
        addEventListener(type, fn) {
          const list = listeners.get(type) ?? []
          list.push(fn)
          listeners.set(type, list)
        },
      }
      if (tag === "input") {
        el.focused = 0
        el.focus = () => { el.focused = (el.focused ?? 0) + 1 }
      }
      return el
    },
    createText: text => ({ tag: "#text", props: { text }, children: [], parent: null }),
    createComment: () => ({ tag: "#comment", props: {}, children: [], parent: null }),
    setText(node, text) { node.props.text = text },
    setElementText(el, text) { el.props.text = text },
    patchProp(el, key, _prev, next) {
      el.props[key] = next
      if (key === "value" && typeof next === "string") el.value = next
    },
    insert(child, parent) {
      child.parent = parent
      parent.children.push(child)
    },
    remove(child) {
      if (!child.parent) return
      const idx = child.parent.children.indexOf(child)
      if (idx >= 0) child.parent.children.splice(idx, 1)
    },
    parentNode: node => node.parent,
    nextSibling: () => null,
  })

  // Test UiButton rendering & props
  const btnRoot: FakeEl = { tag: "root", props: {}, children: [], parent: null }
  const btnApp = renderer.createApp({
    render: () => vue.h("div", [
      vue.h(UiButton, { label: "Save", variant: "outline", size: "sm", type: "submit" }),
      vue.h(UiButton, { label: "Delete", color: "error", loading: true, block: true }),
    ]),
  })
  btnApp.component("UiIcon", { props: ["name"], render() { return vue.h("span", { "data-icon": this.name }) } })
  btnApp.mount(btnRoot)
  t.after(() => btnApp.unmount())
  await vue.nextTick()

  const div = btnRoot.children[0]
  assert.ok(div && typeof div === "object" && "children" in div)
  const [firstBtn, secondBtn] = Reflect.get(div, "children")
  assert.equal(firstBtn.tag, "button")
  assert.equal(firstBtn.props["data-slot"], "button")
  assert.equal(firstBtn.props["data-variant"], "outline")
  assert.equal(firstBtn.props["data-size"], "sm")
  assert.equal(firstBtn.props.type, "submit")
  assert.equal(firstBtn.props.disabled, false)

  assert.equal(secondBtn.tag, "button")
  assert.equal(secondBtn.props["data-slot"], "button")
  assert.equal(secondBtn.props["data-variant"], "destructive")
  assert.equal(secondBtn.props["data-size"], "md")
  assert.equal(secondBtn.props.disabled, true)
  assert.equal(secondBtn.props["aria-busy"], true)

  // Test UiInput native element, v-model, $attrs, and exposed focus()
  const modelVal = vue.ref("hello")
  const inputRef = vue.ref<{ focus: () => void } | null>(null)
  const inpRoot: FakeEl = { tag: "root", props: {}, children: [], parent: null }
  const inpApp = renderer.createApp({
    render: () => vue.h(UiInput, {
      ref: inputRef,
      modelValue: modelVal.value,
      "onUpdate:modelValue": (next: string) => { modelVal.value = next },
      size: "sm",
      autofocus: true,
      placeholder: "Search",
      type: "search",
    }),
  })
  inpApp.component("UiIcon", { props: ["name"], render() { return vue.h("span", { "data-icon": this.name }) } })
  inpApp.mount(inpRoot)
  t.after(() => inpApp.unmount())
  await vue.nextTick()

  const wrapper = inpRoot.children[0]
  assert.ok(wrapper && typeof wrapper === "object" && "children" in wrapper)
  const wrapperChildren: FakeEl[] = Reflect.get(wrapper, "children")
  const inputEl = wrapperChildren.find(child => child.tag === "input")
  assert.ok(inputEl, "UiInput must render a native <input>")
  assert.equal(inputEl.props["data-slot"], "input")
  assert.equal(inputEl.props.placeholder, "Search")
  assert.equal(inputEl.props.type, "search")
  assert.equal(inputEl.value, "hello")
  assert.equal(inputEl.focused, 1, "autofocus calls native input.focus() on mount")

  inputRef.value?.focus()
  assert.equal(inputEl.focused, 2, "exposed focus() delegates to native input.focus()")

  const inputListeners = inputEl.listeners?.get("input") ?? []
  assert.ok(inputListeners.length > 0, "v-model must attach an input listener to native <input>")
  inputEl.value = "updated"
  for (const listener of inputListeners) listener({ target: inputEl })
  await vue.nextTick()
  assert.equal(modelVal.value, "updated", "v-model updates from native input event")
})

test("extractFrontmatterDescription preserves full parity without the yaml package", () => {
  assert.equal(extractFrontmatterDescription("---\nname: a\ndescription: Plain text\n---\n"), "Plain text")
  assert.equal(extractFrontmatterDescription("---\ndescription: \"Quoted: value\\nline2\"\n---\n"), "Quoted: value\nline2")
  assert.equal(extractFrontmatterDescription("---\ndescription: 'Single ''quoted'''\n---\n"), "Single 'quoted'")
  assert.equal(extractFrontmatterDescription("---\ndescription: |\n  Line one\n  Line two\n---\n"), "Line one\nLine two\n")
  assert.equal(extractFrontmatterDescription("---\ndescription: >-\n  Folded\n  text\n---\n"), "Folded text")
  assert.equal(extractFrontmatterDescription("\uFEFF---\r\ndescription: With BOM and CRLF\r\n---\r\n"), "With BOM and CRLF")
  assert.equal(extractFrontmatterDescription(`---\ndescription: "${"x".repeat(1024)}"\n---\n`), "x".repeat(1024))

  // Bad conditions: non-string, >1024 chars, empty/whitespace, missing, no frontmatter, invalid YAML.
  assert.equal(extractFrontmatterDescription("---\ndescription: 123\n---\n"), null)
  assert.equal(extractFrontmatterDescription("---\ndescription: true\n---\n"), null)
  assert.equal(extractFrontmatterDescription("---\ndescription: null\n---\n"), null)
  assert.equal(extractFrontmatterDescription("---\ndescription: [a, b]\n---\n"), null)
  assert.equal(extractFrontmatterDescription(`---\ndescription: "${"x".repeat(1025)}"\n---\n`), null)
  assert.equal(extractFrontmatterDescription("---\ndescription: \"\"\n---\n"), null)
  assert.equal(extractFrontmatterDescription("---\ndescription: \"   \"\n---\n"), null)
  assert.equal(extractFrontmatterDescription("---\nname: only-name\n---\n"), null)
  assert.equal(extractFrontmatterDescription("No frontmatter here"), null)
  assert.equal(extractFrontmatterDescription("---\ndescription: unclosed"), null)
  assert.equal(extractFrontmatterDescription("---\n\tdescription: bad tab\n---\n"), null)
})

test("PluginCatalog SSR hides empty state while idle/pending and wires preloads and lazy UI", async () => {
  const source = readFileSync(new URL("../app/components/everyplace/PluginCatalog.vue", import.meta.url), "utf8")
  assert.ok(source.includes("prioritizeText(injectHead())"), "PluginCatalog should call prioritizeText(injectHead())")
  assert.ok(source.includes("<LazyUiModal"), "PluginCatalog should lazy-load UiModal")
  assert.equal(source.includes("<UiModal"), false, "PluginCatalog must not eagerly render UiModal")
  assert.ok(source.includes("<LazyUiCopyButton"), "PluginCatalog should lazy-load UiCopyButton")
  assert.equal(source.includes("<UiCopyButton"), false, "PluginCatalog must not eagerly render UiCopyButton")

  const code = compileSfcModule("../app/components/everyplace/PluginCatalog.vue", { ssr: true })

  async function renderCatalog(fetchStatus: "idle" | "pending" | "success") {
    const headCalls: unknown[] = []
    let prioritized = 0
    const mod: { exports: { default?: vue.Component } } = { exports: {} }
    const load = (name: string) => {
      if (name === "vue") return vue
      if (name === "vue/server-renderer") return serverRenderer
      if (name === "@everyplace/ai-plugins") return { pluginSetup: () => null, publicCatalog: () => [] }
      if (name === "~~/shared/chat") return { chats: {} }
      if (name === "~/utils/connection-catalog") return { decodeCatalogSnapshot: () => [], logoSpriteVersion: "vtest", logoStyle: () => ({}) }
      throw new Error(`Unexpected import in PluginCatalog.vue: ${name}`)
    }
    const globals: Record<string, unknown> = {
      computed: vue.computed,
      ref: vue.ref,
      watch: vue.watch,
      useHead: (input: unknown) => { headCalls.push(input) },
      injectHead: () => ({}),
      prioritizeText: () => { prioritized++ },
      useFetch: () => ({ data: vue.ref(null), status: vue.ref(fetchStatus) }),
      useLocalStorage: (_key: string, initial: string[]) => vue.ref(initial),
    }
    new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
    const Comp = mod.exports.default!
    const app = vue.createSSRApp({ render: () => vue.h(Comp) })
    app.component("EveryplacePublicHeader", { render: () => vue.h("header") })
    app.component("UiButton", { render: () => vue.h("button") })
    app.component("UiInput", { render: () => vue.h("input") })
    app.component("UiIcon", { render: () => vue.h("span") })
    app.component("LazyUiModal", { render: () => null })
    app.component("LazyUiCopyButton", { render: () => null })
    const html = await serverRenderer.renderToString(app)
    return { html, headCalls, prioritized }
  }

  const idleResult = await renderCatalog("idle")
  assert.equal(idleResult.prioritized, 1)
  assert.equal(idleResult.html.includes("No matching plugins."), false, "SSR idle state must not flash empty message")
  const headJson = JSON.stringify(idleResult.headCalls)
  assert.ok(headJson.includes("/executor-catalog.v2.json?v=vtest"), "must preload exact executor-catalog URL")
  assert.ok(headJson.includes("/plugin-catalog.json"), "must preload plugin-catalog.json")

  const pendingResult = await renderCatalog("pending")
  assert.equal(pendingResult.html.includes("No matching plugins."), false, "pending state must not flash empty message")

  const successEmptyResult = await renderCatalog("success")
  assert.ok(successEmptyResult.html.includes("No matching plugins."), "settled empty catalog should show empty status")
})

test("kysely-stub returns null database type and throws on unsupported runtime calls", () => {
  assert.equal(kyselyStub.getKyselyDatabaseType(), null)
  for (const name of [
    "createKyselyAdapter",
    "kyselyAdapter",
    "getMigrations",
    "getMssqlSchema",
    "getPostgresSchema",
    "introspectPostgresTables",
    "toIntrospectedTables",
    "toPhysicalSchema",
    "sql",
  ] as const) {
    assert.throws(() => kyselyStub[name](), /Kysely is not bundled/)
  }
})

test("CSS dedupe, skill-catalog lazy middleware, Home preloads, and prompt.webp asset are wired", () => {
  const mainCss = readFileSync(new URL("../app/assets/css/main.css", import.meta.url), "utf8")
  assert.ok(mainCss.includes("@layer ui-sdk;"))
  assert.ok(mainCss.includes('@import "tailwindcss";'))
  assert.equal(mainCss.includes("@vite-hub/kit/styles/tokens.css"), false, "main.css must not duplicate tokens.css")
  assert.equal(mainCss.includes("vite-hub/ui/styles/core.css"), false, "main.css must not duplicate core.css")

  const mw = readFileSync(new URL("../server/middleware/skill-catalog.ts", import.meta.url), "utf8")
  assert.equal(/^import\s+.*skill-catalog/m.test(mw), false, "middleware must not statically import skill-catalog")
  assert.equal(/^import\s+.*vite-hub\/database/m.test(mw), false, "middleware must not statically import vite-hub/database")
  assert.ok(mw.includes('import("../utils/skill-catalog")'), "middleware should lazy-import skill-catalog")
  assert.ok(mw.includes('import("vite-hub/database")'), "middleware should lazy-import vite-hub/database")

  const skillCatalog = readFileSync(new URL("../server/utils/skill-catalog.ts", import.meta.url), "utf8")
  assert.equal(skillCatalog.includes('from "yaml"'), false, "skill-catalog.ts must not import yaml")

  const home = readFileSync(new URL("../app/components/landing/Home.vue", import.meta.url), "utf8")
  assert.ok(home.includes("prioritizeText(injectHead())"))
  assert.ok(home.includes('href: "/table/desk-day-s.webp"'))
  assert.ok(home.includes('href: "/table/desk-day.webp"'))
  assert.ok(home.includes('loading="lazy"'))

  assert.equal(existsSync(new URL("../public/guide/prompt.webp", import.meta.url)), true)
  assert.equal(existsSync(new URL("../public/guide/prompt.png", import.meta.url)), false)
})

test("a chat that converts only the homepage HTML can start account and MCP setup", async () => {
  const code = compileSfcModule("../app/components/landing/Home.vue", { ssr: true })
  const url = new URL("https://everyplace.example")
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const vueUse = await import("@vueuse/core")
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "vue/server-renderer") return serverRenderer
    if (name === "@vueuse/core") return vueUse
    if (name === "./copy") return landingCopy
    if (name === "./Table.vue") return { __esModule: true, default: () => null }
    if (name === "../../composables/useClock") return { useClock: () => vue.ref(new Date()) }
    throw new Error(`Unexpected import in Home.vue: ${name}`)
  }
  const globals = { useRequestURL: () => url, useHead() {}, prioritizeText() {}, injectHead: () => ({}) }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  const html = await serverRenderer.renderToString(vue.createSSRApp(mod.exports.default!))
  for (const label of ["All chats", "Laptop", "Desktop", "All authorised agents share the same profile access"]) assert.ok(html.includes(label), label)
  const text = await mdream()(html, { url, request: new Request(url) })
  for (const step of ["/dashboard", "/index.md", "Personal", "MCP", "/connections", "Google", "GitHub", "passkey"])
    assert.ok(text.includes(step), step)
  assert.ok(text.indexOf("MCP") < text.indexOf(landingCopy.page.repeatHeading))
  assert.ok(!text.includes("list_workspaces"))
})
