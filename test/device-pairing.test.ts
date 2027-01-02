import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import * as vue from "vue"
import { parse } from "vue/compiler-sfc"
import { devicePair, startDevicePair, waitForApproval } from "../cli/src/device-pair.mjs"
import { ApiError } from "../cli/src/main.mjs"
import { deviceCode, user } from "../server/databases/default/auth.ts"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { bindDevice, claimDevice, createWorkspace, machineFromToken } from "../server/utils/everyplace.ts"
import * as devicePairing from "../shared/device-pairing.ts"
import { testDb, testKeys } from "./helpers.ts"
import { component, render } from "./vue-sfc.ts"

const pageTemplate = parse(readFileSync(new URL("../app/components/account/DeviceApproval.vue", import.meta.url), "utf8")).descriptor.template!.content

async function request(db: ReturnType<typeof testDb>, status: string, over: Partial<typeof deviceCode.$inferInsert> = {}) {
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.com" }).onConflictDoNothing()
  await db.insert(deviceCode).values({
    id: "dc_1", deviceCode: "device-secret-1", userCode: "ABCD2345", userId: "owner",
    expiresAt: new Date(Date.now() + 60_000), status, clientId: "everyplace-cli", ...over,
  })
}

test("an approved device request becomes one computer token, once", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  await request(db, "approved")
  assert.deepEqual(await claimDevice(db, testKeys(db), "device-secret-1", "Laptop"), { pending: true }, "no workspace chosen yet")
  await bindDevice(db, "owner", id, "abcd-2345", true)
  const paired = await claimDevice(db, testKeys(db), "device-secret-1", "Laptop")
  assert.ok("token" in paired && paired.token.startsWith("lo_"))
  assert.equal(paired.workspaceId, id)
  assert.equal(paired.skillsOnly, true)
  assert.equal((await machineFromToken(db, `Bearer ${paired.token}`)).workspaceId, id)
  await assert.rejects(claimDevice(db, testKeys(db), "device-secret-1", "Again"), { status: 400 })
  assert.equal((await db.select().from(everyplaceMachines).where(eq(everyplaceMachines.workspaceId, id))).length, 1)
})

test("a device request waits, and a denied or expired one is gone", async () => {
  const db = testDb()
  await request(db, "pending")
  assert.deepEqual(await claimDevice(db, testKeys(db), "device-secret-1", "Laptop"), { pending: true })
  await db.update(deviceCode).set({ status: "denied" })
  await assert.rejects(claimDevice(db, testKeys(db), "device-secret-1", "Laptop"), { status: 403 })
  assert.equal((await db.select().from(deviceCode)).length, 0)
  await request(db, "approved", { expiresAt: new Date(Date.now() - 1) })
  await assert.rejects(claimDevice(db, testKeys(db), "device-secret-1", "Laptop"), { status: 410 })
  await assert.rejects(claimDevice(db, testKeys(db), "unknown-device-code", "Laptop"), { status: 400 })
})

test("only the owner of a workspace can choose it for a computer", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  await assert.rejects(bindDevice(db, "stranger", id, "ABCD2345"), { status: 404 })
})

test("everyplace pair shows the approval page, asks until it is approved and keeps no session", async () => {
  const calls: [string, unknown][] = []
  const replies: Record<string, unknown>[] = [{ pending: true }, { pending: true }, { token: "lo_x", machineId: "mc_1", workspaceId: "ws_1", workspaceName: "Work" }]
  const post = async (_server: string, path: string, body: unknown) => {
    calls.push([path, body])
    return path === "/api/auth/device/code"
      ? { device_code: "d".repeat(40), user_code: "ABCD2345", verification_uri_complete: "https://everyplace.test/device?user_code=ABCD2345", expires_in: 600, interval: 3 }
      : replies.shift()
  }
  const lines: string[] = []
  let clock = 0
  const paired = await devicePair({
    server: "https://everyplace.test", name: "Laptop", skillsOnly: false, post, log: (line: string) => lines.push(line),
    wait: async (ms: number) => { clock += ms }, now: () => clock,
  })
  assert.equal(paired.token, "lo_x")
  assert.deepEqual(calls[0], ["/api/auth/device/code", { client_id: "everyplace-cli" }])
  assert.equal(calls.filter(([path]) => path === "/api/device/pair").length, 3)
  assert.match(lines.join("\n"), /https:\/\/everyplace\.test\/device\?user_code=ABCD2345[\s\S]*ABCD-2345/)
})

