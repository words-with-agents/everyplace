import assert from "node:assert/strict"
import { test } from "node:test"
import * as vue from "vue"
import * as serviceUtils from "../app/utils/services.ts"
import { serviceTier, serviceUrl, visibleValue } from "../app/utils/services.ts"
import { component, render } from "./vue-sfc.ts"

const modules = { "~/utils/services": serviceUtils }
const Account = component("../services/Account.vue", {}, modules)
const page = async (file: string, props: object, data: unknown, error?: unknown) => {
  const globals = { useFetch: async () => ({ data: vue.ref(data), error: vue.ref(error) }), useMounted: () => vue.ref(true) }
  const html = await render({ render: () => vue.h(component("../services/" + file, globals, modules) as vue.Component, props) }, {
    ServicesAccount: Account, ServicesMissing: component("../services/Missing.vue", {}, modules),
  })
  return html.replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")
}
const approval = { tool: "add_note", input: { title: "Milk", count: "2", tags: ["shop"] }, status: "waiting", service: { name: "notes.example", account: "ana@work.test" } }

test("the person sees the service, the account and exactly what it sends before they approve", async () => {
  const text = await page("Approval.vue", { id: "1" }, approval)
  for (const part of ["notes.example", "ana@work.test", "add_note", "title Milk", "count &quot;2&quot;", "shop"]) assert.ok(text.includes(part), `${part} in ${text}`)
})

test("the page says so when a service does not tell which account it is", async () => {
  const text = await page("Approval.vue", { id: "1" }, { ...approval, service: { name: "notes.example", account: null } })
  assert.ok(text.includes("This service did not say which account you signed in to."), text)
})

test("the page of a service shows what the assistant can ask for, and what ran", async () => {
  const text = await page("Details.vue", { id: "sv_1" }, {
    ...approval.service, id: "sv_1", url: "https://notes.example/mcp", connected: false, activity: [{ tool: "find_notes", at: 0, outcome: "succeeded" }],
    tools: [{ name: "find_notes", description: "Find notes", reads: true, allowed: true }, { name: "add_note", description: "", reads: false }],
  })
  for (const part of ["Your sign-in to this service ended", "find_notes Allowed", "add_note Asks you every time", "find_notes Done"]) assert.ok(text.includes(part), `${part} in ${text}`)
})

test("somebody who just signed in to a service decides once what their assistant can look up", async () => {
  const service = { ...approval.service, id: "sv_1", url: "https://notes.example/mcp", connected: true, activity: [] }
  const find = { name: "find_notes", description: "", reads: true, hash: "1" }, add = { name: "add_note", description: "", reads: false, hash: "2" }
  const offer = "Let your assistant look things up here?"
  assert.ok((await page("Details.vue", { id: "sv_1" }, { ...service, tools: [find, add] })).includes(offer))
  for (const other of [{ tools: [add] }, { tools: [{ ...find, allowed: true }, add] }, { tools: [find], connected: false }])
    assert.ok(!(await page("Details.vue", { id: "sv_1" }, { ...service, ...other })).includes(offer), JSON.stringify(other))
})

