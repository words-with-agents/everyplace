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

test("the page of a request that is not theirs tells a person nothing about it", async () => {
  assert.match(await page("Approval.vue", { id: "1" }, null, { statusCode: 404, data: { message: "No request with that id." } }), /another Everyplace account/)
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