test("everyplace pair refuses an approval page on another site and stops when nobody approves", async () => {
  const start = (url: string) => async (_s: string, path: string) =>
    path === "/api/auth/device/code" ? { device_code: "d".repeat(40), user_code: "ABCD2345", verification_uri_complete: url, expires_in: 10, interval: 5 } : { pending: true }
  const options = { server: "https://everyplace.test", name: "Laptop", skillsOnly: false, log() {} }
  await assert.rejects(devicePair({ ...options, post: start("https://evil.test/device?user_code=ABCD2345") }), /another site/)
  let clock = 0
  await assert.rejects(devicePair({ ...options, post: start("https://everyplace.test/device?user_code=ABCD2345"), wait: async (ms: number) => { clock += ms }, now: () => clock }), /in time/)
})

test("a poll that the network drops is asked again, and an HTTP error stops pairing at once", async () => {
  const paired = { token: "lo_x", machineId: "mc_1", workspaceId: "ws_1" }
  const pair = async (replies: unknown[]) => {
    let polls = 0
    let clock = 0
    const post = async () => {
      const reply = replies[Math.min(polls++, replies.length - 1)]
      if (reply instanceof Error) throw reply
      return reply
    }
    const result = await waitForApproval({ server: "https://everyplace.test", deviceCode: "d", name: "Laptop", skillsOnly: false, post, expiresIn: 12, wait: async (ms: number) => { clock += ms }, now: () => clock })
      .catch((error: Error) => error.message)
    return { polls, result }
  }
  const dropped = new TypeError("fetch failed")
  assert.deepEqual(await pair([{ pending: true }, dropped, paired]), { polls: 3, result: paired })
  for (const status of [403, 500]) assert.deepEqual(await pair([new ApiError(status, `HTTP ${status}`), paired]), { polls: 1, result: `HTTP ${status}` })
  assert.deepEqual(await pair([dropped]), { polls: 4, result: "Could not reach https://everyplace.test to finish pairing (fetch failed). Run everyplace pair again." })
  assert.match((await pair([dropped, { pending: true }])).result as string, /^Nobody approved this computer in time/)
})

test("a silent approval poll times out within the remaining pairing window", async t => {
  let clock = 0
  const controller = new AbortController()
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 500)
    return controller.signal
  })
  const post = async (...args: unknown[]) => {
    assert.equal(args[5], controller.signal)
    clock += 500
    controller.abort(new DOMException("No answer", "TimeoutError"))
    controller.signal.throwIfAborted()
  }
  await assert.rejects(waitForApproval({
    server: "https://everyplace.test", deviceCode: "d", name: "Laptop", skillsOnly: false, post,
    expiresIn: 0.5, now: () => clock, wait: async () => assert.fail("already expired"),
  }), /Could not reach/)
})

async function pairingAuth(db: ReturnType<typeof testDb>) {
  const { betterAuth } = await import("better-auth")
  const { deviceAuthorization } = await import("better-auth/plugins")
  const { drizzleAdapter } = await import("better-auth/adapters/drizzle")
  const { authSchema } = await import("../server/databases/default/auth.ts")
  const { DEVICE_CLIENT_ID, DEVICE_PATH } = devicePairing
  return betterAuth({
    baseURL: "https://everyplace.test", secret: "test-secret-test-secret-test-secret-1",
    database: drizzleAdapter(db, { provider: "sqlite", schema: authSchema }),
    emailAndPassword: { enabled: true },
    disabledPaths: ["/device/token"],
    plugins: [deviceAuthorization({ verificationUri: DEVICE_PATH, validateClient: id => id === DEVICE_CLIENT_ID })],
  })
}

async function signUp(auth: Awaited<ReturnType<typeof pairingAuth>>) {
  const { headers, response } = await auth.api.signUpEmail({ body: { name: "Owner", email: "owner@example.com", password: "correct horse battery" }, returnHeaders: true })
  return { userId: response.user.id, headers: new Headers({ cookie: headers.getSetCookie().map(line => line.split(";")[0]).join("; ") }) }
}

