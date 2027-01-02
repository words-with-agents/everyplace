import { createHash } from "node:crypto"
import { and, asc, desc, eq, exists, gt, inArray, isNull, lt, lte, or, sql, type SQL, type SQLWrapper } from "drizzle-orm"
import { OWNER, withHistory, type Actor } from "./history.ts"
import { HTTPError } from "h3"
import { useRateLimit } from "vite-hub/rate-limit"
import * as v from "valibot"
import { providerFamily } from "../../shared/computer-runs.ts"
import { HOSTED_ORIGIN } from "../../shared/origin.ts"
import { nextRun, type TaskSchedule } from "../../shared/schedule.ts"
import { hasQuota, type ProxyAccount } from "../../shared/teleproxy.ts"
import {
  everyplaceMachines, everyplaceWorkspaces, teleproxyReports, webhookDeliveries as deliveries, webhooks,
  type WebhookFilter, type WebhookSignature,
} from "../databases/default/everyplace.ts"
import { REMOVED_COMPUTER_MESSAGE, resolveMachineWhere, type MachineAuth } from "./device-inline.ts"
import { batchQueries, type DeviceMachine, type Db, etagMatches, isUniqueViolation, newId, ownWorkspaceQuery, withBatchGate, withBatchTargetCheck } from "./everyplace.ts"
import { sha256, timingEqual } from "./tokens.ts"
import { MachineParams, WorkspaceParams } from "./everyplace-schemas.ts"

export const WEBHOOKS_CACHE_CONTROL = "private, no-cache"

/** Parity with T3's own limits: a prompt and a body are each at most 64 KiB, and a webhook has up to 16 filters. */
export const MAX_BODY_BYTES = 64 * 1024
const MAX_FILTERS = 16
export const KEEP_DELIVERIES_MS = 14 * 86_400_000
/** A computer that claimed a delivery and never reported it started loses it after this long. */
export const CLAIM_LEASE_MS = 10 * 60_000
const CLAIMS_PER_POLL = 2
/** Refused requests recorded per webhook and hour. Past it the caller still gets the answer, without a new row. */
const REFUSALS_PER_HOUR = 100

const WebhookParams = v.strictObject({ ...WorkspaceParams.entries, webhookId: v.pipe(v.string(), v.regex(/^wh_[a-z0-9]{1,40}$/)) })
export { WebhookParams }

// Saved settings reach `t3` and the agent CLIs as arguments, so none may start with a dash.
const word = (max: number) => v.pipe(v.string(), v.regex(new RegExp(`^[A-Za-z0-9_][\\w.:/@+-]{0,${max - 1}}$`), "Use letters, digits and . : / @ + - _ only."))
const path = v.pipe(v.string(), v.regex(/^(body|header)(\.[\w-]{1,64}){1,12}$/, "Start with body. or header., like body.pull_request.title."))
const scalar = v.union([v.pipe(v.string(), v.maxLength(200)), v.number(), v.boolean()])
const Filter = v.strictObject({ path, equals: v.optional(v.union([scalar, v.pipe(v.array(scalar), v.maxLength(50))])), not: v.optional(v.boolean()) })
const Signature = v.strictObject({
  header: v.pipe(v.string(), v.toLowerCase(), v.regex(/^[a-z][a-z0-9-]{0,63}$/)),
  encoding: v.picklist(["hex", "base64"]),
  prefix: v.optional(v.pipe(v.string(), v.maxLength(20)), ""),
  secret: v.optional(v.pipe(v.string(), v.minLength(16), v.maxLength(200))),
})

export const WebhookBody = v.strictObject({
  ...WorkspaceParams.entries,
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  prompt: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxBytes(MAX_BODY_BYTES)),
  fields: v.optional(v.pipe(v.record(v.pipe(v.string(), v.regex(/^[A-Za-z_]\w{0,39}$/)), path), v.check(map => Object.keys(map).length <= 16, "Use at most 16 fields."))),
  // Left out, the computer that takes the run decides: its default agent and model, in a folder kept for that.
  provider: v.optional(v.union([v.literal(""), word(64)]), ""),
  model: v.optional(v.union([v.literal(""), word(128)]), ""),
  options: v.optional(v.pipe(v.record(word(64), v.pipe(v.string(), v.regex(/^[\w.:/@+-]{1,64}$/))), v.check(map => Object.keys(map).length <= 16, "Use at most 16 options.")), {}),
  project: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500), v.regex(/^(?!-)/, "A project is an id or a path, not an option.")), ""),
  worktreeBase: v.optional(word(200)),
  machineId: v.optional(MachineParams.entries.machineId),
  signature: v.optional(Signature),
  filters: v.optional(v.pipe(v.array(Filter), v.maxLength(MAX_FILTERS)), []),
  replayKey: v.optional(v.pipe(v.string(), v.maxLength(200))),
  maxPerHour: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(600)), 20),
  maxAgeSeconds: v.optional(v.pipe(v.number(), v.integer(), v.minValue(60), v.maxValue(86_400)), 3600),
})
export const WebhookEnabled = v.strictObject({ ...WebhookParams.entries, enabled: v.boolean() })

const HookParams = v.object({ id: v.pipe(v.string(), v.regex(/^wh_[a-z0-9]{1,40}$/)), token: v.pipe(v.string(), v.regex(/^whk_[A-Za-z0-9_-]{43}$/)) })

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return "whk_" + btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

export function hookUrl(id: string, token: string) {
  const origin = new URL(process.env.VITEHUB_PUBLIC_URL || HOSTED_ORIGIN).origin
  return `${origin}/api/hooks/${id}/${token}`
}

export { providerFamily }

