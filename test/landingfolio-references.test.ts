import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import * as v from "valibot"

// Input schemas of the read tools on https://mcp.landingfolio.com/mcp, as listed on 2026-12-14.
// Strict objects so a renamed or misspelled argument in the skill fails here.
const Page = v.optional(v.pipe(v.number(), v.integer(), v.minValue(1)))
const Tag = v.picklist(["gradient", "illustration", "3d", "product-ui", "photography", "minimal", "brutalist", "glassmorphism", "bold-typography", "animation", "dark-mode", "colorful", "monochrome", "playful", "editorial", "grid-lines"])
const inputs = {
  search_components: v.strictObject({ query: v.pipe(v.string(), v.minLength(1), v.maxLength(80)), page: Page }),
  get_components: v.strictObject({
    category: v.optional(v.string()),
    collection: v.optional(v.picklist(["library", "mine", "liked", "both"])),
    layout: v.optional(v.string()),
    theme: v.optional(v.picklist(["light", "dark"])),
    tag: v.optional(Tag),
    page: Page,
  }),
  get_components_by_id: v.strictObject({ ids: v.pipe(v.string(), v.regex(/^[\w.-]+:[a-f\d]{24}( [\w.-]+:[a-f\d]{24})*$/)) }),
  get_inspiration_page: v.strictObject({ slug: v.string(), page_type: v.optional(v.string()) }),
}
const READ_TOOLS = ["list_categories", "search_components", "get_components", "get_components_by_id", "get_inspiration_page", "get_og_images", "pick_components"]
const WRITE_TOOLS = ["add_component", "delete_component"]

const skill = readFileSync("plugins/everyplace/skills/landingfolio-references/SKILL.md", "utf8")
const examples = [...skill.matchAll(/```json (\w+)\n([\s\S]*?)```/g)].map(([, tool, body]) => ({ tool: tool!, input: JSON.parse(body!) }))

function verifiedScreenshot(value: unknown): value is string {
  const url = typeof value === "string" ? URL.parse(value) : null
  return url?.protocol === "https:" && url.hostname === "landingfoliocom.imgix.net"
}

function verifiedSource(value: unknown): value is string {
  const url = typeof value === "string" ? URL.parse(value) : null
  return url?.protocol === "https:" && url.hostname === "www.landingfolio.com" && /^\/inspiration\/post\/[\w-]+$/.test(url.pathname)
}

// The rule the skill gives for which results may be cited, applied to a tool result.
function references(result: { results?: Array<Record<string, unknown>> }) {
  const cited = []
  let dropped = 0
  for (const item of result.results ?? []) {
    const ok = verifiedScreenshot(item.image) && verifiedSource(item.source)
      && typeof item.id === "string" && typeof item.title === "string"
    if (ok) cited.push({ id: item.id, title: item.title, image: item.image, source: item.source })
    else dropped++
  }
  return { cited, dropped }
}

// Shaped like a live search_components result for "centered hero" on a free account.
const searchResult = {
  matched: { category: "hero", layout: "centered", label: "Hero · Centered" },
  notice: "Showing 2 of 119 hero components, the newest ones. The full archive is Pro: https://www.landingfolio.com/pricing",
  upgrade_url: "https://www.landingfolio.com/pricing",
  results: [
    { id: "acme:0123456789abcdef01234567", image: "https://landingfoliocom.imgix.net/components/1-acme-0.jpg?q=75&auto=format", category: "hero", title: "Acme: light centered hero", source: "https://www.landingfolio.com/inspiration/post/acme" },
    { id: "beta:89abcdef0123456789abcdef", image: "https://landingfoliocom.imgix.net/components/2-beta-0.jpg?q=75&auto=format", category: "hero", title: "Beta: light centered hero", source: "https://www.landingfolio.com/inspiration/post/beta" },
  ],
}

test("every example matches the live read-tool input schema", () => {
  assert.deepEqual(new Set(examples.map(example => example.tool)), new Set(Object.keys(inputs)))
  for (const { tool, input } of examples) v.parse(inputs[tool as keyof typeof inputs], input)
  for (const { input } of examples) assert.ok(!("collection" in input), "examples read the library, not the user's collection")
})

