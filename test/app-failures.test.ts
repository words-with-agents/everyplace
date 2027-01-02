import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { test, type TestContext } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import * as consentAccess from "../app/utils/consent-access.ts"
import * as serviceScope from "../shared/service-scope.ts"
import * as devicePairing from "../shared/device-pairing.ts"
import * as recentPasskey from "../shared/recent-passkey.ts"
import * as connectionUrl from "../shared/connection-url.ts"
import * as guidedSkill from "../app/utils/guided-skill.ts"
import * as workflows from "../app/utils/workflows.ts"
import * as skillSlug from "../shared/skill-slug.ts"
import * as itemRules from "../shared/item-rules.ts"
import * as readPreferences from "../shared/read-preference.ts"
import * as claudeFallback from "../packages/teleproxy/src/claude-fallback.ts"
import * as entryRoute from "../app/utils/entry-route.ts"
import * as linkEmbed from "../shared/link-embed.ts"
import * as valibot from "valibot"
import * as teleproxy from "../shared/teleproxy.ts"
import * as aiPlugins from "../packages/ai-plugins/src/index.ts"
import { decodeCatalogSnapshot } from "../app/utils/connection-catalog.ts"
import * as connectionMigration from "../app/utils/connection-migration.ts"
import { getPasskeyActions } from "@better-auth/passkey/client"
import { authErrorText } from "../app/composables/useSession.ts"
import { problemText } from "../app/utils/services.ts"
import { component, render } from "./vue-sfc.ts"

const loaded = (file: string, globals: object, modules: object, inline = true) =>
  Object.assign(component(file, { problemText, authErrorText, ...globals }, modules as never, inline) as object, { methods: { problemText } })
const strip = (html: string) => html.replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/\s+/g, " ")
const show = async (Page: unknown, props = {}, components = {}) => strip(await render({ render: () => vue.h(vue.Suspense, null, { default: () => vue.h(Page as vue.Component, props) }) }, components))
const failure = (statusCode?: number, message?: string) => Object.assign(new Error(message ?? "fetch failed"), statusCode ? { statusCode, data: { message } } : {})
const { createFetch } = await import(createRequire(import.meta.resolve("nuxt")).resolve("ofetch")) as { createFetch: (options: object) => (url: string, options: object) => Promise<never> }
/** The error that `$fetch` throws for this answer, or for no answer at all. */
const requestError = (status?: number, body?: object): Promise<Error> => createFetch({ fetch: async () => {
  if (!status) throw new TypeError("Failed to fetch")
  return Response.json(body, { status })
} })("https://everyplace.test/api", { retry: 0 }).then(() => assert.fail("the request should fail"), (error: Error) => error)
const signedOut = { status: 401, statusText: "Unauthorized", message: "Unauthorized.", data: { code: "SIGNED_OUT" } }
const unreachable = "Everyplace can’t be reached. Check your connection and try again."
const causes = [
  ["an expired sign-in", await requestError(401, signedOut), "You’re signed out. Reload the page and sign in again."],
  ["no connection", await requestError(), unreachable],
  ["an answer without a message", await requestError(500, { error: true, status: 500, unhandled: true }), "That didn’t work. Try again."],
] as const
type Bindings = Record<string, vue.Ref<unknown> & ((...args: never[]) => Promise<unknown>)>
async function setup(file: string, globals: object, modules: object, props: object) {
  const Page = loaded(file, globals, modules, false) as { props?: object, setup: (props: object, context: object) => Promise<Bindings> }
  let page!: Bindings
  await render({ render: () => vue.h({ props: Page.props, async setup(own: object) { page = await Page.setup(own, { expose() {}, emit() {} }); return () => null } } as never, props) })
  return page
}
/** Clicks the button named `label` and returns the text that the page shows after it. */
async function click(Page: unknown, props: object, label: string) {
  let content: unknown
  let press!: () => Promise<void>
  const page = Page as { setup: (props: object, context: object) => Promise<unknown> }
  await show({ ...page, async setup(own: object, context: object) { return content = await page.setup(own, context) } }, props, { UiButton: { inheritAttrs: false, render(this: vue.ComponentPublicInstance) {
    if (this.$attrs.label === label) press = this.$attrs.onClick as typeof press
    return null
  } } })
  await press()
  return show({ ...page, setup: () => content }, props)
}