test("after they allow it, the page shows what the service offers now", async () => {
  type Page = { service: vue.Ref<{ tools: object[] }>; saved: vue.Ref<boolean>; failure: vue.Ref<string>; allow: () => Promise<void> }
  const find = { name: "find_notes", description: "", reads: true, hash: "1" }, list = { ...find, name: "list_notes", hash: "3" }
  const press = async (tools: object[]) => {
    const posts: unknown[] = []
    const globals = {
      useFetch: async () => ({ data: vue.ref({ ...approval.service, id: "sv_1", url: "https://notes.example/mcp", connected: true, activity: [], tools: [find, list] }), error: vue.ref() }), useMounted: () => vue.ref(true),
      $fetch: async (_path: string, { body }: { body: unknown }) => { posts.push(body); return { tools } },
    }
    const Details = component("../services/Details.vue", globals, modules, false) as { setup: (props: object, context: object) => Promise<Page> }
    let page!: Page
    await render({ render: () => vue.h({ props: ["id"], async setup(props: object, context: object) { page = await Details.setup(props, context); return () => null } }, { id: "sv_1" }) })
    page.saved.value = true // A previous decision succeeded before this one.
    await page.allow()
    return { posts, tools: page.service.value.tools, saved: page.saved.value, failure: page.failure.value }
  }
  const allowed = [{ ...find, allowed: true }]
  assert.deepEqual(await press(allowed), { posts: [{ allow: [{ name: "find_notes", hash: "1" }, { name: "list_notes", hash: "3" }] }], tools: allowed, saved: true, failure: "" })
  const gone = await press([])
  assert.deepEqual([gone.tools, gone.saved], [[], false])
  assert.match(gone.failure, /doesn’t offer any of these now.*No new tools were allowed.*refreshed/)
})

test("the page of a request that is not theirs tells a person nothing about it", async () => {
  assert.match(await page("Approval.vue", { id: "1" }, null, { statusCode: 404 }), /another Everyplace account.*nothing was sent/)
})

test("a value shows characters that a person could not see, and the difference between text and a number", () => {
  assert.equal(visibleValue("Two\nlines"), "Two\nlines")
  assert.equal(visibleValue("a‮b​"), "a\\u{202e}b\\u{200b}")
  assert.equal(visibleValue("a\\u{200b}"), "a\\u{5c}u{200b}", "the spelling itself does not pass for the character")
  assert.deepEqual([visibleValue("a‍b"), visibleValue("aㅤ"), visibleValue("👩‍💻 ❤️")], ["a\\u{200d}b", "a\\u{3164}", "👩‍💻 ❤️"])
  assert.deepEqual([visibleValue("2"), visibleValue(2), visibleValue(""), visibleValue(" x"), visibleValue(null)], ['"2"', "2", '""', '" x"', "null"])
})

test("no service is called verified, and an address needs https", () => {
  assert.equal(serviceTier("https://notes.example/mcp").label, "Any address")
  assert.equal(serviceTier("https://mcp.notion.com/mcp").label, "In the catalog")
  assert.equal(serviceUrl(" https://notes.example/mcp ")?.host, "notes.example")
  assert.deepEqual([serviceUrl("notes.example"), serviceUrl("javascript:alert(1)"), serviceUrl("http://notes.example")], [undefined, undefined, undefined])
})

test("the connection preview rejects addresses with credentials, queries or fragments", () => {
  for (const address of ["https://user:secret@example.org", "https://user@example.org", "https://example.org/?token=secret", "https://example.org/#secret", "https://example.org/" + "a".repeat(481)])
    assert.equal(serviceUrl(address), undefined)
})

test("the initial services document protects approvals even before sign-in", async () => {
  Object.assign(globalThis, { defineNuxtConfig: (config: unknown) => config })
  const { default: config } = await import("../nuxt.config.ts") as { default: { routeRules: Record<string, { headers?: Record<string, string> }> } }
  const headers = config.routeRules["/services"]?.headers
  assert.equal(headers?.["x-frame-options"], "DENY")
  assert.equal(headers?.["referrer-policy"], "no-referrer")
})

test("submitting a rejected address leaves the browser on the form", () => {
  const visits: string[] = []
  const location = { assign: (url: string) => visits.push(url) }
  const Address = component("../services/Address.vue", { location }, modules, false) as {
    setup: (props: { address: string }, context: { expose: () => void }) => { value: vue.Ref<string>; preview: () => void }
  }
  const form = Address.setup({ address: "" }, { expose() {} })
  form.value.value = "https://notes.example/?token=secret"
  form.preview()
  assert.deepEqual(visits, [])
  form.value.value = "https://notes.example/mcp"
  form.preview()
  assert.deepEqual(visits, ["/services?connect=https%3A%2F%2Fnotes.example%2Fmcp"])
})