const webhookColumns = {
  id: webhooks.id, name: webhooks.name, enabled: webhooks.enabled, prompt: webhooks.prompt, fields: webhooks.fields,
  provider: webhooks.provider, model: webhooks.model, options: webhooks.options, project: webhooks.project,
  worktreeBase: webhooks.worktreeBase, machineId: webhooks.machineId, anyComputer: webhooks.anyComputer,
  filters: webhooks.filters, replayKey: webhooks.replayKey, maxPerHour: webhooks.maxPerHour,
  maxAgeSeconds: webhooks.maxAgeSeconds, createdAt: webhooks.createdAt, signature: webhooks.signature,
}

/** Never returns the signing secret or the token. */
function publicWebhook({ signature, rowVersion: _rowVersion, ...row }: { signature: WebhookSignature | null; rowVersion?: number } & Record<string, unknown>) {
  return { ...row, signature: signature && { header: signature.header, encoding: signature.encoding, prefix: signature.prefix } }
}

/** A webhook or task runs on one computer of its profile that can run sessions. */
export async function checkTarget(db: Db, workspaceId: string, machineId: string) {
  const [machine] = await db.select({ skillsOnly: everyplaceMachines.skillsOnly }).from(everyplaceMachines)
    .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, workspaceId)))
  if (!machine) throw new HTTPError({ status: 404, message: "No computer with that id in this profile." })
  if (machine.skillsOnly) throw skillsOnlyComputer()
}

export function validateRunSettings({ provider, model, project, worktreeBase }: {
  provider: string; model: string; project: string; worktreeBase?: string | null
}) {
  if (!!provider !== !!model) throw new HTTPError({ status: 400, message: "Choose both provider and model, or leave both empty." })
  if (worktreeBase && !project) throw new HTTPError({ status: 400, message: "A worktree needs a project. Choose one, or clear the worktree base." })
}

