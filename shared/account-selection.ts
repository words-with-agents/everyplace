import * as v from "valibot"

/** An account folder name in the Everyplace account pool. `auto` is the default mode, so it is never an account. */
export const accountAlias = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9_-]{0,47}$/), v.check(alias => alias !== "auto"))

/** The account each provider uses on one computer. A provider that is missing uses Auto. */
export const AccountSelection = v.strictObject({
  claude: v.optional(accountAlias),
  codex: v.optional(accountAlias),
})
export type AccountSelection = v.InferOutput<typeof AccountSelection>

const timestamp = v.pipe(v.number(), v.safeInteger(), v.minValue(0))
export const AccountQuotaWindow = v.strictObject({
  left: v.pipe(v.number(), v.minValue(0), v.maxValue(100)),
  renews: timestamp,
})
export const AccountQuota = v.strictObject({
  alias: accountAlias,
  session: v.optional(AccountQuotaWindow),
  week: v.optional(AccountQuotaWindow),
})
export type AccountQuota = v.InferOutput<typeof AccountQuota>

/** Short quota hint for an account option, picking the tighter active window (e.g. "5h 40% left"). */
export function formatAccountQuotaHint(quota: Pick<AccountQuota, "session" | "week"> | undefined, now: number): string | undefined {
  if (!quota) return undefined
  const session = quota.session && quota.session.renews > now ? quota.session : undefined
  const week = quota.week && quota.week.renews > now ? quota.week : undefined
  if (!session && !week) return undefined
  let pick: { label: "5h" | "7d"; left: number }
  if (!session) pick = { label: "7d", left: week!.left }
  else if (!week) pick = { label: "5h", left: session.left }
  else if (session.left === 0 && week.left === 0)
    pick = week.renews > session.renews ? { label: "7d", left: 0 } : { label: "5h", left: 0 }
  else pick = week.left < session.left ? { label: "7d", left: week.left } : { label: "5h", left: session.left }
  return `${pick.label} ${Math.round(pick.left)}% left`
}

/** Names of full computers in a workspace currently pinned to one provider account. */
export function pinnedComputers(
  machines: readonly { name: string; skillsOnly?: boolean; accountSelection?: AccountSelection | null }[],
  provider: string,
  alias: string,
): string[] {
  if (provider !== "claude" && provider !== "codex") return []
  return machines
    .filter(machine => !machine.skillsOnly && machine.accountSelection?.[provider] === alias)
    .map(machine => machine.name)
}