test("returned references keep their id, title, screenshot and Landingfolio source", () => {
  const { cited, dropped } = references(searchResult)
  assert.equal(dropped, 0)
  assert.deepEqual(cited.map(ref => ref.id), ["acme:0123456789abcdef01234567", "beta:89abcdef0123456789abcdef"])
  for (const ref of cited) assert.match(ref.source as string, /^https:\/\/www\.landingfolio\.com\/inspiration\/post\//)
  assert.match(skill, /landingfoliocom\.imgix\.net/)
  assert.ok(skill.includes("`https://www.landingfolio.com/inspiration/post/<slug>`"))
  assert.match(skill, /Never make up a title, URL or description/)
})

test("results without provenance are dropped, not cited", () => {
  const [good] = searchResult.results
  const { cited, dropped } = references({ results: [
    good!,
    { ...good, source: undefined },
    { ...good, image: "https://cdn.example.com/acme.jpg" },
    { ...good, source: "https://www.landingfolio.com.example.com/inspiration/post/acme" },
    { ...good, image: "http://landingfoliocom.imgix.net/components/1-acme-0.jpg" },
  ] })
  assert.equal(cited.length, 1)
  assert.equal(dropped, 4)
  assert.match(skill, /Drop any other result and say so/)
})

test("full-page citations keep the page source and valid screenshot tiles in order without component fields", () => {
  function pageReference(pageSource: unknown, screenshotTiles: unknown[], originalLink?: string) {
    const source = pageSource ?? originalLink
    const screenshots = screenshotTiles.filter(verifiedScreenshot)
    return verifiedSource(source) && new URL(source).pathname === "/inspiration/post/example-page" && screenshots.length
      ? { source, screenshots }
      : null
  }

  const source = "https://www.landingfolio.com/inspiration/post/example-page"
  const top = "https://landingfoliocom.imgix.net/screenshots/example-top.jpg"
  const bottom = "https://landingfoliocom.imgix.net/screenshots/example-bottom.jpg"
  assert.deepEqual(pageReference(source, [top, "https://unverified.example/middle.jpg", bottom]), { source, screenshots: [top, bottom] })
  assert.deepEqual(pageReference(undefined, [top], source), { source, screenshots: [top] })
  assert.equal(pageReference(undefined, [top, bottom]), null)
  assert.equal(pageReference("https://www.landingfolio.com/inspiration/post/other-page", [top], source), null)
  assert.equal(pageReference(source, ["http://landingfoliocom.imgix.net/screenshots/example-top.jpg"]), null)

  const pageRule = skill.match(/^For `get_inspiration_page`,.*$/m)?.[0] ?? ""
  assert.match(pageRule, /page-level source/)
  assert.match(pageRule, /for the requested slug/)
  assert.match(pageRule, /If the response omits the page link, use the original Landingfolio post link/)
  assert.match(pageRule, /screenshot tiles in the order returned/)
  assert.match(pageRule, /HTTPS.*landingfoliocom\.imgix\.net/)
  assert.match(pageRule, /Skip invalid tiles and say so/)
  assert.match(pageRule, /Do not require a component `id` or `image`/)
  assert.match(pageRule, /If the page source is missing or invalid, or no valid tiles remain, do not cite the page/)
})

test("a missing result is reported, never filled from elsewhere", () => {
  assert.deepEqual(references({ results: [] }), { cited: [], dropped: 0 })
  assert.deepEqual(references({}), { cited: [], dropped: 0 })
  assert.match(skill, /Nothing in the library matches/)
  assert.match(skill, /None of those component ids resolved/)
  assert.match(skill, /Report that no reference was found/)
  assert.match(skill, /Do not substitute results from another source or from memory/)
})

test("the skill stays read-only, keeps the token in the client and respects account limits", () => {
  for (const tool of READ_TOOLS) assert.ok(skill.includes("`" + tool + "`"), tool)
  assert.ok(skill.includes(`Do not call ${WRITE_TOOLS.map(tool => "`" + tool + "`").join(" or ")}.`))
  for (const { tool } of examples) assert.ok(READ_TOOLS.includes(tool), tool)
  assert.doesNotMatch(skill, /follow .*next_steps|quote the error/i)
  assert.match(skill, /Never ask for the token, put it in a URL, or save it in the workspace/)
  assert.doesNotMatch(skill, /Bearer|YOUR_LANDINGFOLIO_TOKEN/)
  assert.match(skill, /unless the user asks for their own collection in this conversation/)
  assert.match(skill, /Do not page past the last result or try to reach the rest another way/)
  assert.match(skill, /On a 401 or 403, stop and report it/)
  assert.match(skill, /do not download, re-host or commit them/)
})