/** Sends what the person decides. The server asks for no passkey here. */
const decision = ($fetch: (url: string, options: object) => unknown = async () => {}) => () =>
  ({ confirmed: (run: () => unknown) => run(), send: (url: string, body: object) => $fetch(url, { method: "POST", body }), noPasskey: vue.ref(false) })
const deviceGlobals = (over: { $fetch?: () => Promise<unknown> } & Record<string, unknown>) => ({
  watchEffect: vue.watchEffect, useMounted: () => vue.ref(true), useRequestURL: () => new URL("https://everyplace.test/device?user_code=ABCDEFGH"),
  useAuthClient: () => ({ device: async () => ({ data: { status: "pending" }, error: null }) }),
  useFetch: async () => ({ data: vue.ref({ workspaces: [{ id: "ws", name: "Work" }] }), error: vue.ref(), status: vue.ref("success"), refresh() {} }),
  useDecision: decision(over.$fetch), ...over,
})
async function openDevice(over: object) {
  const page = loaded("../account/DeviceApproval.vue", deviceGlobals(over), { "../../../shared/device-pairing": devicePairing }, false) as { setup: (props: object, context: object) => Promise<object> }
  const opened = Promise.withResolvers<Record<string, unknown>>()
  const app = vue.createRenderer({ createComment: () => ({}), createElement: () => ({}), insert() {}, remove() {}, parentNode: () => ({}), nextSibling: () => null } as never)
    .createApp({ render: () => vue.h(vue.Suspense, null, { default: () => vue.h({ render: () => null, async setup(props: object, context: object) { const state = await page.setup(props, context); opened.resolve(vue.proxyRefs(state) as never); return {} } }) }) })
  app.mount({})
  const view = await opened.promise
  for (let i = 0; i < 20 && view.request === "checking"; i++) await new Promise(resolve => setTimeout(resolve, 5))
  return view
}

for (const [name, reply] of [["500", { data: null, error: { status: 500, message: "Server error" } }], ["429", { data: null, error: { status: 429, message: "Too many requests" } }]] as const)
  test(`a computer's approval page does not call a ${name} an expired link`, async () => {
    const view = await openDevice({ useAuthClient: () => ({ device: async () => reply }) })
    assert.equal(view.request, "failed")
  })
test("the approval page says that the profiles did not load instead of asking to set one up", async () => {
  const page = loaded("../account/DeviceApproval.vue", deviceGlobals({ useFetch: async () => ({ data: vue.ref(), error: vue.ref(failure(500, "Server error")), status: vue.ref("error"), refresh() {} }) }), { "../../../shared/device-pairing": devicePairing })
  assert.match(await show(page, { email: "a@b.c" }), /Couldn’t load your profiles/)
})
const consentModules = { "~/utils/consent-access": consentAccess, "#shared/service-scope": serviceScope, "@better-auth/passkey/client": { passkeyClient() {} }, "vite-hub/auth/vue": { createAuthClient() {} } }
const useDecision = decision()
test("consent cannot be resubmitted with stale profile access after a failed answer", async () => {
  let attempts = 0
  const page = await setup("../account/AgentConsent.vue", {
    useDecision, useAuthClient: () => ({ oauth2: { consent: async () => { attempts++; throw new TypeError("Failed to fetch") } } }),
    useRequestURL: () => new URL("https://everyplace.test/oauth?client_id=c&redirect_uri=https://agent.example&sig=x"),
    useFetch: async () => ({ data: vue.ref({ workspaces: [{ id: "ws", name: "Work", access: "read" }] }), status: vue.ref("success"), refresh() {} }),
    useMounted: () => vue.ref(true), $fetch: async () => ({}),
  }, consentModules, { email: "a@b.c" })
  page.choices!.value = { ws: "publish" }
  await page.answer!(true as never)
  page.choices!.value = { ws: "read" }
  await page.answer!(true as never)
  assert.equal(attempts, 1)
})