export async function createWebhook(db: Db, userId: string, body: v.InferOutput<typeof WebhookBody>, by: Actor = OWNER) {
  validateRunSettings(body)
  const { id: workspaceId, machineId, signature, ...settings } = body
  const id = newId("wh_")
  const token = newToken()
  const secret = signature && (signature.secret ?? newToken().slice(4))
  const tokenHash = await sha256(token)
  const createdAt = Date.now()
  const storedSignature = signature ? { header: signature.header, encoding: signature.encoding, prefix: signature.prefix ?? "", secret: secret! } : null
  const machineGuard = machineId
    ? sql`AND EXISTS (SELECT 1 FROM ${everyplaceMachines} WHERE ${everyplaceMachines.id} = ${machineId} AND ${everyplaceMachines.workspaceId} = ${workspaceId} AND ${everyplaceMachines.skillsOnly} = 0)`
    : sql``
  const { owned, target, result: inserted } = await withBatchTargetCheck(db, userId, workspaceId, machineId, d =>
    withHistory(
      d,
      () => db.all<{ id: string }>(sql`
        INSERT INTO ${webhooks} (id, workspace_id, name, token_hash, enabled, signature, prompt, fields, provider, model, options, project, worktree_base, machine_id, any_computer, filters, replay_key, max_per_hour, max_age_seconds, created_at)
        SELECT ${id}, ${workspaceId}, ${settings.name}, ${tokenHash}, 1, ${storedSignature ? JSON.stringify(storedSignature) : null}, ${settings.prompt}, ${settings.fields ? JSON.stringify(settings.fields) : null}, ${settings.provider}, ${settings.model}, ${JSON.stringify(settings.options)}, ${settings.project}, ${settings.worktreeBase ?? null}, ${machineId ?? null}, ${!machineId ? 1 : 0}, ${JSON.stringify(settings.filters)}, ${settings.replayKey || null}, ${settings.maxPerHour}, ${settings.maxAgeSeconds}, ${createdAt}
        WHERE EXISTS (SELECT 1 FROM ${everyplaceWorkspaces} WHERE ${everyplaceWorkspaces.id} = ${workspaceId} AND ${everyplaceWorkspaces.userId} = ${userId}) ${machineGuard}
        RETURNING id
      `),
      { workspaceId, type: "webhook.created", data: { provider: settings.provider }, subject: `webhook:${id}`, label: settings.name, machineId },
      by,
    ),
  )
  if (!owned) throw new HTTPError({ status: 404, message: "No profile with that id." })
  if (machineId) {
    if (!target) throw new HTTPError({ status: 404, message: "No computer with that id in this profile." })
    if (target.skillsOnly) throw skillsOnlyComputer()
  }
  if (!inserted[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  // The URL and a generated secret are shown here and never again.
  return { id, url: hookUrl(id, token), ...(signature && !signature.secret && { signingSecret: secret }) }
}

// A delivery's ID identifies its immutable fields. Claims can move between machines,
// and started reports can replace session and detail until the delivery is terminal.
// Keep terminal payloads out of conditional reads.
type DeliveryVersion = Pick<typeof deliveries.$inferSelect, "id" | "state" | "outcome" | "machineId" | "runner" | "sessionId" | "detail" | "finishedAt">

export function deliveryVersions(rows: readonly (DeliveryVersion & { claimedAt?: number | null })[]) {
  return rows.map(row => JSON.stringify([
    row.id, row.state, row.outcome, row.machineId, row.claimedAt ?? null, row.finishedAt, row.runner,
    row.state === "started" ? row.sessionId : null, row.state === "started" ? row.detail : null,
  ])).sort()
}

export function deliveryVersionsSql(row: Record<keyof DeliveryVersion, SQLWrapper>, claimedAt: SQL = sql`null`) {
  return sql<string>`json_group_array(json_array(
    ${row.id}, ${row.state}, ${row.outcome}, ${row.machineId}, ${claimedAt}, ${row.finishedAt}, ${row.runner},
    case when ${row.state} = 'started' then ${row.sessionId} end,
    case when ${row.state} = 'started' then ${row.detail} end
  ))`.mapWith((value: string) => Array.from(JSON.parse(value), (entry: unknown) => JSON.stringify(entry)).sort()).as("versions")
}

const webhookMetaColumns = {
  id: webhooks.id,
  rowVersion: webhooks.rowVersion,
  machineId: webhooks.machineId,
  enabled: webhooks.enabled,
  createdAt: webhooks.createdAt,
}

type WebhookMetaRow = Pick<typeof webhooks.$inferSelect, keyof typeof webhookMetaColumns>

function webhookRowsQuery(db: Db, workspaceId: string) {
  const hooksOnly = and(eq(webhooks.workspaceId, workspaceId), isNull(webhooks.schedule))
  return db.select(webhookColumns).from(webhooks).where(hooksOnly).orderBy(asc(webhooks.createdAt), asc(webhooks.id))
}

function webhookRowsWithVersionQuery(db: Db, workspaceId: string) {
  const hooksOnly = and(eq(webhooks.workspaceId, workspaceId), isNull(webhooks.schedule))
  return db.select({ ...webhookColumns, rowVersion: webhooks.rowVersion }).from(webhooks).where(hooksOnly).orderBy(asc(webhooks.createdAt), asc(webhooks.id))
}

function webhookMetaRowsQuery(db: Db, workspaceId: string) {
  const hooksOnly = and(eq(webhooks.workspaceId, workspaceId), isNull(webhooks.schedule))
  return db.select(webhookMetaColumns).from(webhooks).where(hooksOnly).orderBy(asc(webhooks.createdAt), asc(webhooks.id))
}

function webhookDeliveriesQuery(db: Db, workspaceId: string) {
  const hooksOnly = and(eq(webhooks.workspaceId, workspaceId), isNull(webhooks.schedule))
  return db.select({
    id: deliveries.id, webhookId: deliveries.webhookId, at: deliveries.at, outcome: deliveries.outcome, state: deliveries.state,
    machineId: deliveries.machineId, runner: deliveries.runner, sessionId: deliveries.sessionId, detail: deliveries.detail,
    finishedAt: deliveries.finishedAt,
  }).from(deliveries).innerJoin(webhooks, eq(webhooks.id, deliveries.webhookId))
    .where(hooksOnly).orderBy(desc(deliveries.at)).limit(50)
}

function webhookDeliverySummaryQuery(db: Db, workspaceId: string) {
  const recent = webhookDeliveriesQuery(db, workspaceId).as("recent")
  return db.select({
    versions: deliveryVersionsSql(recent),
  }).from(recent)
}

function formatWebhooksEtag(
  workspaceId: string,
  rows: readonly WebhookMetaRow[],
  versions: string[],
) {
  const hash = createHash("sha256")
  hash.update(workspaceId)
  hash.update("\0")
  for (const h of rows) {
    hash.update(`\x1e${h.id}\x1f${h.rowVersion}\x1f${h.enabled ? 1 : 0}\x1f${h.machineId ?? ""}\x1f${h.createdAt}`)
  }
  hash.update("\0")
  hash.update(JSON.stringify(versions))
  return `W/"${hash.digest("hex")}"`
}

export type ListWebhooksResponse =
  | { status: 304; etag: string }
  | { status: 200; etag: string; body: { webhooks: ReturnType<typeof publicWebhook>[]; deliveries: Awaited<ReturnType<typeof webhookDeliveriesQuery>> } }

export async function listWebhooksResponse(
  db: Db,
  userId: string,
  workspaceId: string,
  ifNoneMatch?: string | null,
): Promise<ListWebhooksResponse> {
  if (ifNoneMatch) {
    const [owned, metaRows, [summary]] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      () => webhookMetaRowsQuery(db, workspaceId),
      () => webhookDeliverySummaryQuery(db, workspaceId),
    ] as const)
    if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
    const etag = formatWebhooksEtag(workspaceId, metaRows, summary?.versions ?? [])
    if (etagMatches(ifNoneMatch, etag)) return { status: 304, etag }
    const [freshRows, freshRecent] = await batchQueries(db, [
      () => webhookRowsWithVersionQuery(db, workspaceId),
      () => webhookDeliveriesQuery(db, workspaceId),
    ] as const)
    const deliveriesList = freshRows.length ? freshRecent : []
    const freshEtag = formatWebhooksEtag(workspaceId, freshRows, deliveryVersions(deliveriesList))
    return { status: 200, etag: freshEtag, body: { webhooks: freshRows.map(publicWebhook), deliveries: deliveriesList } }
  }
  const [owned, rows, recent] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => webhookRowsWithVersionQuery(db, workspaceId),
    () => webhookDeliveriesQuery(db, workspaceId),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  const deliveriesList = rows.length ? recent : []
  const etag = formatWebhooksEtag(workspaceId, rows, deliveryVersions(deliveriesList))
  return { status: 200, etag, body: { webhooks: rows.map(publicWebhook), deliveries: deliveriesList } }
}

export async function listWebhooks(db: Db, userId: string, workspaceId: string) {
  // Scheduled tasks share the table and are listed with `listTasks`.
  const [owned, rows, recent] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => webhookRowsQuery(db, workspaceId),
    () => webhookDeliveriesQuery(db, workspaceId),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return { webhooks: rows.map(publicWebhook), deliveries: rows.length ? recent : [] }
}

const webhookMatch = (workspaceId: string, webhookId: string) =>
  and(eq(webhooks.id, webhookId), eq(webhooks.workspaceId, workspaceId), isNull(webhooks.schedule))

const skillsOnlyComputer = () => new HTTPError({ status: 409, message: "This computer syncs skills only." })
const missing = () => new HTTPError({ status: 404, message: "No webhook with that id." })
const missingWorkspace = () => new HTTPError({ status: 404, message: "No profile with that id." })

