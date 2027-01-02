import * as v from "valibot"

/** The filter chips of the History view. */
export const historyAreas = ["config", "skills", "computers", "teleproxy", "tasks", "access"] as const
export type HistoryArea = typeof historyAreas[number]

/** The most history a workspace keeps. Nothing is removed on its own: bulk types stop recording at the quota. */
export const HISTORY_QUOTA = 25 * 1024 ** 3
/** The share of the quota at which the History view warns. */
export const HISTORY_WARNING = 0.8

export interface HistoryDefinition<Schema extends v.GenericSchema = v.GenericSchema> {
  /** The version of `data` written today. Raise it with an `upgrade` when the shape changes. */
  v: number
  area: HistoryArea
  schema: Schema
  /** What happened, without the subject's name, as in "Edited v11 → v14". */
  text(data: v.InferOutput<Schema>): string
  /** Turns `data` written at version `from` into the current shape. Old rows stay as written and upgrade on read. */
  upgrade?(data: unknown, from: number): unknown
  /** Several of these from one actor on one subject within ten minutes become one row. */
  merge?(previous: v.InferOutput<Schema>, next: v.InferOutput<Schema>): v.InferOutput<Schema> | null
  /** Recorded in bulk: stops at the quota, while configuration changes keep being recorded. */
  volume?: boolean
}

export function defineHistory<Schema extends v.GenericSchema>(definition: HistoryDefinition<Schema>) {
  return definition
}

const kind = v.picklist(["skill", "connection", "script", "instruction"])
const version = v.pipe(v.number(), v.integer(), v.minValue(0))
const count = v.pipe(v.number(), v.integer(), v.minValue(0))
const name = v.pipe(v.string(), v.maxLength(200))
const fields = v.pipe(v.array(name), v.maxLength(20))
const empty = v.strictObject({})
const plural = (n: number, word: string) => `${n.toLocaleString("en")} ${word}${n === 1 ? "" : "s"}`
const times = (n: number | undefined) => n && n > 1 ? ` ×${n}` : ""
const list = (items: string[]) => items.join(", ")

const edit = v.object({ kind, from: version, to: version, count: v.optional(count) })
const changed = v.object({ fields, count: v.optional(count) })
const mergeEdit = (previous: v.InferOutput<typeof edit>, next: v.InferOutput<typeof edit>) =>
  previous.to === next.from ? { ...next, from: previous.from, count: (previous.count ?? 1) + 1 } : null
const mergeFields = (previous: v.InferOutput<typeof changed>, next: v.InferOutput<typeof changed>) =>
  ({ fields: [...new Set([...previous.fields, ...next.fields])], count: (previous.count ?? 1) + 1 })

