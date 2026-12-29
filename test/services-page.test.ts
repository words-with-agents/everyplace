import assert from "node:assert/strict"
import { test } from "node:test"
import * as vue from "vue"
import * as serviceUtils from "../app/utils/services.ts"
import { serviceTier, serviceUrl, visibleValue } from "../app/utils/services.ts"
import * as consentAccess from "../app/utils/consent-access.ts"
import * as serviceScope from "../shared/service-scope.ts"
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
  assert.match(await page("Approval.vue", { id: "1" }, null, { statusCode: 404 }), /another Everyplace account.*nothing was sent/)
})

/** The page where the person lets a client in, and what their click sends. */
function consent(services: boolean, scope: string, setup: (page: Record<string, vue.Ref>) => void = () => {}) {
  const sent: object[] = []
  const globals = {
    useAuthClient: () => ({ oauth2: { consent: async (answer: object) => { sent.push(answer); return { data: { url: "https://agent.example/cb" } } } } }),
    useRequestURL: () => new URL(`https://everyplace.test/oauth?${new URLSearchParams({ client_id: "client-1", redirect_uri: "https://agent.example/cb", sig: "x", scope })}`),
    useFetch: async () => ({ data: vue.ref({ workspaces: [] }), status: vue.ref("success"), refresh() {} }), useMounted: () => vue.ref(true),
  }
  const load = (inline: boolean) => component("../account/AgentConsent.vue", globals, { "~/utils/consent-access": consentAccess, "#shared/service-scope": serviceScope }, inline) as { setup: (props: object, context: object) => Promise<Record<string, vue.Ref> & { answer: (accept: boolean) => Promise<void> }> }
  const props = { email: "ana@people.test", services }
  return {
    text: async () => (await render({ render: () => vue.h(vue.Suspense, null, { default: () => vue.h(load(true) as unknown as vue.Component, props) }) })).replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
    async allow() {
      await render({ async setup() {
        const page = await load(false).setup(props, { expose() {} })
        setup(page)
        await page.answer(true)
        return () => null
      } })
      return sent
    },
  }
}

test("a person decides whether their assistant may ask for changes", async () => {
  const scope = "openid services:write"
  assert.match(await consent(true, scope).text(), /ask me before each change.*Only read\. I send any change myself/)
  assert.match(await consent(true, scope).text(), /unless you enable agent access in a profile later.*now or later/)
  assert.deepEqual(await consent(true, scope).allow(), [{ accept: true }])
  assert.deepEqual(await consent(true, scope, page => { page.onlyRead!.value = true }).allow(), [{ accept: true, scope: "openid" }])
  assert.match(await consent(true, "openid").text(), /It can only read your online services\. You send any change yourself\./)
})

test("a write-only request cannot submit an empty scope", async () => {
  const request = consent(true, "services:write", page => { page.onlyRead!.value = true })
  assert.match(await request.text(), /include a basic permission/)
  assert.deepEqual(await request.allow(), [])
  assert.deepEqual(await consent(true, "services:write").allow(), [{ accept: true }])
})

test("while the switch is off, the page that lets an agent in is the same as before", async () => {
  const text = await consent(false, "openid services:write").text()
  for (const part of ["Connect an agent to Everyplace", "Client ID client-1", "What this agent can access", "Set up Personal"]) assert.ok(text.includes(part), `${part} in ${text}`)
  assert.ok(!text.includes("online services"))
  assert.deepEqual(await consent(false, "openid services:write").allow(), [], "it still needs a profile")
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
