import assert from "node:assert/strict"
import { test } from "node:test"
import { accountNames, alerts, billingEvent, groups, traySummary } from "../src/model.mjs"

const now = Date.UTC(2026, 10, 4)
const limit = (left, minutes = 60) => ({ left, renews: now + minutes * 60_000 })
const account = {
  id: "a", name: "One", provider: "codex", plan: "pro", state: "ready", checkedAt: now,
  week: limit(70), session: limit(80), models: [], credits: 2,
}
const report = (...accounts) => ({ status: "ready", updatedAt: now, accounts })
const change = props => report({ ...account, ...props })

test("weighted totals keep weekly limits, shorter sessions and scoped models separate", () => {
  const snapshot = report(account,
    { ...account, id: "b", plan: "promax", week: limit(60, 10), session: limit(5) },
    { ...account, id: "c", plan: "plus", week: limit(100), credits: null },
    { ...account, id: "d", provider: "claude", plan: "max5", week: limit(88), models: [limit(0)] },
    { ...account, id: "e", provider: "claude", plan: "max20", week: limit(97) })
  const [codex, claude] = groups(snapshot, now)
  assert.deepEqual([codex.left, codex.capacity, codex.renews], [225, 355, limit(60, 10).renews])
  assert.equal(codex.tickets, 4)
  assert.equal(codex.missingTickets, true)
  assert.deepEqual([claude.left, claude.capacity], [119, 125])
  assert.match(traySummary(snapshot, now).title, /225%.*119%/)
})

test("a missing plan, stale sample or expired window never becomes a zero", () => {
  for (const props of [{ plan: null }, { checkedAt: now - 7 * 60_000 }, { week: limit(10, -1) },
    { state: "paused" }, { state: "signin" }, { week: null }]) {
    const row = { ...account, ...props, id: "b" }
    const [group] = groups(report(account, row), now)
    assert.equal(group.partial, true)
    assert.deepEqual([group.left, group.capacity], [70, 100])
    assert.equal(groups(report(row), now)[0].left, null)
  }
  assert.equal(groups(change({ week: limit(0) }), now)[0].left, 0)
  assert.equal(groups(change({ provider: "claude", plan: "max20", checkedAt: now - 900_000 }), now)[0].left, 70)
})

test("Antigravity counts each account's lowest group once, with its own clock", () => {
  const ag = { ...account, provider: "antigravity", plan: null, week: null, session: null }
  const [group] = groups(report(
    { ...ag, models: [limit(80, 2), limit(10, 8)] },
    { ...ag, id: "b", models: [limit(60)] }), now)
  assert.deepEqual([group.left, group.capacity, group.renews], [70, 200, limit(10, 8).renews])
})

test("alerts fire once per account transition and ignore stale or unknown samples", () => {
  const ok = report(account)
  const low = change({ session: limit(10) })
  const signin = change({ state: "signin" })
  assert.match(alerts(ok, low, now)[0].title, /low/i)
  assert.deepEqual(alerts(low, change({ session: limit(0) }), now), [])
  assert.match(alerts(low, ok, now)[0].title, /recover/i)
  assert.match(alerts(ok, signin, now)[0].title, /sign in/i)
  assert.deepEqual(alerts(signin, signin, now), [])
  assert.deepEqual(alerts(null, low, now), [])
  assert.deepEqual(alerts(ok, low, now + 900_000), [])
  assert.deepEqual(alerts(low, change({ session: null }), now), [])
  assert.deepEqual(alerts(ok, change({ models: [limit(1)] }), now), [])
  assert.deepEqual(alerts(ok, change({ session: limit(1, -1) }), now), [])
})

test("the first report after a long sleep starts a new quota baseline", () => {
  const yesterday = now - 86_400_000
  const previous = {
    ...change({ checkedAt: yesterday, session: { left: 5, renews: yesterday + 3_600_000 } }),
    updatedAt: yesterday,
  }
  const fresh = report(account)
  assert.deepEqual(alerts(previous, fresh, now), [])
  assert.equal(alerts(fresh, change({ session: limit(5) }), now)[0].title, "Quota low")
  assert.equal(alerts(previous, change({ state: "signin" }), now)[0].title, "Sign in again")
})

test("elapsed tickets drop out while the count remains useful without expiry dates", () => {
  const [codex] = groups(report({ ...account, creditExpiries: [now - 100, now + 100] }, { ...account, id: "b" }), now)
  assert.equal(codex.tickets, 3)
  assert.equal(codex.missingTickets, false)
})