export const historyTypes = {
  "item.created": defineHistory({
    v: 1, area: "config", schema: v.object({ kind, version }),
    text: d => `Added ${d.kind}`,
  }),
  "item.updated": defineHistory({
    v: 1, area: "config", schema: edit, merge: mergeEdit,
    text: d => `Edited ${d.kind} v${d.from} → v${d.to}${times(d.count)}`,
  }),
  "item.deleted": defineHistory({
    v: 1, area: "config", schema: v.object({ kind }),
    text: d => `Removed ${d.kind}`,
  }),
  "item.targets.changed": defineHistory({
    v: 1, area: "config", schema: v.object({ agent: name, enabled: v.nullable(v.boolean()), machine: v.optional(name) }),
    text: d => `${d.enabled === null ? "Back to the default" : d.enabled ? "Turned on" : "Turned off"} for ${d.agent}${d.machine ? ` on ${d.machine}` : ""}`,
  }),
  "skill.action": defineHistory({
    v: 1, area: "skills", schema: v.object({ action: name, version: v.optional(version) }),
    text: d => `${d.action[0]!.toUpperCase()}${d.action.slice(1)}${d.version ? ` v${d.version}` : ""}`,
  }),
  "workspace.updated": defineHistory({
    v: 1, area: "config", schema: changed, merge: mergeFields,
    text: d => `Changed ${list(d.fields)}${times(d.count)}`,
  }),
  "workspace.sync.requested": defineHistory({
    v: 1, area: "computers", schema: empty,
    text: () => "Asked every computer to sync",
  }),
  "models.changed": defineHistory({
    v: 1, area: "config", schema: v.object({ target: name, removed: v.boolean() }),
    text: d => `${d.removed ? "Removed" : "Set"} the ${d.target} model setting`,
  }),
  "pairing.created": defineHistory({
    v: 1, area: "computers", schema: v.object({ skillsOnly: v.boolean() }),
    text: d => `Approved a ${d.skillsOnly ? "skills-only " : ""}pairing`,
  }),
  "machine.paired": defineHistory({
    v: 1, area: "computers", schema: v.object({ skillsOnly: v.boolean() }),
    text: d => `Paired${d.skillsOnly ? " for skills only" : ""}`,
  }),
  "machine.removed": defineHistory({
    v: 1, area: "computers", schema: empty,
    text: () => "Removed",
  }),
  "machine.updated": defineHistory({
    v: 1, area: "computers", schema: changed, merge: mergeFields,
    text: d => `Changed ${list(d.fields)}${times(d.count)}`,
  }),
  "machine.primary.changed": defineHistory({
    v: 1, area: "computers", schema: v.object({ primary: v.boolean() }),
    text: d => d.primary ? "Made primary" : "No longer primary",
  }),
  "machine.doctor.requested": defineHistory({
    v: 1, area: "computers", schema: empty,
    text: () => "Asked for a doctor report",
  }),
  "access.agents.changed": defineHistory({
    v: 1, area: "access", schema: v.object({ access: v.picklist(["off", "read", "publish"]) }),
    text: d => ({ off: "Turned agent access off", read: "Let agents read", publish: "Let agents read and publish" })[d.access],
  }),
  "access.usage.changed": defineHistory({
    v: 1, area: "access", schema: v.object({ enabled: v.boolean() }),
    text: d => `${d.enabled ? "Let" : "Stopped letting"} agents read usage`,
  }),
  "access.sessions.changed": defineHistory({
    v: 1, area: "access", schema: v.object({ enabled: v.boolean() }),
    text: d => `Turned session sharing ${d.enabled ? "on" : "off"}`,
  }),
  "access.memory.changed": defineHistory({
    v: 1, area: "access", schema: v.object({ enabled: v.boolean() }),
    text: d => d.enabled ? "Returned agent memory to each computer's setting" : "Turned agent memory off",
  }),
  "access.actions.changed": defineHistory({
    v: 1, area: "access", schema: v.object({ granted: v.boolean() }),
    text: d => `${d.granted ? "Granted" : "Revoked"} GitHub Actions access`,
  }),
  "teleproxy.endpoint.changed": defineHistory({
    v: 1, area: "teleproxy", schema: v.object({ hostname: v.nullable(name) }),
    text: d => d.hostname ? `Set the endpoint to ${d.hostname}` : "Removed the endpoint",
  }),
  "teleproxy.reader.changed": defineHistory({
    v: 1, area: "teleproxy", schema: v.object({ created: v.boolean() }),
    text: d => d.created ? "Created a read key" : "Revoked the read key",
  }),
  "teleproxy.fallback.changed": defineHistory({
    v: 1, area: "teleproxy", schema: v.object({ revision: version, rules: count }),
    text: d => `Changed the Claude fallback to ${plural(d.rules, "rule")} (revision ${d.revision})`,
  }),
  "teleproxy.reset.requested": defineHistory({
    v: 1, area: "teleproxy", schema: v.object({ request: name }),
    text: () => "Asked for a quota reset",
  }),
  "teleproxy.reset.finished": defineHistory({
    v: 1, area: "teleproxy", schema: v.object({ request: name, outcome: v.picklist(["applied", "not_applied", "unconfirmed"]) }),
    text: d => ({ applied: "Quota reset applied", not_applied: "Quota reset not applied", unconfirmed: "Quota reset unconfirmed" })[d.outcome],
  }),
  "teleproxy.account.changed": defineHistory({
    v: 1, area: "teleproxy", schema: v.object({ from: v.nullable(name), to: v.nullable(name) }),
    text: d => !d.from ? `Added, ${d.to}` : !d.to ? "Removed from the pool" : `${d.from} → ${d.to}`,
  }),
  "teleproxy.hourly": defineHistory({
    v: 1, area: "teleproxy", volume: true, schema: v.object({ hour: count, ok: count, failed: count }),
    text: d => `${plural(d.ok + d.failed, "request")}${d.failed ? `, ${d.failed.toLocaleString("en")} failed` : ""} in the hour`,
  }),
  "task.created": defineHistory({
    v: 1, area: "tasks", schema: empty,
    text: () => "Created",
  }),
  "task.updated": defineHistory({
    v: 1, area: "tasks", schema: changed, merge: mergeFields,
    text: d => `Changed ${list(d.fields)}${times(d.count)}`,
  }),
  "task.deleted": defineHistory({
    v: 1, area: "tasks", schema: empty,
    text: () => "Removed",
  }),
  "task.run.requested": defineHistory({
    v: 1, area: "tasks", schema: empty,
    text: () => "Asked to run now",
  }),
  "webhook.created": defineHistory({
    v: 1, area: "tasks", schema: v.object({ provider: name }),
    text: d => `Created a ${d.provider} webhook`,
  }),
  "webhook.updated": defineHistory({
    v: 1, area: "tasks", schema: v.object({ enabled: v.boolean() }),
    text: d => d.enabled ? "Turned the webhook on" : "Turned the webhook off",
  }),
  "webhook.token.rotated": defineHistory({
    v: 1, area: "access", schema: empty,
    text: () => "Rotated the webhook token",
  }),
  "webhook.deleted": defineHistory({
    v: 1, area: "tasks", schema: empty,
    text: () => "Removed the webhook",
  }),
} satisfies Record<string, HistoryDefinition>

export type HistoryType = keyof typeof historyTypes
export type HistoryData<T extends HistoryType> = v.InferOutput<typeof historyTypes[T]["schema"]>

/** A row as stored, before its data is read. */
export interface StoredHistory {
  id: string
  at: number
  type: string
  v: number
  subject: string | null
  label: string | null
  actor: string
  machineId: string | null
  data: unknown
}

/** A row ready to show. A type this build doesn't know, or data it can't read, comes back as `$unknown` with its raw data. */
export interface HistoryEntry extends Omit<StoredHistory, "data"> {
  area: HistoryArea | null
  text: string
  data: unknown
}

export function readHistory(row: StoredHistory, types: Record<string, HistoryDefinition> = historyTypes): HistoryEntry {
  const definition = Object.hasOwn(types, row.type) ? types[row.type] : undefined
  const raw = { ...row, area: definition?.area ?? null, text: row.type, type: "$unknown", data: { type: row.type, v: row.v, data: row.data } }
  if (!definition || row.v > definition.v) return raw
  const data = row.v < definition.v && definition.upgrade ? definition.upgrade(row.data, row.v) : row.data
  const parsed = v.safeParse(definition.schema, data)
  if (!parsed.success) return raw
  return { ...row, v: definition.v, area: definition.area, data: parsed.output, text: definition.text(parsed.output) }
}
