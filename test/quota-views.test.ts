import assert from "node:assert/strict"
import test from "node:test"
import * as vue from "vue"
import * as window from "../app/utils/quota-window.ts"
import { computersUsingAlias } from "../shared/account-selection.ts"
import * as quota from "../shared/teleproxy-quota.ts"
import * as usage from "../shared/usage-cost.ts"
import { formatPercent } from "../shared/usage-view.ts"
import { component, render } from "./vue-sfc.ts"

const now = Date.UTC(2026, 0, 15, 12)
const hour = 3_600_000
const account = (name: string, fields: Partial<quota.ProxyAccount>): quota.ProxyAccount => ({
  id: name, name, provider: "claude", state: "ready", checkedAt: now - 60_000, session: null, week: null, models: [],
  plan: null, credits: null, eligible: false, activity: [], ...fields,
})
const workspace = { id: "w", name: "Lab", primaryMachineId: "m", machines: [{ id: "m", name: "Studio" }] }
const modules = {
  "@vueuse/core": { formatTimeAgo: () => "now", useDocumentVisibility: () => vue.ref("visible"), useIntervalFn: () => ({ pause() {}, resume() {} }) },
  "../../../shared/account-selection": { computersUsingAlias },
  "../../../shared/teleproxy-quota": quota,
  "../../../shared/usage-cost": usage,
  "../../../shared/usage-view": { formatPercent },
  "../../utils/quota-window": window,
}

/** The text of a page that shows these accounts at `now`. */
async function view(file: string, accounts: quota.ProxyAccount[]) {
  const response = () => ({
    data: vue.ref({ hasReader: false, report: { machineId: "m", snapshot: "s", updatedAt: now - 30_000, accounts, reset: null } }),
    error: vue.ref(null), status: vue.ref("success"), refresh: async () => {},
  })
  const root = component(file, {
    defineAsyncComponent: vue.defineAsyncComponent, useClock: () => vue.ref(new Date(now)), useToast: () => ({ add() {} }),
    useFetch: response, useLazyFetch: response,
  }, modules) as vue.Component
  const html = await render({ render: () => vue.h(root, { workspace, hidden: [], refreshKey: 0, refresh: async () => {} }) }, {
    UiIcon: { render: () => vue.h("i") }, UiBadge: { render() { return vue.h("span") } }, LazyUiModal: { render: () => null },
  })
  return html.replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")
}

test("Usage shows a weekly percentage only while it is current and the account can be used", async () => {
  const week = { left: 55, renews: now + 48 * hour }
  assert.match(await view("UsageQuota.vue", [account("alpha", { week })]), /alpha 55% Renews in 2d/)
  assert.match(await view("UsageQuota.vue", [account("alpha", { week, checkedAt: now - 20 * hour })]), /alpha Out of date/)
  assert.match(await view("UsageQuota.vue", [account("alpha", { week, state: "paused" })]), /alpha Unavailable/)
  assert.match(await view("UsageQuota.vue", [account("alpha", { week, state: "unavailable" })]), /alpha Unavailable/)
  assert.match(await view("UsageQuota.vue", [account("alpha", { week: { left: 55, renews: now - hour } })]), /alpha Updating/)
})

test("Usage counts accounts out of quota until their week renews", async () => {
  const pair = (week: quota.ProxyLimit) => view("UsageQuota.vue", [account("alpha", { week }), account("beta", { week, provider: "codex", state: "unavailable" })])
  assert.match(await pair({ left: 0, renews: now + hour }), /2 accounts out of quota 0% First renews in 1h/)
  assert.doesNotMatch(await pair({ left: 0, renews: now - hour }), /out of quota/)
})

test("Teleproxy calls a model limited until its limit renews", async t => {
  t.mock.method(Date, "now", () => now)
  const limited = (renews: number) => view("TeleproxyView.vue", [account("alpha", {
    session: { left: 80, renews: now + hour }, week: { left: 60, renews: now + 48 * hour }, models: [{ name: "Fable", left: 0, renews }],
  })])
  assert.match(await limited(now + hour), /Fable limited/)
  const renewed = await limited(now - hour)
  assert.match(renewed, /alpha/)
  assert.doesNotMatch(renewed, /limited/)
})

test("limit details hide expired, stale and unavailable percentages", async () => {
  const limits = component("TeleproxyLimits.vue", {}, modules) as vue.Component
  const details = (fields: Partial<quota.ProxyAccount>) => render({ render: () => vue.h(limits, { now, account: account("alpha", {
    session: { left: 44, renews: now }, week: { left: 55, renews: now + hour }, models: [{ name: "Fable", left: 33, renews: now - hour }], ...fields,
  }) }) })
  const current = await details({})
  assert.match(current, /55% left/)
  assert.doesNotMatch(current, /44%|33%/)
  assert.doesNotMatch(await details({ checkedAt: now - hour }), /% left/)
  assert.doesNotMatch(await details({ state: "unavailable" }), /% left/)
})

test("Teleproxy selects the current sibling when the limiting window renews", async t => {
  t.mock.method(Date, "now", () => now)
  const sidebar = await view("TeleproxyView.vue", [account("alpha", {
    session: { left: 0, renews: now }, week: { left: 60, renews: now + hour },
    models: [{ name: "Fable", left: 0, renews: now + hour }],
  })])
  assert.match(sidebar, /Fable limited/)
  assert.match(sidebar, /60%/)
})
