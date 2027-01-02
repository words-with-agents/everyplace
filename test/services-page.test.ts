import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { test } from "node:test"
import * as vue from "vue"
import * as serviceDraft from "../app/utils/service-draft.ts"
import { signInTarget } from "../shared/workspace-routes.ts"
import * as serviceUtils from "../app/utils/services.ts"
import { serviceTier, serviceUrl, visibleValue } from "../app/utils/services.ts"
import * as consentAccess from "../app/utils/consent-access.ts"
import { authErrorText } from "../app/composables/useSession.ts"
import * as recentPasskey from "../shared/recent-passkey.ts"
import * as serviceScope from "../shared/service-scope.ts"
import { component, render } from "./vue-sfc.ts"

// What Nuxt gives the composable without an import.
Object.assign(globalThis, { ref: vue.ref, useAuthClient: () => ({}), passkeyDeviceName: () => "Passkey on Linux" })
const { useDecision } = await import("../app/composables/useDecision.ts")
const modules = { "~/utils/services": serviceUtils, "#shared/service-scope": serviceScope }
const Account = component("../services/Account.vue", {}, modules)
const page = async (file: string, props: object, data: unknown, error?: unknown) => {
  const globals = { useFetch: async () => ({ data: vue.ref(data), error: vue.ref(error) }), useMounted: () => vue.ref(true), useDecision }
  const html = await render({ render: () => vue.h(component("../services/" + file, globals, modules) as vue.Component, props) }, {
    ServicesAccount: Account, ServicesMissing: component("../services/Missing.vue", {}, modules), ServicesInput: component("../services/Input.vue", {}, modules),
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
      useFetch: async () => ({ data: vue.ref({ ...approval.service, id: "sv_1", url: "https://notes.example/mcp", connected: true, activity: [], tools: [find, list] }), error: vue.ref() }), useMounted: () => vue.ref(true), useDecision,
    }
    Object.assign(globalThis, { $fetch: async (_path: string, { body }: { body: unknown }) => { posts.push(body); return { tools } } })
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

test("a click on Approve asks for the passkey when the server wants it, and then approves", async () => {
  type Page = { approval: vue.Ref<{ status: string }>; failure: vue.Ref<string>; approveLabel: vue.Ref<string>; answer: (approve: boolean) => Promise<void> }
  const open = async (wanted?: "check" | "add", problem?: { code: string; message?: string }) => {
    const did: string[] = []
    const prompt = (what: string) => async () => {
      did.push(what)
      if (problem) return { error: problem }
      wanted = undefined
    }
    Object.assign(globalThis, {
      useAuthClient: () => ({ signIn: { passkey: prompt("use passkey") }, passkey: { addPasskey: prompt("add passkey") } }),
      $fetch: async () => {
        did.push("send")
        if (wanted) throw Object.assign(new Error(), { data: { message: "Use a passkey first.", data: { passkey: wanted } } })
        return { status: "done" }
      },
    })
    const globals = { useFetch: async () => ({ data: vue.ref({ ...approval }), error: vue.ref() }), useMounted: () => vue.ref(true), useDecision }
    const Approval = component("../services/Approval.vue", globals, modules, false) as { setup: (props: object, context: object) => Promise<Page> }
    let page!: Page
    await render({ async setup() { page = await Approval.setup({ id: "1" }, { expose() {} }); return () => null } })
    const click = async () => {
      await page.answer(true)
      return [did.splice(0), page.approval.value.status, page.failure.value, page.approveLabel.value]
    }
    return { click }
  }
  assert.deepEqual(await (await open()).click(), [["send"], "done", "", "Approve once"])
  assert.deepEqual(await (await open("check")).click(), [["send", "use passkey", "send"], "done", "", "Approve once"])
  assert.deepEqual(await (await open("check", { code: "AUTH_CANCELLED" })).click(), [["send", "use passkey"], "waiting", "Use a passkey first.", "Approve once"])
  const other = { code: "PASSKEY_OF_ANOTHER_ACCOUNT", message: "This passkey belongs to another account." }
  assert.deepEqual(await (await open("check", other)).click(), [["send", "use passkey"], "waiting", other.message, "Approve once"])
  const busy = { code: "TOO_MANY_REQUESTS", message: "Too many requests. Please try again later." }
  assert.deepEqual(await (await open("check", busy)).click(), [["send", "use passkey"], "waiting", busy.message, "Approve once"])
  const first = await open("add")
  assert.deepEqual(await first.click(), [["send"], "waiting", "Use a passkey first.", "Add a passkey and approve"])
  assert.deepEqual(await first.click(), [["send", "add passkey", "send"], "done", "", "Approve once"])
})

test("the page that adds a computer asks for the passkey when the server wants it, and explains the first one before it", async () => {
  type Page = { workspaceId: vue.Ref<string>; finished: vue.Ref<string | undefined>; problem: vue.Ref<string>; approve: () => Promise<void> }
  const click = async (wanted: "check" | "add", clicks = 1) => {
    const did: string[] = [], prompt = (what: string) => async () => { did.push(what); wanted = undefined! }
    Object.assign(globalThis, {
      useAuthClient: () => ({ signIn: { passkey: prompt("use passkey") }, passkey: { addPasskey: prompt("add passkey") } }),
      $fetch: async () => {
        did.push("send")
        if (wanted) throw Object.assign(new Error(), { data: { message: "Use a passkey first.", data: { passkey: wanted } } })
      },
    })
    const globals = { useFetch: async () => ({ data: vue.ref({ workspaces: [{ id: "ws_1", name: "Work" }] }), error: vue.ref(), refresh() {} }), useMounted: () => vue.ref(true), useRequestURL: () => new URL("https://everyplace.test/device"), watchEffect: vue.watchEffect, useDecision, problemText: serviceUtils.problemText }
    const Device = component("../account/DeviceApproval.vue", globals, { "../../../shared/device-pairing": {} }, false) as { setup: (props: object, context: object) => Promise<Page> }
    const problems: string[] = []
    let page!: Page
    await render({ async setup() { page = await Device.setup({ email: "ana@people.test" }, { expose() {} }); return () => null } })
    page.workspaceId.value = "ws_1"
    while (clicks--) { await page.approve(); problems.push(page.problem.value) }
    return [did, problems, page.finished.value]
  }
  assert.deepEqual(await click("check"), [["send", "use passkey", "send"], [""], "approved"])
  assert.deepEqual(await click("add", 2), [["send", "send", "add passkey", "send"], ["Use a passkey first.", ""], "approved"])
})

test("the page of a request that is not theirs tells a person nothing about it", async () => {
  assert.match(await page("Approval.vue", { id: "1" }, null, { statusCode: 404 }), /another Everyplace account.*nothing was sent/)
})

/** The page where the person lets a client in, and what their click sends. */
function consent(services: boolean, scope: string, setup: (page: Record<string, vue.Ref>) => void = () => {}, wanted?: "check" | "add", workspaces: object[] = []) {
  const listed = vue.ref(structuredClone({ workspaces }))
  const sent: object[] = []
  const use = (what: string) => async () => { sent.push({ passkey: what }); wanted = undefined }
  const passkeys = { signIn: { passkey: use("used") }, passkey: { addPasskey: use("made") } }
  const globals = {
    useAuthClient: () => ({ oauth2: { consent: async (answer: object) => {
      sent.push(answer)
      return wanted ? { data: null, error: { status: 403, message: "Use a passkey first.", passkey: wanted } } : { data: { url: "https://agent.example/cb" } }
    } } }),
    useRequestURL: () => new URL(`https://everyplace.test/oauth?${new URLSearchParams({ client_id: "client-1", redirect_uri: "https://agent.example/cb", sig: "x", scope })}`),
    useFetch: async () => ({ data: listed, status: vue.ref("success"), async refresh() { listed.value = structuredClone({ workspaces }) } }), useMounted: () => vue.ref(true), useDecision,
  }
  const load = (inline: boolean) => component("../account/AgentConsent.vue", globals, { "~/utils/consent-access": consentAccess, "#shared/service-scope": serviceScope, "~/utils/services": serviceUtils, "@better-auth/passkey/client": { passkeyClient() {} }, "vite-hub/auth/vue": { createAuthClient: () => passkeys } }, inline) as { setup: (props: object, context: object) => Promise<Record<string, vue.Ref> & { answer: (accept: boolean) => Promise<void> }> }
  const props = { email: "ana@people.test", services }
  return {
    text: async () => (await render({ render: () => vue.h(vue.Suspense, null, { default: () => vue.h(load(true) as unknown as vue.Component, props) }) })).replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
    async allow(clicks = 1) {
      await render({ async setup() {
        const page = await load(false).setup(props, { expose() {} })
        setup(page)
        while (clicks--) await page.answer(true)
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

test("the page that lets an assistant in asks for the passkey, and explains the first one before it", async () => {
  const scope = "openid services:write", asked: string[] = []
  const see = (page: Record<string, vue.Ref>) => { vue.watch(page.passkeyFirst!, text => { if (text) asked.push(text) }, { flush: "sync" }) }
  assert.deepEqual(await consent(true, scope, see, "check").allow(), [{ accept: true }, { passkey: "used" }, { accept: true }])
  assert.deepEqual(asked, [])
  assert.deepEqual(await consent(true, scope, see, "add").allow(2), [{ accept: true }, { accept: true }, { passkey: "made" }, { accept: true }])
  assert.deepEqual(asked.splice(0), ["Use a passkey first. Nothing happened yet."])

  const workspaces = [{ id: "ws_1", name: "Personal", access: "off" }], saved: unknown[] = []
  Object.assign(globalThis, { $fetch: async (path: string, { body }: { body: unknown }) => { saved.push([path, body]) } })
  await consent(true, scope, page => { see(page); page.choices!.value = { ws_1: "read" } }, "add", workspaces).allow()
  assert.deepEqual([saved, asked], [[["/api/workspaces/ws_1/access", { access: "read" }]], ["Use a passkey first. Your assistant is not connected yet, but the profile access you chose is already saved."]])
})

test("a person who takes back a profile choice after a refused passkey gets what the page shows", async () => {
  const workspaces = [{ id: "ws_1", name: "Personal", access: "off" }]
  Object.assign(globalThis, { $fetch: async (_path: string, { body }: { body: { access: string } }) => { workspaces[0]!.access = body.access } })
  await consent(true, "openid services:write", page => {
    page.choices!.value = { ws_1: "publish" }
    vue.watch(page.passkeyFirst!, text => { if (text) page.choices!.value = { ws_1: "off" } }, { flush: "sync" })
  }, "add", workspaces).allow(2)
  assert.equal(workspaces[0]!.access, "off")
})

test("the page that lets an assistant in says which button saves the choices", async () => {
  const workspaces = [{ id: "ws_1", name: "Personal", access: "off" }]
  assert.match(await consent(true, "openid", undefined, undefined, workspaces).text(), /save when you click Connect\./)
  assert.match(await consent(false, "openid", undefined, undefined, workspaces).text(), /save when you click Allow access\./)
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

/** A tab that is on this page of Everyplace. */
function tab(path: string) {
  const kept = new Map<string, string>()
  const go = (path: string) => Object.assign(globalThis, { location: new URL(path, "https://everyplace.test") })
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key) } })
  Object.assign(globalThis, { history: { state: null, replaceState: (_state: null, _title: string, path: string) => go(path) } })
  go(path)
  return { go, kept, path: () => location.href.slice(location.origin.length) }
}
const draft = "#%7B%22title%22%3A%22Milk%22%7D", draftPage = "/services?service=sv_1&draft=add_note"

test("the page of a draft shows it and asks for nothing until the person continues", async () => {
  type Page = { input: vue.Ref<unknown>; look: vue.Ref<boolean>; failure: vue.Ref<string>; read: () => void; send: () => Promise<void> }
  const visit = async (hash: string, answer = () => ({ approval: "ap 1" })) => {
    const at = tab(draftPage + hash), posts: [string, unknown][] = [], reads: string[] = []
    const globals = {
      useFetch: async (path: string) => { reads.push(path); return { data: vue.ref({ ...approval.service, tools: [{ name: "add_note", description: "", reads: false }] }), error: vue.ref() } },
      $fetch: async (path: string, { body }: { body: unknown }) => { posts.push([path, body]); return answer() },
    }
    const Draft = component("../services/Draft.vue", globals, { ...modules, "~/utils/service-draft": serviceDraft }, false) as { setup: (props: object, context: object) => Promise<Page> }
    let page!: Page
    await render({ async setup() { page = await Draft.setup({ service: "sv_1", name: "add_note" }, { expose() {} }); return () => null } })
    page.read()
    return { at, posts, reads, page }
  }
  const { at, posts, reads, page } = await visit(draft)
  assert.deepEqual([page.input.value, posts, reads], [{ title: "Milk" }, [], ["/api/services/sv_1"]])
  await page.send()
  assert.deepEqual([posts, at.path()], [[["/api/services/sv_1/approvals", { tool: "add_note", input: { title: "Milk" } }]], "/services?approval=ap%201"])
  for (const hash of ["", "#%7B%22title", "#%5B1%5D", "#%"]) assert.equal((await visit(hash)).page.input.value, null, hash)

  const changed = await visit(draft, () => { throw Object.assign(new Error(), { statusCode: 409 }) })
  await changed.page.send()
  assert.deepEqual([changed.page.look.value, changed.page.failure.value], [true, ""], "the person looks at a new or changed tool first")
})

test("a draft is still there after the person signs in with GitHub or Google, once", async () => {
  const at = tab(draftPage + draft)
  const start = async () => {
    const asked: { callbackURL: string }[] = []
    const globals = { useAuthClient: () => ({ signIn: { social: async (input: { callbackURL: string }) => { asked.push(input) } } }), useRequestURL: () => new URL(location.href), useMounted: () => vue.ref(true), authErrorText: () => "" }
    const SignIn = component("../account/SignIn.vue", globals, { "../../../shared/workspace-routes": { signInTarget }, "../../../shared/origin": {}, "~/utils/service-draft": serviceDraft }, false) as { setup: (props: object, context: object) => { withProvider: (provider: string) => Promise<void> } }
    let page!: ReturnType<typeof SignIn.setup>
    await render({ setup() { page = SignIn.setup({}, { expose() {}, emit() {} }); return () => null } })
    await page.withProvider("github")
    return asked[0]!.callbackURL
  }
  await start()
  at.go(draftPage + "&auth_error=1&error=access_denied") // The first try failed, and what comes after the # is gone.
  assert.equal(await start(), draftPage)
  at.go(draftPage)
  assert.deepEqual(serviceDraft.takeDraft(), { title: "Milk" })
  assert.deepEqual([at.path(), at.kept.size], [draftPage + draft, 0], "reloading shows it again, and nothing stays kept")
  at.go(draftPage)
  assert.equal(serviceDraft.takeDraft(), null)

  at.go(draftPage + draft)
  await start()
  at.go("/services?service=sv_1&draft=other")
  assert.deepEqual([serviceDraft.takeDraft(), at.kept.size], [null, 0], "it is not the draft of another link")
})

test("renaming a passkey asks for it and then renames, and says so when the person closes the question", async () => {
  type Page = { saveRename: (id: string, name: string) => Promise<void> }
  const rename = async (check: object) => {
    const names: string[] = [], needed = { error: { code: recentPasskey.PASSKEY_CHECK_NEEDED, message: "Confirm this first." } }
    let checked = false, reads = 0
    const signIn = { passkey: async () => { checked = !("error" in check); return check } }
    const passkey = { updatePasskey: async ({ name }: { name: string }) => checked ? (names.push(name), { data: {} }) : needed }
    const globals = {
      useAuthClient: () => ({ signIn, passkey }), useToast: () => ({ add() {} }), useColorMode: () => ({}), authErrorText,
      useAsyncData: () => ({ data: vue.ref(), pending: vue.ref(false), refresh: async () => { reads++ } }),
    }
    const Settings = component("../account/Settings.vue", globals, { "../../../shared/recent-passkey": recentPasskey }, false) as { props: object; setup: (props: object, context: object) => Page }
    let page!: Page
    await render({ render: () => vue.h({ props: Settings.props, setup(props: object, context: object) { page = Settings.setup(props, context); return () => null } }, { user: { id: "1" } }) })
    const failure = await page.saveRename("pk_1", "Work laptop").then(() => "", (cause: Error) => cause.message)
    return { names, reads, failure }
  }
  assert.deepEqual(await rename({ data: {} }), { names: ["Work laptop"], reads: 1, failure: "" })
  assert.deepEqual(await rename({ error: { code: "AUTH_CANCELLED", message: "Auth cancelled" } }), { names: [], reads: 0, failure: "Confirm this first." })
})

test("no service is called verified, and an address needs https", () => {
  assert.equal(serviceTier("https://notes.example/mcp").label, "Any address")
  assert.equal(serviceTier("https://mcp.notion.com/mcp").label, "In the catalog")
  assert.equal(serviceUrl(" https://notes.example/mcp ")?.host, "notes.example")
  assert.deepEqual([serviceUrl("notes.example"), serviceUrl("javascript:alert(1)"), serviceUrl("http://notes.example")], [undefined, undefined, undefined])
})

test("a link that names a service of the catalog opens the same page as its address", async () => {
  const connect = (address: string) => page("Connect.vue", { address, problem: null }, null)
  for (const address of ["Notion", " notion ", "https://mcp.notion.com/mcp"]) assert.match(await connect(address), /Connect mcp\.notion\.com\?/, address)
  assert.match(await connect("https://notes.example/team tasks"), /team%20tasks/)
  for (const address of ["", "my accountant", "Notion clone", "https://notes.example/team tasks?secret=1", "Notion https://notes.example/mcp"]) assert.match(await connect(address), /Connect a service/, address)
})

test("submission keeps a valid address even when encoding expands it past the limit", () => {
  const address = "https://notes.example/" + "é".repeat(90)
  const connection = serviceUtils.serviceConnection(address)!
  assert.ok(connection.url.href.length > serviceUtils.serviceAddressLimit)
  assert.equal(connection.address, address)
  assert.equal(serviceUtils.serviceConnection("Notion")?.address, "https://mcp.notion.com/mcp")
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

test("while the switch is off, no page shows the text for assistants", () => {
  const source = (file: string) => readFileSync(new URL(`../app/${file}`, import.meta.url), "utf8")
  const uses = globSync("**/*.vue", { cwd: new URL("../app", import.meta.url) }).filter(file => /<(Lazy)?ServicesPrompt/.test(source(file))).sort()
  assert.deepEqual(uses, ["components/Workspace.vue", "components/services/List.vue"], "the second is part of the page that the switch hides")
  assert.match(source("components/Workspace.vue"), /<LazyServicesPrompt v-if="session\?\.services && /)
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