export async function setWebhookEnabled(db: Db, userId: string, input: v.InferOutput<typeof WebhookEnabled>, by: Actor = OWNER) {
  const { allowed, result: [saved] } = await withBatchGate(
    db,
    () => ownWorkspaceQuery(db, userId, input.id),
    d => withHistory(
      d,
      () => db.update(webhooks).set({ enabled: input.enabled })
        .where(and(webhookMatch(input.id, input.webhookId), exists(ownWorkspaceQuery(db, userId, input.id))))
        .returning({ id: webhooks.id }),
      { workspaceId: input.id, type: "webhook.updated", data: { enabled: input.enabled }, subject: `webhook:${input.webhookId}` },
      by,
    ),
  )
  if (!allowed) throw missingWorkspace()
  if (!saved) throw missing()
  return { id: saved.id, enabled: input.enabled }
}

export async function rotateWebhookToken(db: Db, userId: string, workspaceId: string, webhookId: string, by: Actor = OWNER) {
  const token = newToken()
  const tokenHash = await sha256(token)
  const { allowed, result: [saved] } = await withBatchGate(
    db,
    () => ownWorkspaceQuery(db, userId, workspaceId),
    d => withHistory(
      d,
      () => db.update(webhooks).set({ tokenHash })
        .where(and(webhookMatch(workspaceId, webhookId), exists(ownWorkspaceQuery(db, userId, workspaceId))))
        .returning({ id: webhooks.id }),
      { workspaceId, type: "webhook.token.rotated", data: {}, subject: `webhook:${webhookId}` },
      by,
    ),
  )
  if (!allowed) throw missingWorkspace()
  if (!saved) throw missing()
  return { id: saved.id, url: hookUrl(saved.id, token) }
}

export async function deleteWebhook(db: Db, userId: string, workspaceId: string, webhookId: string, by: Actor = OWNER) {
  const match = webhookMatch(workspaceId, webhookId)
  const [owned, hooks] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({ name: webhooks.name }).from(webhooks).where(match),
  ] as const)
  if (!owned[0]) throw missingWorkspace()
  const hook = hooks[0]
  if (!hook) throw missing()
  const [removed] = await withHistory(db, () => db.delete(webhooks).where(match).returning({ id: webhooks.id }),
    { workspaceId, type: "webhook.deleted", data: {}, subject: `webhook:${webhookId}`, label: hook.name }, by)
  if (!removed) throw missing()
  return { id: removed.id, removed: true }
}

// --- Reading the request -------------------------------------------------------------------

