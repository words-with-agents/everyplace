import { readFileSync } from "node:fs"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as serverRenderer from "vue/server-renderer"

const stub = (name: string) => ({ inheritAttrs: false, props: ["target", "embedded"], render(this: { target?: { sessionId: string } }) { return vue.h("div", { "data-stub": name, "data-target": this.target?.sessionId }) } })
const ui = (tag: string) => ({ render() { return vue.h(tag) } })
const loadError = { props: ["title", "description", "label"], render(this: { title: string, description?: string, label?: string }) {
  return vue.h("div", { role: "alert" }, [[this.title, this.description].filter(Boolean).join(". "), vue.h("button", this.label ?? "Try again")])
} }

/**
 * Compiles `app/components/everyplace/<filename>` with `globals` standing in for Nuxt's auto-imports. `modules`
 * answers its imports; `LoadError.vue` shows its title, description and button label, and any other `.vue` import
 * is a stub that shows its name. With `server`, the code sees `import.meta.server`, as it does in Nuxt's server build.
 */
export function component(filename: string, globals: Record<string, unknown>, modules: Record<string, unknown>, inlineTemplate = true, server = false, ssr = true): unknown {
  const source = readFileSync(new URL(`../app/components/everyplace/${filename}`, import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename }).descriptor, { id: filename, inlineTemplate, templateOptions: { ssr } })
  const { code } = transformSync(`import { computed, ref, toRef, watch, onMounted, useTemplateRef, useId } from "vue";\n${script.content}`, { loader: "ts", format: "cjs", supported: { "dynamic-import": false }, define: server ? { "import.meta.server": "true" } : {} })
  const module = { exports: {} as { default?: unknown } }
  const load = (name: string) => name === "vue" ? vue : name === "vue/server-renderer" ? serverRenderer : modules[name] ?? (name.endsWith("/LoadError.vue") ? loadError : name.endsWith(".vue") ? stub(name) : {})
  new Function("require", "module", ...Object.keys(globals), code)(load, module, ...Object.values(globals))
  return module.exports.default
}

/** Server-renders `root`, with the page's Ui components as plain tags. */
export async function render(root: unknown, components: Record<string, unknown> = {}) {
  const app = vue.createSSRApp(root as vue.Component)
  app.config.warnHandler = () => {}
  for (const [name, tag] of [["UiInput", "input"], ["UiButton", "button"], ["UiSkeleton", "span"], ["UiCopyButton", "button"]] as const) app.component(name, ui(tag))
  for (const [name, value] of Object.entries(components)) app.component(name, value as vue.Component)
  return serverRenderer.renderToString(app)
}
