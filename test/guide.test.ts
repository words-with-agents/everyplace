import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import * as serverRenderer from "vue/server-renderer"
import { compileScript, parse } from "vue/compiler-sfc"
import { HOSTED_ORIGIN } from "../shared/origin.ts"
import { GUIDE_HTML_QUERY, guidePrerenderPlugin, renderGuideSections, type GuideSection } from "../scripts/guide-prerender.ts"

const docPaths = {
  docs: fileURLToPath(new URL("../docs/guide.md", import.meta.url)),
  privacy: fileURLToPath(new URL("../docs/privacy.md", import.meta.url)),
  terms: fileURLToPath(new URL("../docs/terms.md", import.meta.url)),
}

test("Guide.vue uses build-time pre-rendered HTML and does not import @comark/vue", () => {
  const source = readFileSync(new URL("../app/components/everyplace/Guide.vue", import.meta.url), "utf8")
  assert.equal(source.includes("@comark/vue"), false, "Guide.vue must not import @comark/vue")
  assert.equal(source.includes("<Markdown"), false, "Guide.vue must not render runtime <Markdown>")
  assert.ok(source.includes('docs/guide.md?guide-html'), "Guide.vue should import pre-rendered guide HTML")
  assert.ok(source.includes('docs/privacy.md?guide-html'), "Guide.vue should import pre-rendered privacy HTML")
  assert.ok(source.includes('docs/terms.md?guide-html'), "Guide.vue should import pre-rendered terms HTML")
  assert.ok(source.includes('v-html="section.html"'), "Guide.vue should mount pre-rendered HTML via v-html")
})

test("renderGuideSections renders all three docs with exact sections, anchors, code blocks, links, and no raw markdown", async () => {
  const expected: Record<keyof typeof docPaths, string[]> = {
    docs: [
      "Getting started",
      "Web chats",
      "Connect an agent",
      "Computers",
      "Codex models",
      "Accounts and apps",
      "For agents",
    ],
    privacy: [
      "Using Everyplace",
      "Google sign-in",
      "Google connections",
      "Online services",
      "Sharing and security",
      "Retention and deletion",
    ],
    terms: [
      "Using the service",
      "Content and agents",
      "Ending access",
    ],
  }

  for (const [key, expectedTitles] of Object.entries(expected)) {
    const filePath = key === "docs" ? docPaths.docs : key === "privacy" ? docPaths.privacy : docPaths.terms
    const markdown = readFileSync(filePath, "utf8")
    const sections = await renderGuideSections(markdown)

    assert.deepEqual(sections.map(s => s.title), expectedTitles, `${key} section titles`)
    assert.deepEqual(
      sections.map(s => s.id),
      expectedTitles.map(title => title.toLowerCase().replaceAll(" ", "-")),
      `${key} section anchor ids`,
    )

    for (const section of sections) {
      assert.ok(section.html.length > 0, `${key}:${section.id} must have non-empty HTML`)
      assert.equal(/^##\s/m.test(section.html), false, `${key}:${section.id} must not leak raw ## headings`)
      assert.equal(/^###\s/m.test(section.html), false, `${key}:${section.id} must not leak raw ### headings`)
      assert.equal(section.html.includes("```"), false, `${key}:${section.id} must not leak raw fenced code blocks`)
      assert.equal(/\[[^\]]+\]\((?:https?:\/\/|\/|mailto:)[^)]+\)/.test(section.html), false, `${key}:${section.id} must not leak raw markdown links`)
    }
  }

  const guideSections = await renderGuideSections(readFileSync(docPaths.docs, "utf8"))
  const guideHtml = guideSections.map(s => s.html).join("\n")
  assert.ok(guideHtml.includes('<h3 id="choose-how-changes-travel">Choose how changes travel</h3>'))
  assert.ok(guideHtml.includes('<h3 id="global-instructions-and-memory">Global instructions and memory</h3>'))
  assert.ok(guideHtml.includes('<img src="/guide/prompt.webp"'))
  assert.ok(guideHtml.includes('width="512" height="608"'))
  assert.ok(guideHtml.includes('<pre data-language="sh"><code class="language-sh">'))
  assert.ok(guideHtml.includes('<pre data-language="json"><code class="language-json">'))
  assert.ok(guideHtml.includes('<a href="/plugins">Library</a>'))
  assert.ok(guideHtml.includes("&lt;!-- everyplace:begin"))
  assert.ok(guideHtml.includes("&lt;claude|codex&gt;"))

  const privacyHtml = (await renderGuideSections(readFileSync(docPaths.privacy, "utf8"))).map(s => s.html).join("\n")
  assert.ok(privacyHtml.includes('<a href="/terms">Terms of service</a>'))
  assert.ok(privacyHtml.includes('href="mailto:hello@everyplace.dev"'))

  const termsHtml = (await renderGuideSections(readFileSync(docPaths.terms, "utf8"))).map(s => s.html).join("\n")
  assert.ok(termsHtml.includes('<a href="/privacy">privacy policy</a>'))
})

test("renderGuideSections handles empty input and CRLF line endings cleanly", async () => {
  assert.deepEqual(await renderGuideSections(""), [])
  assert.deepEqual(await renderGuideSections("   \r\n\t  "), [])

  const crlf = "## First section\r\n\r\nHello **world**.\r\n\r\n## Second section\r\n\r\nRun `cmd <arg>`.\r\n"
  const sections = await renderGuideSections(crlf)
  assert.equal(sections.length, 2)
  assert.deepEqual(sections.map(s => ({ title: s.title, id: s.id })), [
    { title: "First section", id: "first-section" },
    { title: "Second section", id: "second-section" },
  ])
  assert.ok(sections[0]!.html.includes("<strong>world</strong>"))
  assert.ok(sections[1]!.html.includes("<code>cmd &lt;arg&gt;</code>"))
})

