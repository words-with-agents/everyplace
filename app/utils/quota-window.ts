const week = 7 * 86_400_000

/** Estimate exhaustion only when the pace so far would drain this weekly allowance before renewal. */
export function quotaWindow(limit: { left: number; renews: number | null }, now: number) {
  const end = limit.renews
  if (end === null || end <= now || end - now > week) return
  const start = end - week
  const elapsed = now - start
  const used = 100 - limit.left
  const estimate = used > 0 && elapsed > 0 ? start + elapsed * 100 / used : end
  return { start, end, out: estimate < end ? estimate : null }
}