for (const status of [401, 429, 500, undefined])
  test(`the consent page does not call a ${status ?? "lost network"} an expired request`, async () => {
    const globals = {
      useDecision, useAuthClient: () => ({ oauth2: { consent: async () => { if (!status) throw new TypeError("Failed to fetch"); return { data: null, error: { status, message: "Something" } } } } }),
      useRequestURL: () => new URL(`https://everyplace.test/oauth?${new URLSearchParams({ client_id: "c", redirect_uri: "https://agent.example/cb", sig: "x", scope: "openid" })}`),
      useFetch: async () => ({ data: vue.ref({ workspaces: [{ id: "ws", name: "Work", access: "read" }] }), status: vue.ref("success"), refresh() {} }), useMounted: () => vue.ref(true),
    }
    assert.match(await click(loaded("../account/AgentConsent.vue", globals, consentModules), { email: "a@b.c" }, "Allow access"), /We couldn’t confirm your answer\. Review connected agents/)
  })

for (const [what, error, sentence] of causes) {
  test(`an approval that fails with ${what} says so`, async () => {
    const page = loaded("../account/DeviceApproval.vue", deviceGlobals({ $fetch: async () => { throw error } }), { "../../../shared/device-pairing": devicePairing })
    assert.ok((await click(page, { email: "a@b.c" }, "Approve")).includes(` ${sentence} `))
  })
  test(`an endpoint that did not load with ${what} says so`, async () => {
    // `useFetch` keeps the request's error as the cause, under a status of 500 when there was none.
    const wrapped = Object.assign(new Error(error.message, { cause: error }), { status: (error as { status?: number }).status ?? 500, data: (error as { data?: unknown }).data })
    const page = loaded("TeleproxyEndpoint.vue", { useFetch: () => ({ data: vue.ref(), status: vue.ref("error"), error: vue.ref(wrapped), refresh() {} }) }, { "../../../shared/teleproxy": teleproxy, valibot })
    assert.ok((await show(page, { workspaceId: "ws", machine: { id: "m", name: "M" } })).includes(`Couldn’t load the endpoint. ${sentence} `))
  })
}
const offline = async () => { throw new TypeError("Failed to fetch") }
test("denying a computer without a connection says so and gives the buttons back", async () => {
  const view = await openDevice({ useAuthClient: () => ({ device: Object.assign(async () => ({ data: { status: "pending" }, error: null }), { deny: offline }) }) })
  await (view.deny as () => Promise<void>)()
  assert.deepEqual([view.problem, view.pending, view.finished], [unreachable, false, undefined])
})

const settingsGlobals = (client: object, data: { value?: unknown }) => ({
  useAuthClient: () => client, useToast: () => ({ add() {} }), useColorMode: () => ({}),
  useAsyncData: (_key: string, read: () => Promise<unknown>) => { data.value = read; return { data: vue.ref(), pending: vue.ref(false), error: vue.ref(), refresh: async () => {} } },
})
test("sign-in methods that did not load are an error, not \"No passkeys yet\"", async () => {
  const failed = async () => ({ data: null, error: { status: 500, message: "Server error" } })
  const read: { value?: () => Promise<{ passkeys?: unknown[] }> } = {}
  await setup("../account/Settings.vue", settingsGlobals({ listAccounts: failed, passkey: { listUserPasskeys: failed }, oauth2: { getConsents: failed } }, read as never), { "../../../shared/recent-passkey": recentPasskey }, { user: { id: "1" } })
  await assert.rejects(read.value!())
})
for (const [action, argument] of [["addPasskey"], ["removePasskey", "pk_1"], ["connect", "github"], ["disconnect", "c_1"]] as const)
  test(`${action} in Settings without a connection says so and gives the button back`, async () => {
    const toasts: { title: string }[] = []
    const client = { passkey: { addPasskey: offline, deletePasskey: offline }, linkSocial: offline, oauth2: { deleteConsent: offline } }
    const page = await setup("../account/Settings.vue", { ...settingsGlobals(client, {}), passkeyDeviceName: () => "Mac", useToast: () => ({ add: (toast: never) => toasts.push(toast) }) }, { "../../../shared/recent-passkey": recentPasskey }, { user: { id: "1" } })
    await page[action]!(argument as never)
    assert.deepEqual([toasts.map(toast => toast.title), page.busy!.value], [[unreachable], null])
  })
