import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { transformSync } from "esbuild"
import * as vue from "vue"
import * as connectedApps from "../app/utils/connected-apps.ts"
import * as linkStatus from "../app/utils/link-status.ts"
import * as dropConnect from "../app/utils/drop-connect.ts"
import { component, render } from "./vue-sfc.ts"

type App = connectedApps.ConnectedApp
type Machine = { id: string, label: string, scopes: string[], status: { state: string }, lastAnsweredAt: number | null, expiresAt: number }
type Answer = (method: string, params: Record<string, unknown>) => unknown
interface ConnectedApps { apps: vue.Ref<App[] | null>, errors: vue.Ref<Record<string, string>>, refresh(): Promise<void>, set(origin: string, setting: "enabled" | "starts", value: boolean): Promise<void>, disconnect(origin: string): Promise<void> }

const app = (origin: string, extra: Partial<App> = {}): App =>
  ({ origin, enabled: true, starts: false, live: false, lastPollAt: null, error: null, stopped: null, ...extra })
const machine = (id: string, label: string, extra: Partial<Machine> = {}): Machine =>
  ({ id, label, scopes: ["read", "drop"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0, ...extra })

const DROP = "https://drop.example"
const OTHER = "https://notes.example"
const tick = () => new Promise(resolve => setTimeout(resolve))

/** The real `useConnectedApps` for `machine`, over a link whose requests `answer` settles. `asked` records each one. */
function connectedTo(current: vue.Ref<Machine>, answer: Answer) {
  const asked: [string, string, Record<string, unknown>][] = []
  const request = async (id: string, method: string, params: Record<string, unknown>) => {
    asked.push([id, method, params])
    return { result: await answer(method, params), traceId: "t" }
  }
  const source = readFileSync(new URL("../app/composables/useConnectedApps.ts", import.meta.url), "utf8")
  const { code } = transformSync(source, { loader: "ts", format: "cjs" })
  const module = { exports: {} as { useConnectedApps: (machine: () => Machine) => ConnectedApps } }
  const load = (name: string) => name === "../utils/connected-apps" ? connectedApps : name === "../utils/link-status" ? linkStatus : name === "@vueuse/core" ? { useIntervalFn() {} } : {}
  new Function("require", "module", "ref", "shallowRef", "computed", "watch", "useLinkMachines", code)(load, module, vue.ref, vue.shallowRef, vue.computed, vue.watch, () => ({ request }))
  const scope = vue.effectScope()
  const apps = scope.run(() => module.exports.useConnectedApps(() => current.value))!
  return { apps, asked, scope }
}

const statusOf = (apps: App[]): Answer => method => method === "connect.status" ? { apps } : undefined

const checkbox = { props: ["modelValue"], render(this: { modelValue?: boolean }) { return vue.h("input", { type: "checkbox", checked: this.modelValue }) } }

/** The Link page's machine list with real app rows, one `useConnectedApps` per computer. */
function machineList(machines: Machine[], perMachine: Record<string, unknown>) {
  const globals = {
    useLinkMachines: () => ({ machines: vue.ref(machines), selectedId: vue.ref(machines[0]?.id ?? null), pairing: vue.ref(null), offer: vue.ref(null), networkAccess: vue.ref(null), answerOffer() {}, forget() {}, reconnect() {} }),
    useClock: () => vue.ref(new Date(Date.parse("2026-12-18T12:00:00.000Z"))),
    useConnectedApps: (current: () => Machine) => perMachine[current().id],
    navigateTo() {},
  }
  const modules = { "@vueuse/core": { formatTimeAgo: () => "2 min ago", useDocumentVisibility: () => vue.ref("visible"), useIntervalFn: () => ({ pause() {}, resume() {} }) }, "../../../utils/link-status": linkStatus, "../../../utils/connected-apps": connectedApps, "../../../utils/drop-connect": dropConnect }
  const apps = component("link/LinkApps.vue", globals, modules)
  return component("link/LinkMachines.vue", globals, { ...modules, "./LinkApps.vue": apps })
}

/** The switch in `row` whose accessible name is `name`, as its whole tag. */
const switchIn = (row: string, name: string) => {
  const tag = row.match(/<input[^>]*>/g)?.find(input => input.includes(`aria-label="${name}"`))
  assert.ok(tag, `no switch named ${name}`)
  assert.match(tag, /role="switch"/)
  return tag
}

const rowOf = (html: string, origin: string) => {
  const start = html.indexOf(`>${origin}<`)
  assert.ok(start >= 0, `no row for ${origin}`)
  return html.slice(start, html.indexOf("</li>", start))
}

test("each paired computer lists the apps it is connected to, with what each may do and whether it listens", async () => {
  const studio = vue.ref(machine("m1", "Studio"))
  const laptop = vue.ref(machine("m2", "Laptop"))
  const one = connectedTo(studio, statusOf([app(DROP, { live: true, starts: true }), app(OTHER, { enabled: false })]))
  const two = connectedTo(laptop, statusOf([app(DROP, { stopped: "sign_in", error: "The app did not accept this computer's sign-in. Connect again." })]))
  await tick()
  assert.deepEqual(one.asked.map(([id, method]) => [id, method]), [["m1", "connect.status"]])
  const html = await render(machineList([studio.value, laptop.value], { m1: one.apps, m2: two.apps }), { UiCheckbox: checkbox })

  const [studioPart, laptopPart] = html.split(">Laptop<")
  assert.equal(studioPart!.split(`>${DROP}<`).length, 2)
  assert.equal(studioPart!.split(`>${OTHER}<`).length, 2)
  assert.equal(laptopPart!.split(`>${DROP}<`).length, 2)
  assert.ok(!laptopPart!.includes(OTHER))

  const live = rowOf(studioPart!, DROP)
  assert.match(live, /When listening, receives messages from this app and wakes the matching session\./)
  assert.match(live, /Listening live\./)
  assert.match(switchIn(live, `Listening to ${DROP} on Studio`), / checked/)
  assert.match(switchIn(live, `${DROP} may start new sessions on Studio`), / checked/)
  assert.doesNotMatch(switchIn(rowOf(studioPart!, OTHER), `Listening to ${OTHER} on Studio`), / checked/)
  assert.match(live, /aria-label="Disconnect https:\/\/drop\.example from Studio"/)
  assert.doesNotMatch(live, /disabled/)
  assert.match(rowOf(studioPart!, OTHER), /Not listening\./)
  const halted = rowOf(laptopPart!, DROP)
  assert.match(halted, /Stopped: the app no longer accepts this computer(&#39;|')s sign-in\. Sign in again\./)
  assert.match(halted, /Reconnect/)
  assert.match(html, /Connect an app/)
})

test("a switch changes at once, sends only its own setting, and keeps the computer's answer", async () => {
  const studio = vue.ref(machine("m1", "Studio"))
  let settle!: (value: App) => void
  const { apps, asked } = connectedTo(studio, method => method === "connect.status" ? { apps: [app(DROP), app(OTHER)] } : new Promise<App>(resolve => { settle = resolve }))
  await tick()
  const pending = apps.set(DROP, "enabled", false)
  assert.equal(apps.apps.value!.find(item => item.origin === DROP)!.enabled, false, "the switch moved before the computer answered")
  await tick()
  assert.deepEqual(asked.at(-1), ["m1", "connect.set", { origin: DROP, enabled: false }])
  settle(app(DROP, { enabled: false, lastPollAt: "2026-12-18T11:58:00.000Z" }))
  await pending
  assert.equal(apps.apps.value!.find(item => item.origin === DROP)!.lastPollAt, "2026-12-18T11:58:00.000Z")
  assert.equal(apps.apps.value!.find(item => item.origin === OTHER)!.enabled, true)

  const starting = apps.set(DROP, "starts", true)
  await tick()
  assert.deepEqual(asked.at(-1)![2], { origin: DROP, starts: true })
  settle(app(DROP, { enabled: false, starts: true }))
  await starting
  assert.equal(apps.apps.value!.find(item => item.origin === DROP)!.starts, true)
})

test("a change the computer refuses or never answers rolls the switch back and says why", async () => {
  const studio = vue.ref(machine("m1", "Studio"))
  const { apps } = connectedTo(studio, (method) => {
    if (method === "connect.status") return { apps: [app(DROP), app(OTHER)] }
    throw { code: "host:connect_unknown", message: "This computer is not connected to that app.", traceId: null, host: true }
  })
  await tick()
  await apps.set(DROP, "enabled", false)
  assert.equal(apps.apps.value!.find(item => item.origin === DROP)!.enabled, true)
  assert.equal(apps.errors.value[DROP], "Couldn't update that setting. This computer is not connected to that app.")
  const html = await render(machineList([studio.value], { m1: apps }), { UiCheckbox: checkbox })
  const row = rowOf(html, DROP)
  assert.match(row, /role="alert"[^>]*>Couldn(&#39;|')t update that setting\. This computer is not connected to that app\.</)
  assert.match(switchIn(row, `Listening to ${DROP} on Studio`), / checked/)

  const { apps: gone } = connectedTo(studio, (method) => {
    if (method === "connect.status") return { apps: [app(DROP)] }
    throw { code: "timeout", message: "timed out", traceId: null, host: false }
  })
  await tick()
  await gone.set(DROP, "starts", true)
  assert.equal(gone.apps.value![0]!.starts, false)
  assert.match(gone.errors.value[DROP]!, /^Couldn't update that setting\. /)
})

test("Disconnect removes that one app and leaves the others", async () => {
  const studio = vue.ref(machine("m1", "Studio"))
  const { apps, asked } = connectedTo(studio, method => method === "connect.status" ? { apps: [app(DROP), app(OTHER)] } : { disconnected: true })
  await tick()
  await apps.disconnect(DROP)
  assert.deepEqual(asked.at(-1), ["m1", "connect.disconnect", { origin: DROP }])
  assert.deepEqual(apps.apps.value!.map(item => item.origin), [OTHER])
})

test("a list read before a change or a disconnect that answers after it does not undo it", async () => {
  const studio = vue.ref(machine("m1", "Studio"))
  let reads = 0
  let settle!: (value: { apps: App[] }) => void
  const { apps } = connectedTo(studio, (method, params) => {
    if (method === "connect.status") return ++reads === 1 ? { apps: [app(DROP), app(OTHER)] } : new Promise(resolve => { settle = resolve })
    return method === "connect.set" ? app(DROP, params as Partial<App>) : { disconnected: true }
  })
  await tick()
  const reading = apps.refresh()
  await tick()
  await apps.set(DROP, "enabled", false)
  await apps.disconnect(OTHER)
  settle({ apps: [app(DROP), app(OTHER)] })
  await reading
  assert.deepEqual(apps.apps.value!.map(item => [item.origin, item.enabled]), [[DROP, false]])
})

test("an offline or unpaired computer shows its apps with every control disabled and the reason, and asks it nothing", async () => {
  const studio = vue.ref(machine("m1", "Studio"))
  const { apps, asked } = connectedTo(studio, statusOf([app(DROP), app(OTHER)]))
  await tick()
  studio.value = { ...studio.value, status: { state: "backoff" } }
  await tick()
  const html = await render(machineList([studio.value], { m1: apps }), { UiCheckbox: checkbox })
  assert.match(html, /Studio is offline\. You can manage its apps once it(&#39;|')s back online\./)
  for (const origin of [DROP, OTHER]) {
    const row = rowOf(html, origin)
    const controls = row.match(/<(input|button)[^>]*>/g)!
    assert.equal(controls.length, 3)
    for (const control of controls) {
      assert.match(control, / disabled/)
      assert.match(control, /aria-describedby="[^"]+"/)
    }
  }
  assert.deepEqual(asked.map(([, method]) => method), ["connect.status"])

  studio.value = { ...studio.value, status: { state: "blocked" } }
  const blocked = await render(machineList([studio.value], { m1: apps }), { UiCheckbox: checkbox })
  assert.match(blocked, /This browser is no longer paired with Studio\. Forget this computer and pair again to manage its apps\./)

  const fresh = vue.ref(machine("m2", "Laptop", { status: { state: "connecting" } }))
  const never = connectedTo(fresh, statusOf([app(DROP)]))
  await tick()
  assert.deepEqual(never.asked, [])
  assert.match(await render(machineList([fresh.value], { m2: never.apps }), { UiCheckbox: checkbox }), /Laptop is offline\. Connected apps appear once it(&#39;|')s back online\./)

  const readOnly = vue.ref(machine("m3", "Desk", { scopes: ["read"] }))
  const plain = connectedTo(readOnly, statusOf([app(DROP)]))
  await tick()
  assert.deepEqual(plain.asked, [])
  const noScope = await render(machineList([readOnly.value], { m3: plain.apps }), { UiCheckbox: checkbox })
  assert.match(noScope, /Desk was paired without permission to manage apps\./)
  assert.doesNotMatch(noScope, /role="switch"/)
})

test("listening reads as plain words, with the fix when the computer stopped on its own", () => {
  const ago = () => "2 min ago"
  const words = (extra: Partial<App>) => connectedApps.listening(app(DROP, extra), ago)
  assert.deepEqual(words({ live: true }), { words: "Listening live.", tone: "default", reconnect: false })
  assert.equal(words({ lastPollAt: "2026-12-18T11:58:00.000Z" }).words, "Listening. Last checked 2 min ago.")
  assert.equal(words({}).words, "Listening. Not checked yet.")
  assert.deepEqual(words({ error: "Could not reach the app (ECONNREFUSED). Retrying.", lastPollAt: "2026-12-18T11:58:00.000Z" }), { words: "Listening, but the last check failed: Could not reach the app (ECONNREFUSED). Retrying. Last checked 2 min ago.", tone: "error", reconnect: false })
  assert.equal(words({ enabled: false, error: "x" }).words, "Not listening.")
  assert.deepEqual(words({ stopped: "not_admin" }), { words: "Stopped: this account doesn't have permission in this app. Sign in with another account.", tone: "error", reconnect: true })
  assert.equal(words({ stopped: "sign_in", enabled: false }).reconnect, true)
})

test("the Everyplace server never handles or stores these settings: they travel only over the paired link", () => {
  const root = fileURLToPath(new URL("../server/", import.meta.url))
  const files = (readdirSync(root, { recursive: true }) as string[]).filter(file => /\.(ts|mjs|js|sql|json)$/.test(file))
  assert.ok(files.length > 20)
  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8")
    assert.doesNotMatch(text, /connect\.(status|set|disconnect|begin|finish)|everyplace-connect|connected_apps?|connectedApps/, file)
  }
  for (const file of ["../app/composables/useConnectedApps.ts", "../app/components/everyplace/link/LinkApps.vue", "../app/utils/connected-apps.ts"])
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"), /\$fetch|useFetch|useApi|fetch\(|localStorage|indexedDB/, file)
})

test("a computer that does not know connect.status is said to run an older Everyplace, and other failures keep their words", async () => {
  const studio = vue.ref(machine("m1", "Studio"))
  const old = connectedTo(studio, () => { throw { code: "unknown_method", message: 'No method "connect.status".', traceId: null, host: false } })
  await tick()
  const html = await render(machineList([studio.value], { m1: old.apps }), { UiCheckbox: checkbox })
  assert.match(html, /Studio is running an older version of Everyplace\. Update Everyplace to manage its apps here\./)
  assert.doesNotMatch(html, /No method/)

  const slow = connectedTo(studio, () => { throw { code: "timeout", message: "timed out", traceId: null, host: false } })
  await tick()
  const other = await render(machineList([studio.value], { m1: slow.apps }), { UiCheckbox: checkbox })
  assert.match(other, /Couldn’t load connected apps\. timed out/)
  assert.doesNotMatch(other, /older version of Everyplace/)
})