test("Claude counts only fresh saved resets and distinguishes missing readings from zero", () => {
  const claude = { ...account, provider: "claude", plan: "max20", creditExpiries: [now, now + 100] }
  const [partial] = groups(report(claude, { ...claude, id: "b", credits: null }, { ...claude, id: "c", checkedAt: now - 1_300_000 }), now)
  assert.deepEqual([partial.tickets, partial.missingTickets], [1, true])
  const [expired] = groups(report(claude), now + 100)
  assert.deepEqual([expired.tickets, expired.missingTickets], [0, false])
  assert.equal(groups(report({ ...claude, credits: null }), now)[0].tickets, null)
})

test("an old report invalidates even the longer-lived Claude readings", () => {
  const snapshot = change({ provider: "claude", plan: "max20" })
  const later = now + 660_000
  assert.equal(groups(snapshot, later)[0].left, null)
  assert.deepEqual(alerts(snapshot, { ...snapshot, accounts: [{ ...snapshot.accounts[0], state: "signin" }] }, later), [])
})

test("a Codex cooldown keeps fresh usage, tickets and low/recovered transitions", () => {
  const ok = report(account)
  const cooldown = change({ state: "unavailable", session: limit(0), credits: 3 })
  const [group] = groups(cooldown, now)
  assert.deepEqual([group.left, group.capacity, group.tickets], [70, 100, 3])
  assert.equal(group.accounts[0].state, "unavailable")
  assert.equal(alerts(ok, cooldown, now)[0].title, "Quota low")
  assert.equal(alerts(cooldown, ok, now)[0].title, "Quota recovered")
  assert.deepEqual(alerts(cooldown, cooldown, now), [])
  const missing = change({ state: "unavailable", week: null, session: null, credits: null })
  assert.deepEqual(alerts(cooldown, missing, now), [])
  assert.deepEqual(alerts(missing, cooldown, now), [])
  for (const [snapshot, at] of [[cooldown, now + 420_000], [missing, now]]) {
    const [unknown] = groups(snapshot, at)
    assert.deepEqual([unknown.left, unknown.tickets], [null, null])
  }
})

test("a Codex report with only tickets has no weekly total", () => {
  const tickets = change({ state: "untracked", session: null, week: null, credits: 3, creditExpiries: [now - 50, now + 50] })
  const [group] = groups(tickets, now)
  assert.deepEqual([group.tickets, group.partial, group.left], [2, true, null])
  assert.equal(groups(tickets, now + 420_000)[0].tickets, null)
})

test("menu bar rows keep their provider positions, including partial and missing totals", () => {
  const claude = { ...account, provider: "claude", plan: "max20" }
  const ag = { ...account, provider: "antigravity", models: [limit(41)] }
  const snapshot = report(ag, claude, { ...claude, plan: null }, account, { ...account, week: limit(78) })
  assert.deepEqual(traySummary(snapshot, now), {
    title: "Codex 148% · Claude 70%+ · Antigravity 41%",
    lines: [
      { provider: "codex", value: "148%" },
      { provider: "claude", value: "70%+" },
      { provider: "antigravity", value: "41%" },
    ],
  })
  assert.deepEqual(traySummary(report(ag, account), now).lines[1], { provider: "claude", value: "—" })
  assert.deepEqual(traySummary(report(), now).lines, [])
  assert.deepEqual(traySummary(snapshot, now + 660_000).lines, [])
})

test("account names shorten common inboxes unless they collide", () => {
  const row = (email, alias) => ({ name: "shared", details: { email }, alias })
  const a = row("riley@Gmail.com")
  const b = row("riley@outlook.com")
  assert.deepEqual(accountNames([a]), ["riley"])
  assert.deepEqual(accountNames([a, b]), ["riley@Gmail.com", "riley@outlook.com"])
  assert.deepEqual(accountNames([a, row("other@gmail.com", "RILEY")]), ["riley@Gmail.com", "RILEY"])
  assert.deepEqual(accountNames([row("riley@custom.org"), row("riley@gmail.com", "Work"), account]),
    ["riley@custom.org", "Work", "One"])
})

test("billing dates count local calendar days separately from quota resets", () => {
  const clock = new Date(2026, 11, 30, 23, 59).getTime()
  assert.equal(billingEvent({}, clock), null)
  assert.equal(billingEvent({ renewsOn: "2026-12-31" }, clock).label, "Renews tomorrow")
  assert.equal(billingEvent({ endsOn: "2027-01-03" }, clock).label, "Ends in 4 days")
  assert.equal(billingEvent({ changesOn: "2026-12-30", nextTier: "Pro" }, clock).label, "Switches to Pro today")
  assert.match(billingEvent({ endsOn: "2026-12-28" }, clock).label, /^Ended /)
  assert.match(billingEvent({ renewsOn: "2026-12-28" }, clock).label, /unconfirmed/)
})