/** The real passkey client in a browser whose prompt the person closes. */
const closedPrompt = (context: TestContext) => {
  const close = async () => { throw new DOMException("The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.", "NotAllowedError") }
  const before = ["navigator", "PublicKeyCredential"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { credentials: { create: close, get: close } } })
  Object.defineProperty(globalThis, "PublicKeyCredential", { configurable: true, value: class {} })
  context.after(() => { for (const [name, value] of before) Object.defineProperty(globalThis, name, value ?? { configurable: true, value: undefined }) })
  const options = { data: { challenge: "AAAA", user: { id: "AAAA" }, allowCredentials: [], excludeCredentials: [] } }
  return getPasskeyActions((async () => options) as never, { $listPasskeys: vue.ref(), $store: { notify() {} } } as never)
}
test("closing the passkey prompt says that no passkey was added, and signing in says nothing", async context => {
  const toasts: object[] = [], { signIn, passkey } = closedPrompt(context)
  const page = await setup("../account/Settings.vue", { ...settingsGlobals({ signIn, passkey }, {}), passkeyDeviceName: () => "Mac", useToast: () => ({ add: (toast: never) => toasts.push(toast) }) }, { "../../../shared/recent-passkey": recentPasskey }, { user: { id: "1" } })
  await page.addPasskey!()
  assert.deepEqual([toasts, page.busy!.value], [[{ title: "No passkey was added. Try again." }], null])
  assert.equal(authErrorText((await signIn.passkey())?.error as never, "That passkey didn't work."), null)
})
for (const [name, check, shown] of [
  ["a check the server refuses shows its reason", { error: { code: "TOO_MANY_REQUESTS", message: "Too many requests. Please try again later." } }, "Too many requests. Please try again later."],
  ["a check the person closes asks for the passkey again", { error: { code: "AUTH_CANCELLED", message: "Auth cancelled" } }, "Confirm this with one of your passkeys first."],
] as const)
  test(`removing a passkey: ${name}`, async () => {
    const toasts: { title: string }[] = []
    const client = { signIn: { passkey: async () => check }, passkey: { deletePasskey: async () => ({ error: { code: recentPasskey.PASSKEY_CHECK_NEEDED, message: "Confirm this with one of your passkeys first." } }) } }
    const page = await setup("../account/Settings.vue", { ...settingsGlobals(client, {}), useToast: () => ({ add: (toast: never) => toasts.push(toast) }) }, { "../../../shared/recent-passkey": recentPasskey }, { user: { id: "1" } })
    await page.removePasskey!("pk_1" as never)
    assert.deepEqual(toasts.map(toast => toast.title), [shown])
  })
test("renaming a passkey without a connection says so", async () => {
  const page = await setup("../account/Settings.vue", settingsGlobals({ passkey: { updatePasskey: offline } }, {}), { "../../../shared/recent-passkey": recentPasskey }, { user: { id: "1" } })
  await assert.rejects((page.saveRename as unknown as (id: string, name: string) => Promise<unknown>)("pk_1", "Mac"), { message: unreachable })
})
test("an endpoint that did not load does not blame the primary server", async () => {
  const page = loaded("TeleproxyEndpoint.vue", { useFetch: () => ({ data: vue.ref(), status: vue.ref("error"), error: vue.ref(failure(500, "Server error")), refresh() {} }) }, { "../../../shared/teleproxy": teleproxy, valibot })
  assert.match(await show(page, { workspaceId: "ws", machine: { id: "m", name: "M" } }), /Couldn’t load the endpoint\. Server error/)
})
const taken = "This profile already has a connection named Notes."
test("a connection name in use is not someone else's change", async () => {
  const toasts: { title: string, description: string }[] = []
  const page = await setup("ConnectionEditor.vue", {
    useToast: () => ({ add: (toast: never) => toasts.push(toast) }), reactive: vue.reactive, shallowRef: vue.shallowRef, nextTick: vue.nextTick, watchEffect: vue.watchEffect,
    $fetch: async () => { throw failure(409, taken) },
  }, { "~~/shared/connection-url": connectionUrl, "~/utils/connection-migration": connectionMigration }, { workspace: { id: "ws", items: [] }, inventory: [] })
  await page.save!({ name: "Notes", url: "https://n.example/mcp" } as never)
  assert.deepEqual(toasts.map(({ title, description }) => [title, description]), [["Couldn't save Notes", taken]])
})
for (const [status, message] of [[409, "This profile already has a skill named notes."], [500, "Server error"]] as const)
  test(`a guided skill that fails with ${status} shows the server's reason`, async () => {
    const toasts: { description: string }[] = []
    const page = await setup("GuidedSkill.vue", {
      useToast: () => ({ add: (toast: never) => toasts.push(toast) }), reactive: vue.reactive, shallowRef: vue.shallowRef, nextTick: vue.nextTick,
      $fetch: async () => { throw failure(status, message) },
    }, { "../../../shared/skill-slug": skillSlug, "../../../shared/item-rules": itemRules, "~/utils/guided-skill": guidedSkill, "~/utils/workflows": workflows, "~/utils/connection-migration": connectionMigration }, { workspace: { id: "ws", items: [] }, inventory: [], catalog: [], catalogStatus: "success", welcome: false })
    const draft = page.draft!.value as { title: string, text: string }
    draft.title = "Notes"
    draft.text = "Write notes"
    await page.save!()
    assert.deepEqual(toasts.map(toast => toast.description), [message])
  })