/** Reads a request body, stopping at `limit` bytes. Returns null when the body is larger. */
export async function readLimited(request: Request, limit = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get("content-length"))
  if (declared > limit) return null
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength
    if (size > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(part.value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function decode(value: string, encoding: "hex" | "base64") {
  try {
    if (encoding === "hex") {
      if (!/^(?:[0-9a-f]{2})+$/i.test(value)) return null
      return Uint8Array.from(value.match(/../g)!, byte => Number.parseInt(byte, 16))
    }
    return Uint8Array.from(atob(value), char => char.charCodeAt(0))
  } catch {
    return null
  }
}

/** Constant-time HMAC-SHA256 check of the raw body against the configured header. */
export async function signatureValid(signature: WebhookSignature, headers: Headers, body: Uint8Array<ArrayBuffer>) {
  const sent = headers.get(signature.header)
  if (!sent?.startsWith(signature.prefix)) return false
  const expected = decode(sent.slice(signature.prefix.length), signature.encoding)
  if (!expected) return false
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signature.secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
  return crypto.subtle.verify("HMAC", key, expected, body)
}

interface Source { body: unknown; header: Record<string, string> }

/** `body.a.0.b` and `header.X-GitHub-Event`: walks objects and arrays, and nothing else. Header names ignore case. */
export function readPath(source: Source, path: string): unknown {
  let value: unknown = source
  for (const key of (path.startsWith("header.") ? path.toLowerCase() : path).split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

const text = (value: unknown) => value === undefined || value === null ? ""
  : typeof value === "object" ? JSON.stringify(value) : String(value)

export function passesFilters(filters: WebhookFilter[], source: Source) {
  return filters.every(({ path, equals, not }) => {
    const found = readPath(source, path)
    let matched = found !== undefined && found !== null
    if (equals !== undefined) {
      const foundText = text(found)
      matched = (Array.isArray(equals) ? equals : [equals]).some(option => text(option) === foundText)
    }
    return not ? !matched : matched
  })
}

/** Null when the request has none of the template's values, so requests without an id are never duplicates of each other. */
export async function renderKey(template: string | null, source: Source) {
  if (!template) return null
  let found = false
  const key = template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, path: string) => {
    const value = text(readPath(source, path))
    if (value) found = true
    return value
  })
  if (!found) return null
  return key.length > 200 ? sha256(key) : key
}

function payload(fields: Record<string, string> | null, source: Source, raw: string) {
  if (!fields) return raw
  // Not indented: deeply nested input would grow far past the body limit.
  return JSON.stringify(Object.fromEntries(Object.entries(fields).map(([name, path]) => [name, readPath(source, path) ?? null])))
}

// --- The receiver --------------------------------------------------------------------------

type Outcome = (typeof deliveries.$inferSelect)["outcome"]
const answers: Record<Outcome, number> = { accepted: 202, duplicate: 200, filtered: 200, rejected_signature: 401, rate_limited: 429, disabled: 410, expired: 200 }

export async function receiveWebhook(db: Db, params: unknown, request: Request, now = Date.now()) {
  const parsed = v.safeParse(HookParams, params)
  if (!parsed.success) throw missing()
  const { id, token } = parsed.output
  const [hook] = await db.select({
    tokenHash: webhooks.tokenHash, schedule: webhooks.schedule, enabled: webhooks.enabled, signature: webhooks.signature,
    filters: webhooks.filters, fields: webhooks.fields, replayKey: webhooks.replayKey, maxPerHour: webhooks.maxPerHour,
  }).from(webhooks).where(eq(webhooks.id, id))
  const hash = await sha256(token)
  // A wrong token looks like a missing webhook, and so does a scheduled task. 
  if (!hook || hook.schedule || !timingEqual(hook.tokenHash, hash)) throw missing()

  const body = await readLimited(request)
  if (!body) throw new HTTPError({ status: 413, message: "A webhook body is at most 64 KiB." })
  const raw = new TextDecoder().decode(body)
  let json: unknown
  try { json = JSON.parse(raw) } catch { json = undefined }
  const source: Source = { body: json, header: Object.fromEntries(request.headers) }

  const thisHook = eq(deliveries.webhookId, id)
  const lastHour = and(thisHook, gt(deliveries.at, now - 3_600_000))
  const base = { id: newId("wd_"), webhookId: id, at: now }
  // Check the unique replay index first so a backlog cannot hide an expired key.
  const pruneOld = (key: string | null = null) => {
    const old = and(thisHook, lt(deliveries.at, now - KEEP_DELIVERIES_MS))
    const priority = key ? sql`SELECT rowid FROM ${deliveries} WHERE ${old}
      AND ${deliveries.outcome} = 'accepted' AND ${deliveries.replayKey} = ${key} UNION ALL ` : sql``
    return db.delete(deliveries).where(
      sql`rowid IN (${priority}SELECT rowid FROM ${deliveries} WHERE ${old} LIMIT 100)`,
    )
  }
  const reject = async (outcome: Outcome, replayKey: string | null = null) => {
    await batchQueries(db, [
      pruneOld,
      () => expireQueued(db, thisHook, now),
      () => db.run(sql`
        INSERT INTO ${deliveries} (id, webhook_id, at, outcome, replay_key)
        SELECT ${base.id}, ${id}, ${now}, ${outcome}, ${replayKey}
        WHERE (SELECT count(*) FROM ${deliveries} WHERE ${lastHour} AND ${deliveries.outcome} NOT IN ('accepted', 'expired')) < ${REFUSALS_PER_HOUR}
      `),
    ] as const)
    return { id: base.id, outcome, status: answers[outcome] }
  }
  if (!hook.enabled) return reject("disabled")
  if (hook.signature && !(await signatureValid(hook.signature, request.headers, body))) return reject("rejected_signature")
  if (!passesFilters(hook.filters, source)) return reject("filtered")

  // Only requests that would be queued use a slot of the hour, and each webhook has its own limit.
  const [limit, slot] = await useRateLimit("webhook", { limit: 60, window: "1h", algorithm: "sliding-window" }).check(id, { limit: hook.maxPerHour })
  if (limit?.code === "RATE_LIMIT_LIMITED") return reject("rate_limited")
  if (limit) throw new HTTPError({ status: 503, message: "Rate limiting is unavailable." })

  let replayKey: string | null = null
  let stored: { outcome: Outcome }[]
  try {
    replayKey = await renderKey(hook.replayKey, source)
    ;[, , stored] = await batchQueries(db, [
      () => pruneOld(replayKey),
      () => expireQueued(db, thisHook, now),
      () => db.insert(deliveries).values({ ...base, replayKey, outcome: "accepted", state: "queued", payload: payload(hook.fields, source, raw) })
        .returning({ outcome: deliveries.outcome }),
    ] as const)
  } catch (error) {
    await slot.refund()
    if (!replayKey || !isUniqueViolation(error)) throw error
    return reject("duplicate", replayKey)
  }
  const outcome = stored[0]!.outcome
  return { id: base.id, outcome, status: answers[outcome] }
}

const pastMaxAge = (now: number) => sql`${deliveries.at} + (SELECT ${webhooks.maxAgeSeconds} FROM ${webhooks} WHERE ${webhooks.id} = ${deliveries.webhookId}) * 1000 < ${now}`

// SQLite uses the partial index on waiting deliveries only when a query repeats its condition word for word.
const waiting = sql`${deliveries.state} IN ('queued', 'claimed')`

/** A queued delivery older than its webhook's maximum age will not run any more. */
function expireQueued(db: Db, scope: SQL | undefined, now: number) {
  return db.update(deliveries).set({ outcome: "expired", state: null, payload: null, detail: "Not picked up in time." })
    .where(and(scope, waiting, eq(deliveries.state, "queued"), pastMaxAge(now)))
}

// --- Computers pick work up ----------------------------------------------------------------

const targeted = (machineId: string) => or(eq(webhooks.machineId, machineId), eq(webhooks.anyComputer, true))
// SQLite matches the partial dispatch index at prepare time when a query repeats its predicate literally.
const enabledHook = sql`${webhooks.enabled} = 1`

/** Part of the sync poll's own UPDATE: is a delivery waiting, or a task due, that this computer could take? */
export function waitingDeliveries(db: Db, machine: Pick<DeviceMachine, "id" | "workspaceId" | "skillsOnly">, now: number) {
  if (machine.skillsOnly) return sql<number>`0`
  const mine = and(eq(webhooks.workspaceId, machine.workspaceId), enabledHook, targeted(machine.id))
  return sql<number>`${or(
    exists(db.select({ one: sql`1` }).from(deliveries).innerJoin(webhooks, eq(webhooks.id, deliveries.webhookId))
      .where(and(mine, waiting, or(eq(deliveries.state, "queued"), lt(deliveries.claimedAt, now - CLAIM_LEASE_MS))))),
    exists(db.select({ one: sql`1` }).from(webhooks).where(and(mine, lte(webhooks.nextRunAt, now)))),
  )}`
}

/** Correlated `waitingDeliveries` for the speculative sync UPDATE whose machine row is not loaded yet. */
export function waitingDeliveriesForRow(db: Db, now: number) {
  const mine = and(
    eq(webhooks.workspaceId, everyplaceMachines.workspaceId),
    enabledHook,
    or(eq(webhooks.machineId, everyplaceMachines.id), eq(webhooks.anyComputer, true)),
  )
  return sql<number>`CASE WHEN ${everyplaceMachines.skillsOnly} THEN 0 ELSE (${or(
    exists(db.select({ one: sql`1` }).from(deliveries).innerJoin(webhooks, eq(webhooks.id, deliveries.webhookId))
      .where(and(mine, waiting, or(eq(deliveries.state, "queued"), lt(deliveries.claimedAt, now - CLAIM_LEASE_MS))))),
    exists(db.select({ one: sql`1` }).from(webhooks).where(and(mine, lte(webhooks.nextRunAt, now)))),
  )}) END`.as("hooks")
}

// Each cleanup statement deletes at most 100 old runs, so it covers few tasks and every task's backlog keeps shrinking.
const DUE_TASK_BATCH_SIZE = 15

/**
 * Builds statements that queue one run for each due task: the run first, keyed by its slot, then the next slot, only if
 * nobody moved it. A crash between the two repeats an insert that the replay key turns into a no-op, and two computers
 * claiming at once queue one run. After a long gap a task runs once, for its oldest slot, and its next run is the first
 * slot after now.
 */
function dueTaskStatements(db: Db, due: { id: string; rowVersion: number; schedule: TaskSchedule | null; nextRunAt: number | null }[], now: number) {
  if (!due.length) return []
  const cutoff = now - KEEP_DELIVERIES_MS
  const statements: (() => unknown)[] = []
  const slots = new Map<string, number>()
  // Many tasks share a schedule, and finding its next slot formats several dates in its time zone.
  const nextSlot = (schedule: TaskSchedule) => {
    const key = JSON.stringify(schedule)
    let slot = slots.get(key)
    if (slot === undefined) slots.set(key, slot = nextRun(schedule, now))
    return slot
  }
  for (let i = 0; i < due.length; i += DUE_TASK_BATCH_SIZE) {
    const ids = due.slice(i, i + DUE_TASK_BATCH_SIZE).map(task => task.id)
    statements.push(() => db.delete(deliveries).where(
      sql`rowid IN (SELECT rowid FROM ${deliveries} WHERE ${inArray(deliveries.webhookId, ids)} AND ${deliveries.at} < ${cutoff} LIMIT 100)`,
    ))
  }
  // One JSON parameter for all tasks: D1 allows 5 SELECTs in a UNION ALL and 100 parameters in a statement.
  const tasks = JSON.stringify(due.map(({ id, rowVersion, nextRunAt, schedule }) => [id, rowVersion, nextRunAt, nextSlot(schedule!), newId("wd_")]))
  const field = (index: number) => sql`json_extract(due.value, ${sql.raw(`'$[${index}]'`)})`
  // An edit since eligibility was checked must neither queue a run nor consume its slot.
  const unedited = sql`${webhooks.id} = ${field(0)} AND ${webhooks.rowVersion} = ${field(1)} AND ${webhooks.nextRunAt} = ${field(2)}`
  statements.push(
    () => db.run(sql`INSERT INTO ${deliveries} (id, webhook_id, at, outcome, state, replay_key)
      SELECT ${field(4)}, ${webhooks.id}, ${now}, 'accepted', 'queued', 'schedule:' || ${field(2)}
      FROM json_each(${tasks}) AS due CROSS JOIN ${webhooks} WHERE ${unedited} ON CONFLICT DO NOTHING`),
    () => db.run(sql`UPDATE ${webhooks} SET next_run_at = ${field(3)} FROM json_each(${tasks}) AS due WHERE ${unedited}`),
  )
  return statements
}

/** Whether Teleproxy says this provider can take a request. No report, or no accounts for it, means no objection. */
export function providerHasQuota(accounts: ProxyAccount[], provider: string, now: number) {
  const family = providerFamily(provider)
  const pool = accounts.filter(account => account.provider === family)
  if (!family || !pool.length) return true
  return pool.some(account => hasQuota(account, now))
}

export const DeliveryClaim = v.strictObject({
  action: v.literal("claim"),
  runners: v.strictObject({ t3: v.boolean(), claude: v.boolean(), codex: v.boolean() }),
  /** How many the computer has room for right now. */
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(CLAIMS_PER_POLL)), CLAIMS_PER_POLL),
})
export const DeliveryReport = v.strictObject({
  action: v.literal("report"),
  id: v.pipe(v.string(), v.regex(/^wd_[a-z0-9]{1,40}$/)),
  status: v.picklist(["started", "finished", "failed"]),
  runner: v.optional(v.picklist(["t3", "claude", "codex"])),
  sessionId: v.optional(v.pipe(v.string(), v.maxLength(200))),
  // Cut, never refused: a CLI's reason can quote a long project path, and a refused report loses the outcome.
  detail: v.optional(v.pipe(v.string(), v.transform(text => text.slice(0, 500)))),
})
export const DeviceHooksBody = v.variant("action", [DeliveryClaim, DeliveryReport])

