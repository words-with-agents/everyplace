import assert from "node:assert/strict"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { devicePair } from "../cli/src/device-pair.mjs"
import { deviceCode, user } from "../server/databases/default/auth.ts"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { bindDevice, claimDevice, createWorkspace, machineFromToken } from "../server/utils/everyplace.ts"
import { testDb, testKeys } from "./helpers.ts"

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
  assert.equal((await machineFromToken(db, testKeys(db), `Bearer ${paired.token}`)).workspaceId, id)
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

test("Better Auth issues, claims and approves the code this flow reads, and gives no session token", async () => {
  const { betterAuth } = await import("better-auth")
  const { deviceAuthorization } = await import("better-auth/plugins")
  const { drizzleAdapter } = await import("better-auth/adapters/drizzle")
  const { authSchema } = await import("../server/databases/default/auth.ts")
  const { DEVICE_CLIENT_ID, DEVICE_PATH } = await import("../shared/device-pairing.ts")
  const db = testDb()
  const auth = betterAuth({
    baseURL: "https://everyplace.test", secret: "test-secret-test-secret-test-secret-1",
    database: drizzleAdapter(db, { provider: "sqlite", schema: authSchema }),
    emailAndPassword: { enabled: true },
    disabledPaths: ["/device/token"],
    plugins: [deviceAuthorization({ verificationUri: DEVICE_PATH, validateClient: id => id === DEVICE_CLIENT_ID })],
  })
  const code = await auth.api.deviceCode({ body: { client_id: DEVICE_CLIENT_ID } })
  assert.match(code.verification_uri_complete, /^https:\/\/everyplace\.test\/device\?user_code=/)
  await assert.rejects(auth.api.deviceCode({ body: { client_id: "someone-else" } }))

  const signUp = await auth.api.signUpEmail({ body: { name: "Owner", email: "owner@example.com", password: "correct horse battery" }, returnHeaders: true })
  const headers = new Headers({ cookie: signUp.headers.getSetCookie().map(line => line.split(";")[0]).join("; ") })
  await auth.api.deviceVerify({ query: { user_code: code.user_code }, headers })
  await auth.api.deviceApprove({ body: { userCode: code.user_code }, headers })

  const { id } = await createWorkspace(db, signUp.response.user.id, "Work")
  assert.deepEqual(await claimDevice(db, testKeys(db), code.device_code, "Laptop"), { pending: true })
  await bindDevice(db, signUp.response.user.id, id, code.user_code)
  const paired = await claimDevice(db, testKeys(db), code.device_code, "Laptop", true)
  assert.ok("token" in paired && paired.workspaceId === id)
  assert.equal(paired.skillsOnly, true, "the CLI can restrict a full browser approval to skills")
  const response = await auth.handler(new Request("https://everyplace.test/api/auth/device/token", { method: "POST" }))
  assert.equal(response.status, 404)
})