for (const [connected, status, message] of [[true, 500, "Server error"], [false, 409, "Cancel the existing link first."]] as const)
  test(`a Console link that fails with ${status} shows the server's reason`, async () => {
    const toasts: { description: string }[] = []
    const page = await setup("../account/ConsoleLink.vue", {
      useToast: () => ({ add: (toast: never) => toasts.push(toast) }), useFetch: () => ({ data: vue.ref({ link: connected ? { id: "cl", connected } : null }), error: vue.ref(), refresh: async () => {} }),
      $fetch: async () => { throw failure(status, message) },
    }, {}, { user: { id: "1", email: "a@b.c" } })
    await page.changeAccess!()
    assert.deepEqual(toasts.map(toast => toast.description), [message])
  })
test("plugins that did not load are not \"No matching plugins\"", async () => {
  const page = loaded("PluginCatalog.vue", {
    useHead() {}, prioritizeText() {}, injectHead() {}, useFetch: (url: string) => ({ data: vue.shallowRef(), status: vue.ref(url === "/plugin-catalog.json" ? "error" : "success"), error: vue.ref(failure(500, "Server error")), refresh() {} }), useLocalStorage: () => vue.ref([]),
  }, { "@everyplace/ai-plugins": aiPlugins, "~~/shared/chat": { chats: {} }, "~/utils/connection-catalog": { decodeCatalogSnapshot, logoStyle() {}, logoSpriteVersion: "1" } })
  assert.match(await show(page, {}, { EveryplacePublicHeader: { render: () => null }, UiModal: { render: () => null }, UiIcon: { render: () => null }, LazyEveryplaceLoadError: { props: ["title"], render(this: { title: string }) { return this.title } } }), /Couldn’t load the full plugin catalog/)
})