// Only signed requests pinned to one machine may share a conversation. A selected field
// must come from the corresponding GitHub metadata, never a comment or a session id.
function pullRequest(hook: Pick<typeof webhooks.$inferSelect, "machineId" | "signature" | "fields">, delivery: Pick<typeof deliveries.$inferSelect, "replayKey" | "payload">) {
  if (!hook.machineId || !hook.signature || !delivery.replayKey || !delivery.payload) return
  const fields = hook.fields
  if (fields && (fields.repository !== "body.repository.full_name" || fields.number !== "body.pull_request.number")) return
  let body
  try {
    body = JSON.parse(delivery.payload)
  } catch {
    return
  }
  const repo = fields ? body?.repository : body?.repository?.full_name
  const number = fields ? body?.number : body?.pull_request?.number ?? (body?.issue?.pull_request?.url && body.issue.number)
  if (typeof repo === "string" && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repo) && Number.isSafeInteger(number) && number > 0)
    return `${repo.toLowerCase()}#${number}`
}

type ComputerRuns = NonNullable<NonNullable<typeof everyplaceMachines.$inferSelect["setup"]>["runs"]>

const claimColumns = {
  rowVersion: webhooks.rowVersion,
  id: webhooks.id, provider: webhooks.provider, project: webhooks.project, schedule: webhooks.schedule, nextRunAt: webhooks.nextRunAt,
  needsT3: sql<number>`${webhooks.worktreeBase} IS NOT NULL OR ${webhooks.options} <> '{}'`,
  runs: sql<string | null>`json_extract(${everyplaceMachines.setup}, '$.runs')`,
}

