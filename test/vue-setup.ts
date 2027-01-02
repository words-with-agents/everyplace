import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"

const root = fileURLToPath(new URL("..", import.meta.url))
const require = createRequire(import.meta.url)
const { computed, defineAsyncComponent, onMounted, reactive, ref, shallowReactive, shallowRef, useTemplateRef, watch, watchEffect } = vue
const autoImports = { computed, defineAsyncComponent, onMounted, reactive, ref, shallowReactive, shallowRef, useTemplateRef, watch, watchEffect }

/**
 * Bundles `app/<path>` with its own imports, as Nuxt's server build does with `server` and its browser build without.
 * `globals` stands in for Nuxt's auto-imports beside Vue's. A component keeps its script and loses its template, and
 * the components it imports are empty.
 */
export async function load<T>(path: string, globals: Record<string, unknown>, server: boolean): Promise<T> {
  const entry = `${root}app/${path}`
  const { outputFiles } = await build({
    entryPoints: [entry], bundle: true, write: false, format: "cjs", platform: "node", logLevel: "error",
    external: ["vue", "@vueuse/core"], loader: { ".css": "empty" },
    alias: { "~~": root, "~": `${root}app` },
    define: { "import.meta.server": String(server), "import.meta.client": String(!server) },
    plugins: [{
      name: "vue",
      setup({ onLoad }) {
        onLoad({ filter: /\.vue$/ }, async ({ path: filename }) => {
          if (filename !== entry) return { contents: "export default { render: () => null }" }
          const { content } = compileScript(parse(await readFile(filename, "utf8"), { filename }).descriptor, { id: filename })
          return { contents: content, loader: "ts" }
        })
      },
    }],
  })
  const names = { ...autoImports, ...globals }
  const module = { exports: {} as T }
  new Function("require", "module", ...Object.keys(names), outputFiles[0]!.text)(require, module, ...Object.values(names))
  return module.exports
}

/** Mounts a component from `load` without a page and returns what its script defines, with refs unwrapped. */
export function mount<T>(t: { after: (fn: () => void) => void }, component: vue.ComponentOptions, props: Record<string, unknown>): T {
  const node = () => ({})
  const app = vue.createRenderer({
    createComment: node, createElement: node, createText: node, insert() {}, remove() {}, patchProp() {}, setElementText() {}, setText() {},
    parentNode: () => null, nextSibling: () => null,
  }).createApp({ ...component, render: () => null }, props)
  app.config.warnHandler = () => {}
  const page = app.mount({})
  t.after(() => app.unmount())
  return (page.$ as unknown as { setupState: T }).setupState
}