test("a refused or failed approval shows the server's reason", async () => {
  const page = loaded("../account/DeviceApproval.vue", deviceGlobals({ $fetch: async () => { throw failure(404, "No profile with that id.") } }), { "../../../shared/device-pairing": devicePairing })
  assert.match(await click(page, { email: "a@b.c" }, "Approve"), /No profile with that id\./)
})
test("a refused deny shows the server's reason", async () => {
  const page = loaded("../account/DeviceApproval.vue", deviceGlobals({
    useAuthClient: () => ({ device: { deny: async () => ({ error: { error: "invalid_request", error_description: "Device code already processed", status: 400 } }) } }),
  }), { "../../../shared/device-pairing": devicePairing })
  assert.match(await click(page, { email: "a@b.c" }, "Deny"), /Device code already processed/)
})
const refusedGlobals = (toasts: unknown[]) => ({
  useDecision: decision(),
  useToast: () => ({ add: (toast: never) => toasts.push(toast) }), $fetch: async () => { throw failure(409, "Revoke the current key before creating another.") },
  useRequestURL: () => new URL("https://everyplace.test"), useRuntimeConfig: () => ({ public: {} }), usePrimaryComputer: () => ({}), useComputerScope: () => vue.ref(""), useScopedMachines: () => vue.ref([]), watchEffect: vue.watchEffect, shallowRef: vue.shallowRef,
  useClock: () => vue.ref(new Date()), onBeforeUnmount() {}, useRoute: () => ({ query: {} }), useRouter: () => ({}), useMediaQuery: () => vue.ref(false), nextTick: vue.nextTick,
  useFetch: () => ({ data: vue.ref({ machineId: "m", revision: 1 }), status: vue.ref("success"), error: vue.ref(), refresh() {} }), document: {}, HTMLElement: class {},
})
test("a refused key or check shows the server's reason, not a connection problem", async () => {
  const toasts: { description: string }[] = []
  const workspace = { id: "ws", machines: [], items: [] }
  const settings = await setup("TeleproxySettings.vue", refusedGlobals(toasts), {}, { workspace, accounts: [], now: 0 })
  await settings.changeReader!("create" as never)
  const doctor = await setup("DoctorView.vue", refusedGlobals(toasts), { "../../../shared/doctor": { diagnoseItems: () => [], diagnoseMachines: () => [], agentCells: () => [], agentSetup: () => [], startupCost: () => ({}) } }, { workspace })
  await doctor.run!()
  assert.deepEqual(toasts.map(toast => toast.description), Array(2).fill("Revoke the current key before creating another."))
})
test("fallback rules that did not save show the server's reason, not a connection problem", async () => {
  const rules = await setup("TeleproxyFallback.vue", { ...refusedGlobals([]), $fetch: async () => { throw failure(500, "Server error") } },
    { "../../../shared/teleproxy": teleproxy, "../../../packages/teleproxy/src/claude-fallback": claudeFallback, valibot }, { workspaceId: "ws", machineId: "m", accounts: [], now: 0 })
  await rules.save!(null as never)
  assert.equal(rules.error!.value, "Couldn't save the change. Server error")
})
test("an endpoint that did not save shows the server's reason", async () => {
  const page = await setup("TeleproxyEndpoint.vue", { useFetch: () => ({ data: vue.ref(), status: vue.ref("success"), error: vue.ref(), refresh() {} }), $fetch: async () => { throw failure(500, "Server error") } },
    { "../../../shared/teleproxy": teleproxy, valibot }, { workspaceId: "ws", machine: { id: "m", name: "M" } })
  await page.save!(null as never)
  assert.equal(page.error!.value, "Couldn’t save the endpoint. Server error")
})
test("fallback rules that did not load do not blame the primary server", async () => {
  const page = loaded("TeleproxyFallback.vue", { useMediaQuery: () => vue.ref(false), useToast: () => ({ add() {} }), nextTick: vue.nextTick, useFetch: () => ({ data: vue.ref(), status: vue.ref("error"), error: vue.ref(failure(500, "Server error")), refresh() {} }) },
    { "../../../shared/teleproxy": teleproxy, "../../../packages/teleproxy/src/claude-fallback": claudeFallback, valibot })
  const text = await show(page, { workspaceId: "ws", machineId: "m", accounts: [], now: 0 })
  assert.match(text, /Couldn’t load the rules\. Server error/)
  assert.doesNotMatch(text, /Check the primary server/)
})
for (const path of ["/", "/dashboard"]) test(`a failed session check shows a retry on ${path}`, async () => {
  const page = loaded("../../app.vue", {
    useHead() {}, useRequestURL: () => new URL("https://everyplace.test" + path), useRouter: () => ({}), useResponseHeader: () => vue.ref(), defineAsyncComponent: vue.defineAsyncComponent,
    useEveryplaceSession: async () => ({ data: vue.ref(), error: vue.ref(failure(500, "Server error")), refresh() {} }),
  }, { "./utils/entry-route": entryRoute, "../shared/link-embed": linkEmbed, "../shared/device-pairing": devicePairing })
  const text = await show(page, {}, { UiApp: { render(this: vue.ComponentPublicInstance) { return this.$slots.default!() } }, LazyAccountSignIn: { render: () => "Sign in" }, LazyEveryplaceLoadError: { props: ["title"], render(this: { title: string }) { return this.title } } })
  assert.equal(text.trim(), "Couldn’t check whether you’re signed in")
})