async function claimRunnableDeliveries(
  db: Db,
  machineId: string,
  hooks: { id: string; rowVersion: number; provider: string; project: string; schedule: TaskSchedule | null; nextRunAt: number | null; needsT3: number; runs: string | null }[],
  accounts: ProxyAccount[],
  runners: v.InferOutput<typeof DeliveryClaim>["runners"],
  now: number,
  limit: number,
) {
  // Decided before the LIMIT, so deliveries this computer cannot run never hide the ones it can.
  const eligible = ({ provider, project, needsT3, runs }: typeof hooks[number]) => {
    if (needsT3 && !runners.t3) return false
    // A CLI too old to report `runs` can't fill in what the hook leaves out.
    if (!runs && provider && project) {
      const family = providerFamily(provider)
      return (runners.t3 || (family && runners[family])) && providerHasQuota(accounts, provider, now)
    }
    const report = runs && JSON.parse(runs) as ComputerRuns
    if (!report || !report.on) return false
    const { agents } = report
    // T3 picks its own default agent, so there is no quota to check.
    if (runners.t3) return agents.t3 && providerHasQuota(accounts, provider, now)
    const family = provider ? providerFamily(provider) : (["claude", "codex"] as const).find(name => runners[name] && agents[name])
    return family && runners[family] && agents[family] && providerHasQuota(accounts, family, now)
  }
  const runnable = hooks.filter(eligible)
  if (!runnable.length) return { deliveries: [] }
  // A task's run is queued here, by a computer that can run it now. A computer that takes no runs never queues
  // one, so a slot nobody could take stays due and runs once when someone can.
  const due = runnable.filter(hook => hook.nextRunAt !== null && hook.nextRunAt <= now)
  const queuedQuery = () => db.select({
    delivery: { id: deliveries.id.as("delivery_id"), at: deliveries.at, replayKey: deliveries.replayKey },
    hook: {
      id: webhooks.id, rowVersion: webhooks.rowVersion, name: webhooks.name, machineId: webhooks.machineId, signature: webhooks.signature, fields: webhooks.fields,
      schedule: webhooks.schedule, provider: webhooks.provider, model: webhooks.model,
      options: webhooks.options, project: webhooks.project, worktreeBase: webhooks.worktreeBase,
    },
  }).from(deliveries).innerJoin(webhooks, eq(webhooks.id, deliveries.webhookId))
    .where(and(sql`${webhooks.id} IN (SELECT value FROM json_each(${JSON.stringify(runnable.map(hook => hook.id))}))`, waiting, eq(deliveries.state, "queued")))
    .orderBy(asc(deliveries.at)).limit(20)
  const queued = due.length
    ? (await batchQueries(db, [...dueTaskStatements(db, due, now), queuedQuery])).at(-1) as Awaited<ReturnType<typeof queuedQuery>>
    : await queuedQuery()
  // An edit between the eligibility query and the delivery read can change the required runner.
  const selected = new Map(runnable.map(hook => [hook.id, hook]))
  const rows = queued.filter(({ hook }) => eligible({
    ...selected.get(hook.id)!, provider: hook.provider, project: hook.project,
    needsT3: Number(!!hook.worktreeBase || Object.keys(hook.options).length > 0),
  }))
  if (!rows.length || limit <= 0) return { deliveries: [] }
  const candidateIds = rows.map(({ delivery }) => delivery.id)
  const targetIds = rows.length <= limit
    ? inArray(deliveries.id, candidateIds)
    : inArray(
        deliveries.id,
        db.select({ id: deliveries.id }).from(deliveries)
          .where(and(inArray(deliveries.id, candidateIds), eq(deliveries.state, "queued")))
          .orderBy(asc(deliveries.at))
          .limit(limit),
      )
  // The prompt is read here and the other settings above. A webhook edited in between stays queued for the next poll.
  const versions = JSON.stringify(Object.fromEntries(rows.map(({ hook }) => [hook.id, hook.rowVersion])))
  const unedited = sql`(webhook_id, (SELECT w.row_version FROM ${webhooks} w WHERE w.id = webhook_id)) IN (SELECT key, value FROM json_each(${versions}))`
  const won = await db.update(deliveries).set({ state: "claimed", machineId, claimedAt: now })
    .where(and(targetIds, eq(deliveries.state, "queued"), unedited))
    .returning({
      id: deliveries.id, payload: deliveries.payload,
      prompt: sql<string>`(SELECT w.prompt FROM ${webhooks} w WHERE w.id = webhook_id)`.as("prompt"),
    })
  const contents = new Map(won.map(row => [row.id, row]))
  const claimed = []
  for (const { delivery, hook } of rows) {
    const content = contents.get(delivery.id)
    if (!content) continue
    const subject = pullRequest(hook, { replayKey: delivery.replayKey, payload: content.payload })
    claimed.push({
      id: delivery.id, receivedAt: delivery.at, webhook: { id: hook.id, name: hook.name, ...(subject && { pullRequest: subject }) }, task: hook.schedule !== null,
      prompt: content.prompt, payload: content.payload ?? "", provider: hook.provider, model: hook.model, options: hook.options,
      project: hook.project, worktreeBase: hook.worktreeBase,
    })
  }
  return { deliveries: claimed }
}