test("guidePrerenderPlugin watches source files, ignores other queries, and fails on missing files", async () => {
  const plugin = guidePrerenderPlugin()
  const watched: string[] = []
  const ctx = {
    addWatchFile(file: string) {
      watched.push(file)
    },
  }

  assert.equal(plugin.load.filter.id.test(docPaths.docs), false)
  assert.equal(plugin.load.filter.id.test(`${docPaths.docs}?raw`), false)
  assert.equal(plugin.load.filter.id.test(`${docPaths.terms}${GUIDE_HTML_QUERY}`), true)

  assert.equal(await plugin.load.handler.call(ctx, docPaths.docs), null)
  assert.equal(await plugin.load.handler.call(ctx, `${docPaths.docs}?raw`), null)
  assert.equal(watched.length, 0)

  const moduleCode = await plugin.load.handler.call(ctx, `${docPaths.terms}${GUIDE_HTML_QUERY}`)
  assert.equal(typeof moduleCode, "string")
  assert.deepEqual(watched, [docPaths.terms])
  assert.ok(moduleCode!.startsWith("export default "))
  const parsed: GuideSection[] = JSON.parse(moduleCode!.slice("export default ".length))
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0]!.id, "using-the-service")

  await assert.rejects(
    () => plugin.load.handler.call(ctx, `/nonexistent/path/missing.md${GUIDE_HTML_QUERY}`),
    { code: "ENOENT" },
  )
})

async function renderGuideComponent(
  page: "docs" | "privacy" | "terms",
  origin: string,
  embedded = false,
) {
  const preRendered: Record<string, GuideSection[]> = {
    "~~/docs/guide.md?guide-html": await renderGuideSections(readFileSync(docPaths.docs, "utf8")),
    "~~/docs/privacy.md?guide-html": await renderGuideSections(readFileSync(docPaths.privacy, "utf8")),
    "~~/docs/terms.md?guide-html": await renderGuideSections(readFileSync(docPaths.terms, "utf8")),
  }

  const source = readFileSync(new URL("../app/components/everyplace/Guide.vue", import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename: "Guide.vue" }).descriptor, {
    id: "Guide.vue",
    inlineTemplate: true,
    templateOptions: { ssr: true },
  })
  const { code } = transformSync(script.content, {
    loader: "ts",
    format: "cjs",
    define: { "import.meta.server": "true" },
    supported: { "dynamic-import": false },
  })
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "vue/server-renderer") return serverRenderer
    if (name === "~~/shared/origin") return { HOSTED_ORIGIN }
    if (name in preRendered) return { __esModule: true, default: preRendered[name] }
    throw new Error(`Unexpected import in Guide.vue: ${name}`)
  }
  const globals: Record<string, unknown> = {
    useHead() {},
    injectHead() { return {} },
    prioritizeText() {},
    useRequestURL: () => new URL(`${origin}/${page}`),
  }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  const GuideComp = mod.exports.default!

  const app = vue.createSSRApp({
    render: () => vue.h(vue.Suspense, null, {
      default: () => vue.h(GuideComp, { page, embedded }),
    }),
  })
  app.component("EveryplacePublicHeader", {
    render: () => vue.h("header", { class: "public-header-stub" }),
  })
  return await serverRenderer.renderToString(app)
}

test("Guide.vue replaces HOSTED_ORIGIN only on docs and renders matching nav and section anchors", async () => {
  const hostedHtml = await renderGuideComponent("docs", HOSTED_ORIGIN)
  assert.ok(hostedHtml.includes('class="public-header-stub"'))
  assert.ok(hostedHtml.includes('href="#getting-started"'))
  assert.ok(hostedHtml.includes('id="getting-started"'))
  assert.ok(hostedHtml.includes('<div class="comark-content"'))
  assert.ok(hostedHtml.includes(`${HOSTED_ORIGIN}/mcp`))
  assert.ok(hostedHtml.includes(`${HOSTED_ORIGIN}/everyplace.tgz`))

  const customOrigin = "https://everyplace.acme.internal:8443"
  const selfHostedDocs = await renderGuideComponent("docs", customOrigin, true)
  assert.equal(selfHostedDocs.includes('class="public-header-stub"'), false, "embedded guide omits public header")
  assert.equal(selfHostedDocs.includes(HOSTED_ORIGIN), false, "all HOSTED_ORIGIN occurrences must be rewritten on docs")
  assert.ok(selfHostedDocs.includes(`${customOrigin}/mcp`))
  assert.ok(selfHostedDocs.includes(`${customOrigin}/everyplace.tgz`))

  const legalPages: ReadonlyArray<"privacy" | "terms"> = ["privacy", "terms"]
  for (const page of legalPages) {
    const html = await renderGuideComponent(page, customOrigin)
    assert.ok(html.includes(HOSTED_ORIGIN), `${page} must preserve HOSTED_ORIGIN links`)
    assert.equal(html.includes(customOrigin), false, `${page} must not rewrite HOSTED_ORIGIN to self-hosted origin`)
  }
})
