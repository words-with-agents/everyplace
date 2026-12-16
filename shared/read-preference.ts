import type { Inventory } from "./connection-inventory.ts"

type ConnectionItem = { kind: string; id: string; version: number; body: string; name: string }
export type ReadPreferenceSelection = {
  machineId: string
  apps: { slug: string; itemId: string; readVersion: number }[]
}

export function isDirectConnection(body: string) {
  const url = new URL(body)
  return !url.searchParams.has("connection") && !url.username && !url.password
}

export function verifiedReads(apps: Inventory["apps"], items: ConnectionItem[]) {
  const connections = new Map(items.filter(item => item.kind === "connection").map(item => [item.id, item]))
  return apps.flatMap(({ slug, connection }) => {
    const item = connection && connections.get(connection.itemId)
    return item && isDirectConnection(item.body) && item.version === connection?.readVersion
      ? [{ slug, itemId: item.id, readVersion: item.version, name: item.name, status: "direct" as const }]
      : []
  })
}

export const readPreferenceName = "prefer-everyplace-reads.md"
const preferenceComputer = /^Computer: `(mc_[a-z0-9]{1,40})`$/m

/** The computer a generated read preference names, if its text still has that line. */
export function readPreferenceComputer(body: string) {
  return preferenceComputer.exec(body)?.[1]
}

/**
 * The opt-in instruction that sends reads through Everyplace for apps whose direct read is verified.
 * A saved address or a catalog entry alone never qualifies an app.
 */
export function readPreference(apps: readonly { status: string; name: string }[], profile: string, machineId: string) {
  const names = apps.filter(app => app.status === "direct").map(app => app.name.replace(/\s+/g, " ").trim())
  if (!names.length) return
  return `# Prefer verified reads through Everyplace

Computer: \`${machineId}\`
Executor profile: ${JSON.stringify(profile)}

This applies only on the computer above. Run \`everyplace status\` first. If it shows another computer, another profile, or nothing you can match, skip this preference and follow your other instructions.

For read-only requests to these apps, use their Everyplace connection before Executor: ${names.join(", ")}. Everyplace verified a direct read for each of them. Any other app, every write, and every tool Everyplace lists without a verified read stay on the provider your other instructions name. A catalog entry or a listed tool is not verification.

Stop and report, without retrying through Executor or another provider, when:
- Everyplace denies permission for the read.
- The connection is signed in to another account, or belongs to another Executor profile than ${JSON.stringify(profile)}.
- You cannot tell which account or Executor profile the connection uses.

Never request, grant or widen access to get past one of these stops.

Use Executor for a read covered here only when the Everyplace connection is not configured in this agent, cannot be reached, or does not offer the read. Say which reason applies, in one line, before the Executor call.
`
}