/** Gives this computer the waiting deliveries it can run now. Each claim is one conditional update, so two computers never share one. */
export async function claimDeliveries(db: Db, machine: Pick<DeviceMachine, "id" | "workspaceId" | "skillsOnly">, runners: v.InferOutput<typeof DeliveryClaim>["runners"], now = Date.now(), limit = CLAIMS_PER_POLL) {
  if (machine.skillsOnly) throw skillsOnlyComputer()
  const inWorkspace = inArray(deliveries.webhookId, db.select({ id: webhooks.id }).from(webhooks).where(eq(webhooks.workspaceId, machine.workspaceId)))
  const [, , hooks, [report]] = await batchQueries(db, [
    () => db.update(deliveries).set({ state: "queued", machineId: null, claimedAt: null })
      .where(and(inWorkspace, waiting, eq(deliveries.state, "claimed"), lt(deliveries.claimedAt, now - CLAIM_LEASE_MS))),
    () => expireQueued(db, inWorkspace, now),
    () => db.select(claimColumns).from(webhooks)
      .leftJoin(everyplaceMachines, eq(everyplaceMachines.id, machine.id))
      .where(and(eq(webhooks.workspaceId, machine.workspaceId), enabledHook, targeted(machine.id))),
    () => db.select({ accounts: teleproxyReports.accounts }).from(everyplaceWorkspaces)
      .innerJoin(teleproxyReports, eq(teleproxyReports.machineId, everyplaceWorkspaces.primaryMachineId))
      .where(eq(everyplaceWorkspaces.id, machine.workspaceId)),
  ] as const)
  return claimRunnableDeliveries(db, machine.id, hooks, report?.accounts ?? [], runners, now, limit)
}

export async function claimDeliveriesFromToken(
  db: Db,
  auth: MachineAuth,
  runners: v.InferOutput<typeof DeliveryClaim>["runners"],
  now = Date.now(),
  limit = CLAIMS_PER_POLL,
) {
  const where = await resolveMachineWhere(auth)
  const fullMachine = and(where, eq(everyplaceMachines.skillsOnly, false))
  const inWorkspace = inArray(
    deliveries.webhookId,
    db.select({ id: webhooks.id }).from(webhooks)
      .innerJoin(everyplaceMachines, eq(everyplaceMachines.workspaceId, webhooks.workspaceId))
      .where(fullMachine),
  )
  const [authorized, , , hooks, [report]] = await batchQueries(db, [
    () => db.select({ id: everyplaceMachines.id, skillsOnly: everyplaceMachines.skillsOnly }).from(everyplaceMachines).where(where),
    () => db.update(deliveries).set({ state: "queued", machineId: null, claimedAt: null })
      .where(and(inWorkspace, waiting, eq(deliveries.state, "claimed"), lt(deliveries.claimedAt, now - CLAIM_LEASE_MS))),
    () => expireQueued(db, inWorkspace, now),
    () => db.select(claimColumns).from(webhooks)
      .innerJoin(everyplaceMachines, eq(everyplaceMachines.workspaceId, webhooks.workspaceId))
      .where(and(fullMachine, enabledHook, or(eq(webhooks.machineId, everyplaceMachines.id), eq(webhooks.anyComputer, true)))),
    () => db.select({ accounts: teleproxyReports.accounts }).from(everyplaceMachines)
      .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId))
      .innerJoin(teleproxyReports, eq(teleproxyReports.machineId, everyplaceWorkspaces.primaryMachineId))
      .where(fullMachine),
  ] as const)
  if (!authorized[0]) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  if (authorized[0].skillsOnly) throw skillsOnlyComputer()
  return claimRunnableDeliveries(db, authorized[0].id, hooks, report?.accounts ?? [], runners, now, limit)
}

/** Only the computer that claimed a delivery can report on it. */
export async function reportDelivery(db: Db, machine: Pick<DeviceMachine, "id">, report: v.InferOutput<typeof DeliveryReport>, now = Date.now()) {
  const done = report.status !== "started"
  const [saved] = await db.update(deliveries).set({
    state: report.status, runner: report.runner, sessionId: report.sessionId, detail: report.detail,
    payload: null, ...(done && { finishedAt: now }),
  }).where(and(eq(deliveries.id, report.id), eq(deliveries.machineId, machine.id), inArray(deliveries.state, ["claimed", "started"])))
    .returning({ id: deliveries.id })
  return { recorded: Boolean(saved) }
}

export async function reportDeliveryFromToken(db: Db, auth: MachineAuth, report: v.InferOutput<typeof DeliveryReport>, now = Date.now()) {
  const where = await resolveMachineWhere(auth)
  const done = report.status !== "started"
  const [authorized, saved] = await batchQueries(db, [
    () => db.select({ id: everyplaceMachines.id }).from(everyplaceMachines).where(where),
    () => db.update(deliveries).set({
      state: report.status, runner: report.runner, sessionId: report.sessionId, detail: report.detail,
      payload: null, ...(done && { finishedAt: now }),
    }).where(and(
      eq(deliveries.id, report.id),
      sql`${deliveries.machineId} = (SELECT ${everyplaceMachines.id} FROM ${everyplaceMachines} WHERE ${where})`,
      inArray(deliveries.state, ["claimed", "started"]),
    )).returning({ id: deliveries.id }),
  ] as const)
  if (!authorized[0]) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  return { recorded: Boolean(saved[0]) }
}