const refusal = "No computer with that id."
const machine = { id: "mc_1", name: "Studio", skillsOnly: false, setup: {}, revision: 1 }
const preference = { id: "p", kind: "instruction", optIn: true, version: 1, name: "prefer-everyplace-reads.md", body: "Computer: `mc_1`" }
const deferred = { id: "i", kind: "instruction", name: "Rules", version: 1, body: "", bodyDeferred: true }
const profile = { id: "ws", name: "Work", revision: 1, importProfile: "work", machines: [machine], items: [preference, deferred], modelRules: [], inventory: null, logo: null }
const skillModules = { "../../../shared/design-sheet": { DESIGN_SHEET: "DESIGN.md" }, "../../utils/design-sheet": { isDesign: () => false }, "../../utils/skill-source": { skillSource: () => "Library" }, "../../../shared/skill-fields": { skillFields: () => ({}) }, "../../../shared/doctor": { estimateTokens: () => 0, itemBodyLength: () => 0 } }
const refusals: [what: string, file: string, props: object, modules: object, act: (page: Bindings) => unknown, shown?: (page: Bindings) => unknown][] = [
  ["computer removal", "ComputerSettings.vue", { workspace: profile, machine, links: new Map() }, {}, page => page.remove!()],
  ["computer scope", "ComputerSettings.vue", { workspace: profile, machine, links: new Map() }, {}, page => page.changeScope!(true as never)],
  ["computer edit", "ComputerEdit.vue", { workspace: profile, machine }, { "../../../shared/computer-activity": { computerIcons: {}, isComputerIconUrl: () => false } }, page => page.save!()],
  ["session sharing change", "WorkspaceSettings.vue", { workspace: profile, refresh: async () => {} }, {}, page => page.change!("share-sessions" as never, "session sharing" as never, false as never)],
  ["agent memory change", "WorkspaceSettings.vue", { workspace: profile, refresh: async () => {} }, {}, page => page.change!("agent-memory" as never, "agent memory" as never, false as never)],
  ["profile edit", "WorkspaceSettings.vue", { workspace: profile }, {}, page => page.save!(), page => page.error!.value],
  ["access change", "AgentAccessSelect.vue", { workspaceId: "ws", access: "read" }, { "~/utils/consent-access": consentAccess }, page => page.change!({ target: {} } as never)],
  ["sync request", "SyncButton.vue", { workspaceId: "ws" }, {}, page => page.sync!()],
  ["usage access change", "UsageSharing.vue", { workspace: profile, open: true }, { "../../utils/action-prompt": { cliPrefix() {}, usageShareCommand() {} } }, page => page.changeAccess!()],
  ["model setting", "ModelEditor.vue", { workspace: profile, refresh: async () => {} }, { "../../../shared/model-settings": { families: ["astra"], maxAutoCompact: () => 0, efforts: [], verbosities: [] }, valibot }, page => page.save!(true as never), page => page.error!.value],
  ["read preference removal", "ReadPreference.vue", { workspace: profile }, { "~~/shared/read-preference": readPreferences }, page => page.remove!(), page => page.failure!.value],
  ["feedback message", "FeedbackView.vue", { workspace: profile }, {}, page => { page.message!.value = "Hi"; return page.send!() }, page => page.failure?.value],
  ["script or instruction read", "ItemsView.vue", { kind: "instruction", workspace: profile }, {}, page => { page.selectedId!.value = "i"; return page.ensureBody!(deferred as never) }, page => page.loadItemError!.value],
  ["skill read", "SkillsView.vue", { workspace: { ...profile, items: [{ ...deferred, kind: "skill" }] }, adding: false }, skillModules, page => { page.selection!.value = "i"; return page.ensureItem!(deferred as never) }, page => page.loadItemError!.value],
  ["item removal", "ItemEditor.vue", { workspace: profile, item: deferred }, {}, page => page.remove!()],
  ["read confirmation", "ConnectionsView.vue", { workspace: profile, catalogStatus: "idle" }, { "~/utils/connection-migration": connectionMigration }, page => { page.verification!.value = { workspaceId: "ws", report: {} }; return page.confirmRead!() }],
  ["chat setup read", "ChatSetup.vue", { workspace: profile, item: deferred }, { "~~/shared/chat": { chats: {}, chatPrompt() {}, claudeConnector: "" } }, page => { page.selected!.value = ["i"]; page.destination!.value = "claude"; return page.hydrateSelected!() }, page => page.loadError!.value],
]
for (const [what, file, props, modules, act, shown] of refusals)
  test(`a refused ${what} shows the server's reason instead of "try again"`, async () => {
    const toasts: object[] = []
    const page = await setup(file, { ...refusedGlobals(toasts), $fetch: async () => { throw failure(404, refusal) }, computed: vue.computed, reactive: vue.reactive, defineAsyncComponent: () => null, useLazyFetch: () => ({ data: vue.ref() }), useCopy: () => ({}), useImageUpload: () => ({ busy: vue.ref(false), error: vue.ref("") }), usePrimaryComputer: () => ({ busy: vue.ref(false) }) }, modules, props)
    await act(page)
    const text = String(shown ? shown(page) : Object.values(toasts[0]!).join(". "))
    assert.ok(text.includes(refusal), text)
    assert.doesNotMatch(text, /try again/i)
  })

