import assert from "node:assert/strict"
import { test } from "node:test"
import { pluginSetup } from "../packages/ai-plugins/src/index.ts"

test("PluginCatalog paginates visible rows, uses Set bookmarks, and resets limit on filter changes", async t => {
  const { readFileSync } = await import("node:fs")
  const { transformSync } = await import("esbuild")
  const vue = await import("vue")
  const { compileScript, parse } = await import("vue/compiler-sfc")
  const serverRenderer = await import("vue/server-renderer")
  const { decodeCatalogSnapshot, logoStyle, logoSpriteVersion } = await import("../app/utils/connection-catalog.ts")

  const source = readFileSync(new URL("../app/components/everyplace/PluginCatalog.vue", import.meta.url), "utf8")
  const { descriptor } = parse(source, { filename: "PluginCatalog.vue" })
  const catalogData = Array.from({ length: 150 }, (_, i) => ({
    id: `plugin-${String(i).padStart(3, "0")}`,
    name: `Plugin ${String(i).padStart(3, "0")}`,
    description: i % 3 === 0 ? "Analytics helper" : "General tool",
    mcp: `https://mcp.example.com/${i}`,
  }))
  const savedBookmarks = vue.ref(catalogData.slice(0, 70).map(p => p.id))

  const compileCatalog = inlineTemplate => {
    const { content } = compileScript(descriptor, { id: "PluginCatalog.vue", inlineTemplate, templateOptions: { ssr: true } })
    const { code } = transformSync(`import { computed, ref, watch } from "vue";\n${content}`, { loader: "ts", format: "cjs" })
    const mod = { exports: {} }
    const globals = {
      useHead() {},
      useFetch: url => ({ data: vue.shallowRef(url === `/executor-catalog.v2.json?v=${logoSpriteVersion}` ? [] : {}) }),
      useLocalStorage: () => savedBookmarks,
    }
    const modules = {
      vue,
      "vue/server-renderer": serverRenderer,
      "@everyplace/ai-plugins": { publicCatalog: () => catalogData, pluginSetup },
      "~~/shared/chat": { chats: {} },
      "~/utils/connection-catalog": { decodeCatalogSnapshot, logoStyle, logoSpriteVersion },
    }
    new Function("require", "module", ...Object.keys(globals), code)(name => modules[name] ?? {}, mod, ...Object.values(globals))
    return mod.exports.default
  }

  // 1. SSR render caps visible rows at 60 and renders a load-more button.
  const ssrComp = compileCatalog(true)
  const ssrApp = vue.createSSRApp(ssrComp)
  ssrApp.component("EveryplacePublicHeader", { render: () => vue.h("header") })
  ssrApp.component("UiInput", { render: () => vue.h("input") })
  ssrApp.component("UiButton", { props: ["label"], render() { return vue.h("button", this.label) } })
  ssrApp.component("UiIcon", { render: () => vue.h("i") })
  ssrApp.component("UiModal", { render: () => null })
  ssrApp.component("UiCopyButton", { render: () => vue.h("button") })
  const html = await serverRenderer.renderToString(ssrApp)
  const liCount = (html.match(/<li\b/g) ?? []).length
  assert.equal(liCount, 60)
  assert.match(html, /Load more|Show more/i)

  // 2. Interactive state: pagination, Set bookmarks, search index, and filter reset.
  const clientComp = compileCatalog(false)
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
  const app = renderer.createApp({ ...clientComp, render: () => null })
  const view = app.mount({}).$.setupState
  t.after(() => app.unmount())

  assert.equal(view.matching.length, 150)
  assert.equal(view.visible.length, 60)
  assert.equal(view.saved.length, 70)
  assert.ok(view.bookmarkSet instanceof Set)
  assert.equal(view.bookmarkSet.has("plugin-000"), true)
  assert.equal(view.bookmarkSet.has("plugin-149"), false)

  // Load more increases visible rows, then changing query or savedOnly resets limit back to 60.
  view.limit += 60
  assert.equal(view.visible.length, 120)
  view.query = "analytics"
  await vue.nextTick()
  assert.equal(view.limit, 60)
  assert.equal(view.matching.length, 50)
  assert.equal(view.visible.length, 50)

  view.query = ""
  await vue.nextTick()
  view.limit += 60
  assert.equal(view.visible.length, 120)
  view.savedOnly = true
  await vue.nextTick()
  assert.equal(view.limit, 60)
  assert.equal(view.matching.length, 70)
  assert.equal(view.visible.length, 60)

  // Toggling a bookmark updates bookmarkSet and saved count.
  view.toggle("plugin-149")
  assert.equal(view.bookmarkSet.has("plugin-149"), true)
  assert.equal(view.saved.length, 71)
  view.toggle("plugin-149")
  assert.equal(view.bookmarkSet.has("plugin-149"), false)
  assert.equal(view.saved.length, 70)
})
