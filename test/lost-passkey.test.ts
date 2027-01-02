import assert from "node:assert/strict"
import { test } from "node:test"
import { load, mount } from "./vue-setup.ts"

interface Page { open: boolean; signedIn: boolean; failure: string; busy: string | null; signIn: (provider: "github") => Promise<void>; remove: () => Promise<void> }

/** The part of Settings for a lost passkey, with what the server answers when the person removes their passkeys. */
async function page(t: Parameters<typeof mount>[0], back: "back" | "failed" | undefined, answer: () => Promise<unknown>) {
  const sent: unknown[] = [], toasts: { description?: string }[] = []
  let removed = 0
  const { default: component } = await load<{ default: object }>("components/account/LostPasskey.vue", {
    useAuthClient: () => ({ signIn: { social: async (input: unknown) => { sent.push(input); return {} } } }),
    useToast: () => ({ add: (toast: object) => toasts.push(toast) }),
    $fetch: async (...request: unknown[]) => { sent.push(request); return answer() },
  }, false)
  const shown = mount<Page>(t, component, { email: "ana@people.test", providers: [{ id: "github", label: "GitHub" }], back, onRemoved: () => removed++ })
  return { shown, sent, toasts, removed: () => removed }
}

test("somebody who lost their passkey signs in again before anything is removed", async t => {
  const { shown, sent } = await page(t, undefined, async () => assert.fail("nothing to remove yet"))
  assert.deepEqual([shown.open, shown.signedIn], [false, false])
  await shown.signIn("github")
  assert.deepEqual(sent, [{ provider: "github", callbackURL: "/?account=lost-passkey", errorCallbackURL: "/?account=lost-passkey&auth_error=1" }])
  assert.equal(shown.busy, "github", "until the page leaves")

  const failed = await page(t, "failed", async () => assert.fail("that sign-in did not finish"))
  assert.deepEqual([failed.shown.open, failed.shown.signedIn], [true, false])
  assert.match(failed.shown.failure, /didn’t finish/)
})

test("back from signing in, the person removes their passkeys, and the page says what is left to do", async t => {
  let answer: () => Promise<unknown> = () => Promise.reject(Object.assign(new Error(), { data: { message: "Sign in again first. Nothing happened yet.", data: { signIn: true } } }))
  const { shown, sent, toasts, removed } = await page(t, "back", () => answer())
  assert.deepEqual([shown.open, shown.signedIn], [true, true])
  await shown.remove()
  assert.deepEqual([shown.signedIn, shown.failure, removed()], [false, "Sign in again first. Nothing happened yet.", 0], "too late")

  answer = async () => ({ unconfirmed: [], failed: ["notes.example"] })
  await shown.remove()
  assert.match(shown.failure, /Still connected: notes\.example/)
  assert.equal(removed(), 0)

  answer = async () => ({ unconfirmed: ["notes.example"], failed: [] })
  await shown.remove()
  assert.deepEqual([shown.failure, shown.busy, removed()], ["", null, 1])
  assert.match(toasts[0]!.description!, /notes\.example did not confirm/)
  assert.deepEqual(sent.at(-1), ["/api/passkeys", { method: "DELETE" }])
})