test("a settings switch moves at once and ends on what the profile says", async () => {
  let saved = true
  let read = async () => {}
  let answer = Promise.withResolvers<void>()
  const page = await setup("WorkspaceSettings.vue", { ...refusedGlobals([]), $fetch: () => answer.promise, useImageUpload: () => ({ busy: vue.ref(false), error: vue.ref("") }) }, {}, { workspace: profile, agentMemory: true, shareSessions: true, refresh: () => read() })
  const shown = () => page.shown!("agent-memory" as never, saved as never)
  const turnOff = () => page.change!("agent-memory" as never, "agent memory" as never, false as never)

  const refused = turnOff()
  assert.equal(shown(), false)
  assert.equal(page.shown!("share-sessions" as never, true as never), true)
  answer.reject(failure(500, refusal))
  await refused
  assert.equal(shown(), true)

  // The change was saved, but its answer was lost.
  answer = Promise.withResolvers<void>()
  const reading = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  read = () => { started.resolve(); return reading.promise }
  const lost = turnOff()
  answer.reject(failure(500, refusal))
  await started.promise
  await new Promise(setImmediate)
  assert.equal(shown(), false)
  saved = false
  reading.resolve()
  await lost
  assert.equal(shown(), false)
})

/** Loads `app/composables/<name>.ts` with a server that refuses every request. */
function composable<T>(name: string, toasts: unknown[]) {
  const { code } = transformSync(readFileSync(new URL(`../app/composables/${name}.ts`, import.meta.url), "utf8"), { loader: "ts", format: "cjs" })
  const module = { exports: {} as Record<string, T> }
  const globals = { ref: vue.ref, reactive: vue.reactive, computed: vue.computed, watch: vue.watch, watchEffect: vue.watchEffect, problemText, useClock: () => vue.ref(0), useToast: () => ({ add: (toast: never) => toasts.push(toast) }), $fetch: async () => { throw failure(409, refusal) } }
  new Function("require", "module", ...Object.keys(globals), code)((path: string) => path === "vue" ? vue : { useDocumentVisibility: () => vue.ref("visible"), useIntervalFn: () => ({ pause() {}, resume() {} }), online: () => true }, module, ...Object.values(globals))
  return module.exports[name]!
}
test("a refused primary computer change shows the server's reason", async () => {
  const toasts: { description?: string }[] = []
  const { changePrimary } = composable<(props: object) => { changePrimary: (id: string) => Promise<void> }>("usePrimaryComputer", toasts)({ workspace: profile, refresh: async () => {} })
  await changePrimary("mc_1")
  assert.deepEqual(toasts.map(toast => toast.description), [refusal])
})
for (const target of [undefined, machine])
  test(`a refused agent switch for ${target ? "one computer" : "the profile"} shows the server's reason`, async t => {
    const toasts: { description?: string }[] = []
    const scope = vue.effectScope()
    t.after(() => scope.stop())
    const targets = scope.run(() => composable<(workspace: () => object, refresh: () => void) => { set: (...args: unknown[]) => Promise<void> }>("useAgentTargets", toasts)(() => profile, () => {}))!
    await targets.set(target, [deferred], "codex", false)
    assert.deepEqual(toasts.map(toast => toast.description), [refusal])
  })
