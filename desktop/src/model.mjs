// Weekly estimates relative to a 20× account. Pro Max uses relative price.
const providers = {
  codex: { name: "Codex", weights: { pro: 1, plus: 0.05, promax: 2.5 } },
  claude: { name: "Claude", weights: { max20: 1, max5: 0.25, pro: 0.05, team: 0.05 } },
  antigravity: { name: "Antigravity" },
  anthropic: { name: "Anthropic API" },
}

export function reportStale(updatedAt, now) {
  return now - updatedAt > 600_000
}

export function stale(account, now, updatedAt = now) {
  return reportStale(updatedAt, now) || now - account.checkedAt > (account.provider === "claude" ? 1_200_000 : 360_000)
}

// Codex can be unavailable for new turns while still reporting fresh limits.
export function hasReading(account) {
  if (account.state === "ready") return true
  if (account.provider !== "codex") return false
  if (account.state === "untracked") return account.credits != null
  return account.state === "unavailable" && (account.week != null || account.session != null || account.credits != null)
}

function current(limit, now) {
  return limit && (limit.renews === null || limit.renews > now)
}

export function ticketsLeft(account, now) {
  const expired = account.creditExpiries?.filter(time => time <= now).length ?? 0
  return Math.max(0, account.credits - expired)
}

function lowestModel(account) {
  return account.models.reduce((low, model) => !low || model.left < low.left ? model : low, null)
}

export function groups(snapshot, now) {
  const result = []
  for (const [provider, { name, weights }] of Object.entries(providers)) {
    const accounts = snapshot.accounts.filter(a => a.provider === provider)
    if (!accounts.length) continue

    let left = null, capacity = 0, renews = null, tickets = null
    let partial = false, missingTickets = false
    for (const a of accounts) {
      const fresh = hasReading(a) && !stale(a, now, snapshot.updatedAt)
      if (provider === "codex" || provider === "claude") {
        if (fresh && a.credits != null) tickets = (tickets ?? 0) + ticketsLeft(a, now)
        else missingTickets = true
      }
      const ag = provider === "antigravity"
      const weight = ag ? 1 : weights?.[a.plan]
      const limit = ag ? lowestModel(a) : a.week
      if (!fresh || !weight || !current(limit, now)) {
        partial = true
        continue
      }
      left = (left ?? 0) + limit.left * weight
      capacity += 100 * weight
      if (limit.renews && (!renews || limit.renews < renews)) renews = limit.renews
    }
    result.push({ provider, name, accounts, left, capacity, renews, partial, tickets, missingTickets })
  }
  return result
}

export function percent(n) {
  return n > 0 && n < 1 ? "<1%" : Math.round(n) + "%"
}

export function traySummary(snapshot, now) {
  const totals = new Map(groups(snapshot, now).filter(g => g.left !== null)
    .map(g => [g.provider, percent(g.left) + (g.partial ? "+" : "")]))
  const title = Array.from(totals, ([id, value]) => providers[id].name + " " + value).join(" · ")
  const lines = totals.size ? ["codex", "claude", "antigravity"].map(provider => ({ provider, value: totals.get(provider) ?? "—" })) : []
  return { title, lines }
}

function lowLimits(account, now) {
  const limits = account.provider === "antigravity" ? account.models : [account.week, account.session]
  return limits.filter(limit => current(limit, now) && limit.left <= 10)
}

export function alerts(previous, next, now) {
  if (previous?.status !== "ready" || next.status !== "ready" || next.server !== previous.server) return []
  const notices = []
  const staleBaseline = reportStale(previous.updatedAt, now)
  for (const a of next.accounts) {
    const old = previous.accounts.find(row => row.provider === a.provider && row.id === a.id)
    if (!old || stale(a, now, next.updatedAt) || stale(old, previous.updatedAt)) continue
    const body = providers[a.provider].name + " · " + a.name
    if (a.state === "signin" && old.state !== "signin") notices.push({ title: "Sign in again", body })
    if (staleBaseline || !hasReading(a) || !hasReading(old)) continue

    const before = lowLimits(old, previous.updatedAt)
    const after = lowLimits(a, now)
    if (!before.length && after.length) notices.push({ title: "Quota low", body })
    if (before.length && !after.length && before.every(limit => {
      const updated = limit === old.week ? a.week : limit === old.session ? a.session : a.models.find(m => m.name === limit.name)
      return current(updated, now)
    })) notices.push({ title: "Quota recovered", body })
  }
  return notices
}

const inbox = /@(?:gmail|googlemail|outlook|hotmail|live|msn|yahoo|icloud|me|mac|aol|protonmail)\.com$|@proton\.me$/i

function shortName(account) {
  return account.alias || account.details?.email?.replace(inbox, "") || account.name
}

export function accountNames(accounts) {
  const names = accounts.map(shortName)
  if (names.length < 2 || !accounts.some(a => a.details?.email && !a.alias)) return names
  const counts = new Map()
  for (const name of names) {
    const key = name.toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return names.map((name, i) => {
    const { alias, details } = accounts[i]
    return !alias && details?.email && counts.get(name.toLowerCase()) > 1 ? details.email : name
  })
}

const calendar = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" })

export function billingEvent(details, now) {
  const day = details?.endsOn || details?.changesOn || details?.renewsOn
  if (!day) return null
  const local = new Date(now)
  const today = Date.UTC(local.getFullYear(), local.getMonth(), local.getDate())
  const days = (Date.parse(day) - today) / 86_400_000
  const date = calendar.format(Date.parse(day))
  if (days < 0) {
    const label = details.endsOn ? "Ended " + date : details.changesOn ? "Tier unconfirmed" : "Renewal unconfirmed"
    return { label, date, past: true }
  }
  const action = details.endsOn ? "Ends" : details.changesOn ? (details.nextTier ? "Switches to " + details.nextTier : "Plan changes") : "Renews"
  const when = days === 0 ? "today" : days === 1 ? "tomorrow" : "in " + days + " days"
  return { label: action + " " + when, date, exact: action + " " + date }
}