test("Better Auth issues, claims and approves the code this flow reads, and gives no session token", async () => {
  const db = testDb()
  const auth = await pairingAuth(db)
  const code = await auth.api.deviceCode({ body: { client_id: devicePairing.DEVICE_CLIENT_ID } })
  assert.match(code.verification_uri_complete, /^https:\/\/everyplace\.test\/device\?user_code=/)
  await assert.rejects(auth.api.deviceCode({ body: { client_id: "someone-else" } }))

  const { userId, headers } = await signUp(auth)
  await auth.api.deviceVerify({ query: { user_code: code.user_code }, headers })
  await auth.api.deviceApprove({ body: { userCode: code.user_code }, headers })

  const { id } = await createWorkspace(db, userId, "Work")
  assert.deepEqual(await claimDevice(db, testKeys(db), code.device_code, "Laptop"), { pending: true })
  await bindDevice(db, userId, id, code.user_code)
  const paired = await claimDevice(db, testKeys(db), code.device_code, "Laptop", true)
  assert.ok("token" in paired && paired.workspaceId === id)
  assert.equal(paired.skillsOnly, true, "the CLI can restrict a full browser approval to skills")
  const response = await auth.handler(new Request("https://everyplace.test/api/auth/device/token", { method: "POST" }))
  assert.equal(response.status, 404)
})

/** Starts a request as `everyplace pair` does, opens its approval page signed in as the owner and approves it untouched. */
async function approveInBrowser(skillsOnly: boolean) {
  const db = testDb()
  const auth = await pairingAuth(db)
  const { userId, headers } = await signUp(auth)
  const { id } = await createWorkspace(db, userId, "Work")
  const post = async (server: string, path: string, body: unknown) =>
    (await auth.handler(new Request(server + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }))).json()
  let link = ""
  await startDevicePair({ server: "https://everyplace.test", skillsOnly, post, log: (line: string) => { link ||= line.split(" ")[1]! } })
  const approvals: { body: { skillsOnly: boolean } }[] = []
  const globals = {
    watchEffect: vue.watchEffect, useMounted: () => vue.ref(true), useRequestURL: () => new URL(link),
    useAuthClient: () => ({ device: async ({ query }: { query: { user_code: string } }) => ({ data: await auth.api.deviceVerify({ query, headers }) }) }),
    useFetch: async () => ({ data: vue.ref({ workspaces: [{ id, name: "Work" }] }) }),
    useDecision: () => ({ send: async (_path: string, body: typeof approvals[number]["body"]) => { approvals.push({ body }) }, noPasskey: vue.ref(false) }),
  }
  const page = component("../account/DeviceApproval.vue", globals, { "../../../shared/device-pairing": devicePairing }, false) as { setup: (props: object, context: object) => Promise<object> }
  const opened = Promise.withResolvers<{ request: string, skillsOnly: boolean, approve: () => Promise<void> }>()
  const mounted = {
    ...page, render: () => null,
    async setup(props: object, context: object) {
      const state = await page.setup(props, context)
      opened.resolve(vue.proxyRefs(state) as never)
      return state
    },
  }
  const app = vue.createRenderer({ createComment: () => ({}), createElement: () => ({}), insert() {}, remove() {}, parentNode: () => ({}), nextSibling: () => null } as never)
    .createApp({ render: () => vue.h(vue.Suspense, null, { default: () => vue.h(mounted, { email: "owner@example.com" }) }) })
  app.mount({})
  const view = await opened.promise
  while (view.request === "checking") await new Promise(resolve => setTimeout(resolve, 5))
  const html = await render({ setup: () => ({ ...view }), render: vue.compile(pageTemplate) }, {
    UiCheckbox: { props: { modelValue: Boolean, disabled: Boolean }, render(this: { modelValue: boolean, disabled: boolean }) { return vue.h("input", { type: "checkbox", checked: this.modelValue, disabled: this.disabled }) } },
  })
  await view.approve()
  app.unmount()
  return { html, approval: approvals[0]!.body }
}

test("the approval page shows and keeps the skills-only choice the computer asked for", async () => {
  const { html, approval } = await approveInBrowser(true)
  assert.match(html, /<input type="checkbox" checked disabled/)
  assert.match(html, /The computer asked for this/)
  assert.equal(approval.skillsOnly, true)
})

test("the approval page leaves skills only open when the computer did not ask for it", async () => {
  const { html, approval } = await approveInBrowser(false)
  assert.match(html, /<input type="checkbox"(?! checked| disabled)/)
  assert.doesNotMatch(html, /The computer asked for this/)
  assert.equal(approval.skillsOnly, false)
})
