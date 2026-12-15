// Claude may hide grants on a particular client even when the web app lists them.
export function claudeResets(bank, now = Date.now()) {
  if (!Array.isArray(bank?.grants)) return {}
  if (bank.eligible === false && bank.ineligible_reason === "no_grant" && !bank.grants.length)
    return { credits: 0, creditExpiries: [] }
  if (bank.eligible !== true) return {}
  let credits = 0
  const creditExpiries = []
  const kinds = new Set()
  for (const grant of bank.grants) {
    const left = grant?.resets_left
    if (!Number.isSafeInteger(left) || left < 0) return {}
    if (!left || grant.paused) continue
    const end = grant.ends_at == null ? null : Date.parse(grant.ends_at)
    if (Number.isNaN(end)) return {}
    if ((end !== null && end <= now) || Date.parse(grant.starts_at) > now) continue
    credits += left
    if (!Number.isSafeInteger(credits)) return {}
    if (end !== null) creditExpiries.push(...Array(Math.min(left, 100)).fill(end))
    const limits = Array.isArray(grant.clears) ? grant.clears : []
    kinds.add(limits.includes("seven_day_overage_included") ? "Fable"
      : limits.includes("seven_day") ? "Weekly" : limits.includes("five_hour") ? "5-hour" : null)
  }
  const [kind] = kinds
  return { credits, creditExpiries: creditExpiries.sort((a, b) => a - b).slice(0, 100),
    ...(kinds.size === 1 && kind && { creditKind: kind }) }
}
