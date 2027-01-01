// The machine half: signs in to each connected app, reads its feed (pushed room first, long poll as fallback),
// hands each event to the host that wakes sessions, and reports back. Events, logs and status carry ids only.
// State lives under `dir/apps/<origin>/`, one folder per connected app: `token.json` (0600), `settings.json`,
// `status.json` and `queue.json`. Another process may change these files; each reader reads them every turn.
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { closeSync, existsSync, fchmodSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as v from "valibot"
import {
  AckResponseSchema,
  FEED_PAGE,
  FEED_PATH,
  FeedEventSchema,
  HALT_REASONS,
  LISTENER_HEADER,
  MAX_PROJECTS,
  MAX_WAIT_SECONDS,
  ProjectSchema,
  RESEND_MS,
  ROOM_HEADER,
  RoomNoticeSchema,
  SENT_MS,
  type AckBody,
  type AckStatus,
  type FeedEvent,
  type HaltReason,
} from "./protocol.ts"

const SCOPE = "openid offline_access"
// A token this close to its expiry is renewed before the read.
const EARLY_MS = 30_000
// A goodbye the app doesn't answer in time is dropped.
const BYE_MS = 2000
// While the room's socket is open, the machine still reads this often: nothing tells it that the app sends an
// unacknowledged event again, and the app forgets a listener, with its starts and projects, 90 s after its last read.
const RECHECK_MS = RESEND_MS + 1000
// A busy session would otherwise collect every wake. Past this, a wake fails like an unreachable session.
const MAX_QUEUED = 20
// A socket open this long counts as working, so its next drop starts the count of failures again.
const STEADY_MS = 30_000
// A room notice waits this long for more of its burst before the feed is read, even inside the gap between turns.
const NOTICE_MS = 25
// The app may answer these to any request. Every other refusal of an acknowledgement is final.
const retryable = (status: number) => status >= 500 || status === 408 || status === 429
// These go into an agent's prompt. Whoever runs the app writes them, so they must be plain ids, never a sentence.
const PROMPT_IDS = ["dropId", "messageId", "questionId", "actionId"] as const
// Events are checked one by one, so one the app got wrong is refused without holding up the rest of the page.
const PageSchema = v.object({ events: v.array(v.unknown()), cursor: v.number() })

function projectNames(names: readonly string[]) {
  const valid = names.flatMap((name) => {
    const parsed = v.safeParse(ProjectSchema, name)
    return parsed.success ? [parsed.output] : []
  })
  return [...new Set(valid)].slice(0, MAX_PROJECTS)
}

const plain = (event: FeedEvent) =>
  Number.isInteger(event.version) && PROMPT_IDS.every((name) => event[name] === undefined || /^[\p{L}\p{N}_.:-]{1,100}$/u.test(event[name]))

const SIGN_IN = "The app did not accept this computer's sign-in. Connect again."
const NOT_ADMIN = "This account may not read the agent feed."
const LOCAL_HOSTS = ["localhost", "127.0.0.1"]

/** A turn a wake started, as ids and numbers a restart can follow: a process, or a T3 thread's run count. */
export interface Turn {
  session: string
  pid?: number
  started?: number
  runs?: number
  /** The T3 thread that runs a session named by another id. */
  thread?: string
}

/** What the host did with a wake. `uncertain` and `blocked` are acknowledged `failed`; `busy` is tried again later. */
export interface WakeResult {
  status: AckStatus | "uncertain" | "blocked" | "busy"
  via?: string | null
  session?: string | null
  binding?: string
}

export interface WakeContext {
  /** The app the event came from, and its sign-in as `[origin, clientId]`, for settings that hold per sign-in. */
  origin: string
  account: string
  /** A session whose turn this machine is still running. A wake for it should come back `queued`. */
  busy(session: string): boolean
  /** The wake waited in this machine's queue for the session's turn to end, and names the session it waited for. */
  queued: boolean
  /** Hands over the turn a wake started and a promise of whether it ended. */
  onTurn(turn: Turn, ended: Promise<boolean>): void
}

/** Everything that touches harness sessions. */
export interface Host {
  /** Whether this machine has the session. One it doesn't have is acknowledged `elsewhere`. */
  find(session: string): boolean | Promise<boolean>
  send(event: FeedEvent, context: WakeContext): Promise<WakeResult>
  start(event: FeedEvent, context: WakeContext): Promise<WakeResult>
  /** Whether a turn a wake started before a restart has ended. */
  turnEnded(turn: Turn): Promise<boolean>
  /**
   * The names of the projects `start` can open a session in, most used first. Sent to an app that may start sessions
   * with each read, at most 30, so it can offer them. Names only: never a path.
   */
  projects?(): readonly string[] | Promise<readonly string[]>
}

/** A pushed-notice socket such as ViteHub Realtime's notice client, which reconnects with backoff on its own. */
export interface NoticeSocket {
  status(): string
  onStatus(listener: (status: string) => void): void
  onNotice(listener: (body: unknown) => void): void
  destroy(): void
}
export type JoinRoom = (options: { origin: string; room: string; params: Record<string, string>; headers: Record<string, string> }) => NoticeSocket

export interface Logger {
  info(entry: object): void
}

export interface Tokens {
  origin: string
  resource: string
  clientId: string
  tokenEndpoint: string
  accessToken: string
  refreshToken?: string
  expiresAt: number
}

export interface Settings {
  enabled: boolean
  starts: boolean
}

export interface AppStatus {
  origin: string
  enabled: boolean
  starts: boolean
  lastPollAt: string | null
  error: string | null
  stopped: HaltReason | null
}

/** An app's status as the running readers see it: `live` while its room's socket is open, so the app reaches this computer at once. */
export interface LiveAppStatus extends AppStatus {
  live: boolean
}

/** What `finish` needs from `begin`. Keep it in memory only. */
export interface Pending {
  origin: string
  resource: string
  clientId: string
  issuer: string
  tokenEndpoint: string
  redirect: string
  verifier: string
  state: string
}

const isEnoent = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"

type Json = Record<string, unknown>
const readJson = <T = Json>(file: string): T | undefined => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined)
function writeJson(file: string, value: unknown, mode = 0o600, createDir = true) {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`
  const payload = JSON.stringify(value, null, 2) + "\n"
  let fd: number
  try {
    fd = openSync(temp, "wx", mode)
  } catch (error) {
    if (!createDir || !isEnoent(error)) throw error
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 })
    fd = openSync(temp, "wx", mode)
  }
  try {
    writeFileSync(fd, payload)
    fchmodSync(fd, mode)
  } catch (error) {
    try { closeSync(fd) } catch {}
    rmSync(temp, { force: true })
    throw error
  }
  closeSync(fd)
  try {
    renameSync(temp, file)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

const halt = (message: string, reason: HaltReason) => Object.assign(new Error(message), { halt: reason })
const account = (tokens: Pick<Tokens, "origin" | "clientId"> | undefined) => JSON.stringify([tokens?.origin, tokens?.clientId])

/** The origin a person may connect to: https, or http on this computer, with nothing after the host. Throws a sentence otherwise. */
export function parseAppOrigin(value: unknown) {
  const url = typeof value === "string" ? URL.parse(value) : null
  const local = url?.protocol === "http:" && LOCAL_HOSTS.includes(url.hostname)
  if (!url || (url.protocol !== "https:" && !local)) throw new Error("An app address starts with https://.")
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("An app address is a site address only, with no path, login or query.")
  return url.origin
}

// --- State -----------------------------------------------------------------------------------------------------

const appsDir = (dir: string) => join(dir, "apps")
const appDir = (dir: string, origin: string) => join(appsDir(dir), encodeURIComponent(origin))
const files = (folder: string) => ({
  token: join(folder, "token.json"),
  settings: join(folder, "settings.json"),
  status: join(folder, "status.json"),
  queue: join(folder, "queue.json"),
})

/**
 * Moves the single connection an older Everyplace kept (`token.json`, `feed.json`, `status.json` and `queue.json`
 * right in `dir`) into its app's folder, keeping the sign-in. `feed.json` keeps the host's own settings.
 */
function migrate(dir: string) {
  const old = files(dir)
  const tokens = readJson<Tokens>(old.token)
  if (!tokens?.origin) return
  const folder = appDir(dir, tokens.origin)
  const next = files(folder)
  const feed = readJson(join(dir, "feed.json")) ?? {}
  const { queue = [], turns = [] } = readJson<{ queue?: Json[]; turns?: Json[] }>(old.queue) ?? {}
  const mine = (entry: Json) => (entry.origin ?? tokens.origin) === tokens.origin
  if (!existsSync(next.token)) {
    writeJson(next.settings, { enabled: feed.enabled === true, starts: feed.startOrigin === tokens.origin })
    writeJson(next.queue, { queue: queue.filter(mine), turns: turns.filter(mine) })
    const status = readJson(old.status)
    if (status) writeJson(next.status, { lastPollAt: status.lastPollAt ?? null, error: status.error ?? null, stopped: status.stopped ? "sign_in" : null })
    writeJson(next.token, tokens)
  }
  const { enabled: _enabled, startOrigin: _startOrigin, ...kept } = feed
  if (existsSync(join(dir, "feed.json"))) writeJson(join(dir, "feed.json"), kept)
  for (const file of [old.queue, old.status, old.token]) rmSync(file, { force: true })
}

const RACY_NS = 20_000_000n
const CACHE_MAX = 256
const SETTLED_MAX = 2000
const SETTLED_TTL_MS = 2 * SENT_MS

const wallClockNs = () => BigInt(Math.trunc(performance.timeOrigin + performance.now())) * 1_000_000n

type FileStamp = { ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint; scannedAtNs: bigint }

function isFreshStat(
  stat: { ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint },
  cached: FileStamp,
) {
  const latestNs = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs
  return stat.ino === cached.ino
    && stat.mtimeNs === cached.mtimeNs
    && stat.ctimeNs === cached.ctimeNs
    && stat.size === cached.size
    && cached.scannedAtNs - latestNs >= RACY_NS
}

interface StateCache {
  origins(): string[]
  readTokens(file: string): Tokens | undefined
  readSettings(file: string): Settings | undefined
  readStatus(file: string): Partial<AppStatus> | undefined
  invalidate(file?: string): void
  invalidateDir(): void
}

const TokensSchema = v.object({
  origin: v.string(),
  resource: v.string(),
  clientId: v.string(),
  tokenEndpoint: v.string(),
  accessToken: v.string(),
  refreshToken: v.optional(v.string()),
  expiresAt: v.number(),
})

const SettingsSchema = v.object({
  enabled: v.optional(v.boolean(), false),
  starts: v.optional(v.boolean(), false),
})

const StatusFileSchema = v.object({
  lastPollAt: v.optional(v.nullable(v.string())),
  error: v.optional(v.nullable(v.string())),
  stopped: v.optional(v.nullable(v.picklist(HALT_REASONS))),
})

const stateCaches = new WeakMap<ConnectState, StateCache>()

function createJsonCache<T extends object>(schema: v.GenericSchema<unknown, T>) {
  const entries = new Map<string, FileStamp & { value: T }>()
  return {
    read(file: string): T | undefined {
      const stat = statSync(file, { bigint: true, throwIfNoEntry: false })
      if (!stat) {
        entries.delete(file)
        return undefined
      }
      let cached = entries.get(file)
      if (!cached || !isFreshStat(stat, cached)) {
        const scannedAtNs = wallClockNs()
        let raw: string
        try {
          raw = readFileSync(file, "utf8")
        } catch (error) {
          if (isEnoent(error)) {
            entries.delete(file)
            return undefined
          }
          throw error
        }
        const parsed: unknown = JSON.parse(raw)
        const value = v.parse(schema, parsed)
        if (entries.size >= CACHE_MAX) entries.clear()
        cached = { ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size, scannedAtNs, value }
        entries.set(file, cached)
      }
      return { ...cached.value }
    },
    invalidate(file?: string) {
      if (file) entries.delete(file)
      else entries.clear()
    },
  }
}

function createStateCache(dir: string): StateCache {
  const root = appsDir(dir)
  let dirCache: (FileStamp & { entries: Array<{ origin: string; token: string }> }) | undefined
  const tokensCache = createJsonCache<Tokens>(TokensSchema)
  const settingsCache = createJsonCache<Settings>(SettingsSchema)
  const statusCache = createJsonCache<Partial<AppStatus>>(StatusFileSchema)

  return {
    origins() {
      const stat = statSync(root, { bigint: true, throwIfNoEntry: false })
      if (!stat) {
        dirCache = undefined
        return []
      }
      if (!dirCache || !isFreshStat(stat, dirCache)) {
        const scannedAtNs = wallClockNs()
        let names: string[]
        try {
          names = readdirSync(root)
        } catch (error) {
          if (isEnoent(error)) {
            dirCache = undefined
            return []
          }
          throw error
        }
        const entries = names
          .map((name) => {
            const origin = decodeURIComponent(name)
            return { origin, token: files(appDir(dir, origin)).token }
          })
          .sort((a, b) => (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0))
        dirCache = { ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size, scannedAtNs, entries }
      }
      const found: string[] = []
      for (const entry of dirCache.entries) {
        if (existsSync(entry.token)) found.push(entry.origin)
      }
      return found
    },
    readTokens: (file: string) => tokensCache.read(file),
    readSettings: (file: string) => settingsCache.read(file),
    readStatus: (file: string) => statusCache.read(file),
    invalidate(file?: string) {
      tokensCache.invalidate(file)
      settingsCache.invalidate(file)
      statusCache.invalidate(file)
    },
    invalidateDir() {
      dirCache = undefined
    },
  }
}

/** The files of every connected app, and changes to them. Safe to use from another process than the readers. */
export function connectState(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  migrate(dir)
  const folder = (origin: string) => appDir(dir, origin)
  const cache = createStateCache(dir)

  function origins() {
    return cache.origins()
  }

  function status(origin: string): AppStatus {
    const app = files(folder(origin))
    const settings = cache.readSettings(app.settings)
    const seen = cache.readStatus(app.status)
    return {
      origin,
      enabled: settings?.enabled === true,
      starts: settings?.starts === true,
      lastPollAt: seen?.lastPollAt ?? null,
      error: seen?.error ?? null,
      stopped: seen?.stopped ?? null,
    }
  }

  const api = {
    dir,
    folder,
    origins,
    tokens: (origin: string) => cache.readTokens(files(folder(origin)).token),
    status: () => origins().map(status),
    /** Saves a new sign-in for its origin, replacing an older one there, and turns the reader on. */
    save(tokens: Tokens, settings: Partial<Settings> = {}) {
      const app = files(folder(tokens.origin))
      const before = readJson<Settings>(app.settings)
      writeJson(app.settings, { enabled: true, starts: false, ...before, ...settings })
      rmSync(app.status, { force: true })
      writeJson(app.token, tokens)
      cache.invalidate(app.settings)
      cache.invalidate(app.status)
      cache.invalidate(app.token)
      cache.invalidateDir()
    },
    /** Changes whether the app's reader runs and whether the app may start sessions. Turning it on clears a halt. */
    set(origin: string, patch: Partial<Settings>) {
      const app = files(folder(origin))
      if (!existsSync(app.token)) throw new Error(`This computer is not connected to ${origin}.`)
      writeJson(app.settings, { enabled: false, starts: false, ...readJson<Settings>(app.settings), ...patch })
      cache.invalidate(app.settings)
      if (patch.enabled) {
        writeJson(app.status, { ...cache.readStatus(app.status), stopped: null, error: null })
        cache.invalidate(app.status)
      }
      return status(origin)
    },
    disconnect(origin: string) {
      const app = files(folder(origin))
      const existed = existsSync(folder(origin))
      rmSync(folder(origin), { recursive: true, force: true })
      cache.invalidate(app.token)
      cache.invalidate(app.settings)
      cache.invalidate(app.status)
      cache.invalidateDir()
      return existed
    },
  }
  stateCaches.set(api, cache)
  return api
}
export type ConnectState = ReturnType<typeof connectState>

/** The opaque id this machine reads every app's feed with, kept in `dir`. */
function listenerId(dir: string) {
  const file = join(dir, "listener.json")
  const saved = readJson<{ id: string }>(file)?.id
  if (saved) return saved
  const id = randomUUID()
  writeJson(file, { id })
  return id
}

// --- Sign-in ---------------------------------------------------------------------------------------------------

async function fetchJson(url: string | URL, failure: string, init?: RequestInit) {
  const res = await fetch(url, { ...init, redirect: "error", headers: { accept: "application/json", ...init?.headers } })
  if (!res.ok) throw new Error(`${failure} (HTTP ${res.status}).`)
  return (await res.json()) as Json
}

/** An address of the app's own. One on another site could send the sign-in, or its code, somewhere else. */
function endpoint(value: unknown, origin: string, name: string) {
  const url = URL.parse(typeof value === "string" ? value : "")
  if (url?.origin !== origin) throw new Error(`${origin} named a ${name} on another site.`)
  return url
}

/** The authorization server of `<origin>/api/agent/feed`, from its RFC 9728 resource metadata and RFC 8414 server metadata. */
async function discover(origin: string) {
  const resource = await fetchJson(`${origin}/.well-known/oauth-protected-resource${FEED_PATH}`, `${origin} does not offer an agent feed`)
  if (resource.resource !== `${origin}${FEED_PATH}`) throw new Error(`${origin} describes a different feed than its own.`)
  const issuerValue = (resource.authorization_servers as unknown[] | undefined)?.[0]
  const issuer = endpoint(issuerValue, origin, "sign-in server")
  const server = await fetchJson(
    new URL(`/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/$/, "")}`, issuer),
    `${origin} does not describe its sign-in`,
  )
  if (!server.registration_endpoint) throw new Error(`${origin} does not let Everyplace register for sign-in.`)
  return {
    issuer: issuerValue as string,
    authorization: endpoint(server.authorization_endpoint, origin, "sign-in address").href,
    token: endpoint(server.token_endpoint, origin, "token address").href,
    registration: endpoint(server.registration_endpoint, origin, "registration address").href,
  }
}

/** Posts a token request. `refused` tells a revoked sign-in from an outage. */
async function tokenRequest(url: string, form: Record<string, string>, signal?: AbortSignal) {
  const res = await fetch(url, {
    method: "POST",
    signal,
    redirect: "error",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
  })
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string }
  if (!res.ok || !body.access_token) {
    const refused = res.status < 500 && ![408, 425, 429].includes(res.status) && body?.error !== "temporarily_unavailable"
    throw Object.assign(new Error(`The app did not issue a token (HTTP ${res.status}).`), { refused })
  }
  return body as { access_token: string; refresh_token?: string; expires_in: number }
}

const issued = <T extends Omit<Tokens, "accessToken" | "expiresAt">>(tokens: T, body: Awaited<ReturnType<typeof tokenRequest>>, now: number): Tokens => ({
  ...tokens,
  accessToken: body.access_token,
  refreshToken: body.refresh_token ?? tokens.refreshToken,
  expiresAt: now + body.expires_in * 1000,
})

export function pkce() {
  const verifier = randomBytes(32).toString("base64url")
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }
}

/** Swaps the refresh token for a new access token for the same resource. `signal` ends the request when the reader stops. */
export async function refresh(tokens: Tokens, now = Date.now(), signal?: AbortSignal) {
  const body = await tokenRequest(tokens.tokenEndpoint, { grant_type: "refresh_token", refresh_token: tokens.refreshToken ?? "", client_id: tokens.clientId, resource: tokens.resource }, signal)
  return issued(tokens, body, now)
}

/**
 * Starts a sign-in to the app at `origin`: finds its sign-in server, registers `redirect` there and builds the
 * address the person approves at. `pending` holds what `finish` needs.
 */
export async function begin(origin: string, redirect: URL) {
  const server = await discover(origin)
  const resource = `${origin}${FEED_PATH}`
  const { client_id: clientId } = await fetchJson(server.registration, "The app did not register Everyplace for sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Everyplace", redirect_uris: [redirect.href], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  })
  const { verifier, challenge } = pkce()
  const state = randomBytes(16).toString("base64url")
  const authorize = new URL(server.authorization)
  const query = { response_type: "code", client_id: String(clientId), redirect_uri: redirect.href, scope: SCOPE, state, code_challenge: challenge, code_challenge_method: "S256", resource }
  for (const [name, value] of Object.entries(query)) authorize.searchParams.set(name, value)
  const pending: Pending = { origin, resource, clientId: String(clientId), issuer: server.issuer, tokenEndpoint: server.token, redirect: redirect.href, verifier, state }
  return { authorize, pending }
}

/**
 * Swaps the code for tokens. `iss` is who the redirect says issued the code (RFC 9207): another site can pass the
 * person on to the real app's consent page, and this keeps the code from going to that site.
 */
export async function exchange(pending: Pending, { code, iss }: { code: string; iss?: string }) {
  if (iss !== pending.issuer) throw new Error("Another site answered the sign-in, so nothing was sent.")
  const started = Date.now()
  const body = await tokenRequest(pending.tokenEndpoint, {
    grant_type: "authorization_code", code, code_verifier: pending.verifier, redirect_uri: pending.redirect, client_id: pending.clientId, resource: pending.resource,
  })
  return issued({ origin: pending.origin, resource: pending.resource, clientId: pending.clientId, tokenEndpoint: pending.tokenEndpoint }, body, started)
}

// --- Room ------------------------------------------------------------------------------------------------------

/** After `tries` connections in a row that fail or close within 30 s, the room closes for good and `failed()` says so. */
function watchRoom(socket: NoticeSocket, onChange: (notice: boolean) => void, tries = 3) {
  let misses = 0
  let openedAt = 0
  let failed = false
  socket.onStatus((status) => {
    if (status === "connected") openedAt = Date.now()
    if (status === "disconnected") {
      misses = openedAt && Date.now() - openedAt >= STEADY_MS ? 1 : misses + 1
      openedAt = 0
      if (misses >= tries) {
        failed = true
        socket.destroy()
      }
    }
    onChange(false)
  })
  socket.onNotice((body) => {
    if (v.is(RoomNoticeSchema, body)) onChange(true)
  })
  return {
    connected: () => !failed && socket.status() === "connected",
    failed: () => failed,
    close: () => socket.destroy(),
  }
}

// --- Reader ----------------------------------------------------------------------------------------------------

export interface ConnectOptions {
  dir: string
  host: Host
  logger: Logger
  /** Joins an app's room for pushed notices. Without it, every app is long-polled. */
  joinRoom?: JoinRoom
  /** A label older apps show for this computer. */
  label?: string
  now?: () => number
  idleMs?: number
  gapMs?: number
  backoffMs?: number
  maxBackoffMs?: number
  byeMs?: number
  roomRestMs?: number
  recheckMs?: number
  waitSeconds?: number
}

type QueueEntry = { event: FeedEvent; via?: string | null; session: string; sending?: boolean }
type TurnRecord = Turn & { id: string; ended?: boolean }
type Ack = Omit<AckBody, "listener"> & { listener?: string }

const ACK_AS: Record<string, AckStatus> = { uncertain: "failed", blocked: "failed" }
const toAck = (id: string, result: WakeResult): Ack => ({
  id,
  status: ACK_AS[result.status] ?? (result.status as AckStatus),
  ...(result.via && { via: result.via }),
  ...(result.session && { session: result.session }),
})
const CONNECT_CONCURRENCY = 6

class AckRefused extends Error {
  constructor(status: number) {
    super(`The acknowledgement failed (HTTP ${status}). Retrying.`)
  }
}

async function runConcurrent<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  shouldStop?: () => boolean,
) {
  if (!items.length) return
  let next = 0
  let failed = false
  const run = async () => {
    while (!failed && !shouldStop?.() && next < items.length) {
      const item = items[next++]!
      try {
        await worker(item)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  const outcomes = await Promise.allSettled(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run),
  )
  throwFailure(outcomes)
}

function throwFailure(outcomes: PromiseSettledResult<unknown>[]) {
  const failures = outcomes.filter((outcome) => outcome.status === "rejected")
  const rejection = failures.find((failure) => failure.reason?.halt) ?? failures[0]
  if (rejection) throw rejection.reason
}

// A claude or codex session takes one turn at a time, so a wake for a busy one waits in this queue. T3 queues its own.
const waits = (ack: Ack) => ack.status === "queued" && ack.via !== "t3"

function startReader(origin: string, state: ConnectState, listener: string, options: Required<Omit<ConnectOptions, "joinRoom" | "label" | "dir">> & Pick<ConnectOptions, "joinRoom" | "label">) {
  const { host, logger, joinRoom, label, now, idleMs, gapMs, backoffMs, maxBackoffMs, byeMs, roomRestMs, recheckMs, waitSeconds } = options
  const app = files(state.folder(origin))
  const cache = stateCaches.get(state)
  const readSettings = () => (cache ? cache.readSettings(app.settings) : readJson<Settings>(app.settings))
  const readStatus = () => (cache ? cache.readStatus(app.status) : readJson<Partial<AppStatus>>(app.status))
  const stopping = new AbortController()
  const { signal } = stopping
  const settled = new Map<string, { ack: Ack; at: number }>()
  const pruneSettled = (ts: number) => {
    for (const [id, entry] of settled) {
      if (settled.size <= SETTLED_MAX && ts - entry.at <= SETTLED_TTL_MS) break
      settled.delete(id)
    }
  }
  const rememberSettled = (id: string, ack: Ack) => {
    const ts = now()
    settled.delete(id)
    settled.set(id, { ack, at: ts })
    pruneSettled(ts)
  }
  const getSettled = (id: string) => {
    const entry = settled.get(id)
    if (!entry) return undefined
    if (now() - entry.at > SETTLED_TTL_MS) {
      settled.delete(id)
      return undefined
    }
    return entry.ack
  }
  const pendingStarts = new Map<string, { account: string; event: FeedEvent; result?: WakeResult }>()
  const replaced = new Error("Sign-in replaced")
  const self: Record<string, string> = { id: listener, ...(label && { machine: label }) }
  let tokens: Tokens | undefined
  let polledWith: Tokens | undefined
  let cursor = 0
  let backoff = 0
  // Wakes that wait for a turn to end, in order, and the turns whose end the app has yet to hear. Both outlive a restart.
  // One pending acknowledgement per wake until the app answers, removed on the next flush.
  const saved = readJson<{ queue?: QueueEntry[]; turns?: TurnRecord[]; pending?: Ack[]; account?: string }>(app.queue) ?? {}
  const initialAccount = account(state.tokens(origin))
  const pendingAcks = new Map((saved.account === initialAccount ? saved.pending ?? [] : []).map((ack) => [ack.id, ack]))
  let queue = saved.queue ?? []
  let turns = saved.turns ?? []
  // The queue or the turns have a change the file lacks. It stays set when a save fails.
  let batchDirty = false
  const save = () => {
    if (!existsSync(app.token)) return false
    try {
      const pending = pendingAcks.size ? { pending: [...pendingAcks.values()], account: tokens ? account(tokens) : initialAccount } : {}
      writeJson(app.queue, { queue, turns, ...pending }, 0o600, false)
      batchDirty = false
      return true
    } catch (error) {
      if (isEnoent(error) && !existsSync(app.token)) return false
      throw error
    }
  }
  // Wakes handled side by side share one write. Await it before the app or a session hears of the change.
  let saving: Promise<void> | undefined
  const persist = () =>
    (saving ??= new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
      saving = undefined
      save()
    }))
  const unqueue = (id: string) => {
    queue = queue.filter((entry) => entry.event.id !== id)
    batchDirty = true
  }
  const woken = new Map<string, { turn: Turn; ended: Promise<boolean> }>()
  const blocked = new Set<string>()
  const busy = (session: string) => blocked.has(session) || queue.some((entry) => entry.session === session)
  const hold = (session: string, ended: Promise<boolean>) => {
    blocked.add(session)
    void ended.finally(() => blocked.delete(session))
  }
  const track = (record: TurnRecord, ended: Promise<boolean>) =>
    ended.then((yes) => {
      turns = yes ? turns.map((item) => (item === record ? { ...item, ended: true } : item)) : turns.filter((item) => item !== record)
      batchDirty = true
      // On failure the next reader turn retries the dirty snapshot under its normal backoff.
      const tell = () => {
        wake()
        tellEnds()
      }
      void persist().then(tell, tell)
    })
  // A turn from before a restart: its process may still run, and then it holds the session.
  for (const record of turns.filter((item) => !item.ended)) {
    const ended = host.turnEnded(record)
    if (record.pid) hold(record.session, ended)
    void track(record, ended)
  }
  const context = (id: string, signIn: string, queued = false): WakeContext => ({
    origin,
    account: signIn,
    queued,
    busy: queued ? (session) => blocked.has(session) : busy,
    onTurn: (turn, ended) => woken.set(id, { turn, ended }),
  })

  let roomId: string | null = null
  // Whether a read with this sign-in has said if the app has a room. The first one doesn't wait, so the room opens at once.
  let roomAsked = false
  let room: ReturnType<typeof watchRoom> | undefined
  let roomKey: string | undefined
  let poll: AbortController | undefined
  let pollLong = false
  let restUntil = 0
  let dirty = true
  let recheckAt = 0
  let sentStarts: number | undefined
  let wake = () => {}
  // Sends ended turns beside an open long poll. Cutting the poll could lose an event the app just handed over.
  let tellEnds = () => {}
  let telling = Promise.resolve()
  let endHalt: Error | undefined
  // A room notice shortens the gap between two turns to a short pause that a burst of notices keeps pushing back.
  let hasten = () => {}
  let noticed = false

  const note = (entry: Json) => logger.info({ connect: { origin, ...entry } })
  const record = (change: Json) => {
    if (!existsSync(app.token)) return false
    try {
      writeJson(app.status, { ...readStatus(), ...change }, 0o600, false)
    } catch (error) {
      if (isEnoent(error) && !existsSync(app.token)) return false
      throw error
    }
    cache?.invalidate(app.status)
    return true
  }
  // A notice or a change of the socket's status ends an idle pause early. The gap between two turns throttles
  // reading only: a notice cuts it to NOTICE_MS, a status change doesn't.
  const pause = (ms: number, early = false, gap = false) =>
    new Promise<void>((resolve) => {
      const started = Date.now()
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener("abort", done)
        if (wake === done) wake = () => {}
        if (gap) hasten = () => {}
        resolve()
      }
      // A notice that ended the idle pause before this one began counts too.
      let timer = setTimeout(done, gap && noticed ? Math.min(ms, NOTICE_MS) : ms)
      if (signal.aborted) return done()
      signal.addEventListener("abort", done, { once: true })
      if (early) wake = done
      if (gap) {
        hasten = () => {
          clearTimeout(timer)
          timer = setTimeout(done, Math.max(0, Math.min(NOTICE_MS, ms - (Date.now() - started))))
        }
      }
    })

  const closeRoom = () => {
    room?.close()
    room = roomKey = undefined
  }
  const changed = (notice: boolean) => {
    if (room?.failed()) {
      restUntil = now() + roomRestMs
      note({ event: "room_failed" })
      closeRoom()
    } else if (notice || room?.connected()) {
      dirty = true
      // A long poll that started while the socket was down gives way to one short read. A short read isn't cut.
      if (pollLong) poll?.abort()
    }
    wake()
    if (notice) {
      noticed = true
      hasten()
    }
  }
  // One socket per room and token: the app checks the token when the socket connects.
  const syncRoom = () => {
    const key = joinRoom && tokens && roomId && now() >= restUntil ? JSON.stringify([tokens.accessToken, roomId]) : undefined
    if (key === roomKey) return
    closeRoom()
    if (!key || !joinRoom || !tokens || !roomId) return
    roomKey = key
    const socket = joinRoom({ origin, room: roomId, params: self, headers: { authorization: `Bearer ${tokens.accessToken}`, [LISTENER_HEADER]: listener } })
    room = watchRoom(socket, changed)
  }

  // A new sign-in can replace this one during any request.
  const current = (other?: Tokens) => other?.accessToken === tokens?.accessToken && other?.refreshToken === tokens?.refreshToken
  const checkConnection = () => {
    if (!current(state.tokens(origin))) throw replaced
    if (endHalt) throw endHalt
  }

  type Send = (path: string, init?: RequestInit) => Promise<Response>

  async function turn(): Promise<number> {
    if (settled.size) pruneSettled(now())
    const saved = state.tokens(origin)
    if (!saved) return -1
    if (batchDirty) await persist()
    if (!current(saved)) {
      settled.clear()
      pendingStarts.clear()
      if (account(saved) !== (tokens ? account(tokens) : initialAccount)) pendingAcks.clear()
      cursor = 0
      roomId = null
      roomAsked = false
      dirty = true
    }
    tokens = saved
    const settings = readSettings()
    if (!settings?.enabled || readStatus()?.stopped) {
      closeRoom()
      return idleMs
    }
    const signIn = account(tokens)
    let renewed = false
    // Wakes of distinct sessions acknowledge side by side, so a 401 they all get renews the token once.
    let renewing: Promise<void> | undefined
    const renew = () =>
      (renewing ??= (async () => {
        renewed = true
        checkConnection()
        const next = await refresh(tokens!, now(), signal).catch((error) => {
          checkConnection()
          throw error.refused ? halt(SIGN_IN, "sign_in") : error
        })
        checkConnection()
        writeJson(app.token, next)
        cache?.invalidate(app.token)
        tokens = next
      })().finally(() => (renewing = undefined)))
    const send: Send = async (path, init = {}) => {
      const go = async () => {
        const used = tokens!.accessToken
        const res = await fetch(new URL(path, origin), { signal, ...init, headers: { ...(init.headers as Record<string, string>), [LISTENER_HEADER]: listener, authorization: `Bearer ${used}` } })
        return { res, used }
      }
      checkConnection()
      let { res, used } = await go()
      // A request that went out before another one renewed the token tries again with the new one.
      if (res.status === 401 && (tokens!.accessToken !== used || !renewed || renewing)) {
        await res.body?.cancel()
        if (tokens!.accessToken === used) await renew()
        ;({ res } = await go())
      }
      checkConnection()
      if (res.status === 401) throw halt(SIGN_IN, "sign_in")
      if (res.status === 403) throw halt(NOT_ADMIN, "not_admin")
      return res
    }

    if (tokens.expiresAt - EARLY_MS < now()) await renew()
    syncRoom()
    // An acknowledgement the app refuses holds up neither the others nor the read. The turn fails at its end, so the retry backs off.
    let refused: AckRefused | undefined
    const rememberRefusal = (error: unknown) => {
      if (!(error instanceof AckRefused)) throw error
      refused ??= error
    }
    const flush = async <T>(items: readonly T[], worker: (item: T) => Promise<void>) => {
      const attempt = (item: T) => worker(item).catch(rememberRefusal)
      // Save successful changes even on failure, without masking a halt if the save also fails.
      const outcomes = await Promise.allSettled([runConcurrent(items, CONNECT_CONCURRENCY, attempt, () => signal.aborted)])
      if (batchDirty) outcomes.push(...await Promise.allSettled([persist()]))
      throwFailure(outcomes)
    }
    await flush([...pendingAcks.values()], async (ack) => {
      await (await post(ack, send)).body?.cancel()
      pendingAcks.delete(ack.id)
      batchDirty = true
    })
    let waiting = false
    for (const [key, pending] of pendingStarts) {
      if (pending.account !== signIn) continue
      if (!pending.result) {
        waiting = true
        continue
      }
      pendingStarts.delete(key)
      await handle(pending.event, send, signIn, settings, pending.result).catch(rememberRefusal)
    }
    await flush(ready(), (entry) => drain(entry, send, signIn))
    // The app accepts an end only after it has recorded the wake, even if the turn finished during a failed save.
    // Each completion during a poll can trigger another flush. Retry failures only on the next reader turn.
    const attemptedEnds = new Set<string>()
    const flushEnds = () => flush(
      turns.filter((item) => item.ended && !pendingAcks.has(item.id) && !attemptedEnds.has(item.id)),
      (item) => {
        attemptedEnds.add(item.id)
        return end(item, send)
      },
    )
    await flushEnds()
    if (queue.length) waiting = true
    const starts = settings.starts ? 1 : 0
    const live = room?.connected()
    // The app learns whether this computer may start sessions only from a read.
    if (live && !dirty && starts === sentStarts && now() < recheckAt) {
      if (refused) throw refused
      return idleMs
    }
    dirty = false
    polledWith = tokens
    poll = new AbortController()
    const asking = Boolean(joinRoom) && !roomAsked && now() >= restUntil
    const wait = live || asking || refused ? 0 : waiting ? 2 : waitSeconds
    pollLong = wait > 0
    const query = new URLSearchParams({ after: String(cursor), wait: String(wait), ...self, starts: String(starts) })
    if (starts) {
      // Older apps reject the entire read if a project contains a slash, but ignore unknown parameters.
      for (const project of projectNames((await host.projects?.()) ?? [])) query.append(project.includes("/") ? "repo" : "project", project)
    }
    let endError: Error | undefined
    if (pollLong) {
      // Transient failures retry next turn. Loss of permission stops even an open poll.
      tellEnds = () => {
        telling = telling.then(flushEnds).catch((error) => {
          if (!error?.halt) {
            endError ??= error
            return
          }
          endHalt = error
          poll?.abort()
        })
      }
      // A turn may have ended since the flush above.
      tellEnds()
    }
    const readPage = async (controller: AbortController) => {
      const res = await send(`${FEED_PATH}?${query}`, { signal: AbortSignal.any([signal, controller.signal]) })
        .catch((error) => {
          if (signal.aborted || !poll?.signal.aborted) throw error
        })
        .finally(() => (tellEnds = () => {}))
      poll = undefined
      if (!res) {
        await telling
        if (endError) throw endError
        if (refused) throw refused
        return undefined
      }
      if (!res.ok) {
        await res.body?.cancel()
        throw new Error(`The app answered ${res.status}. Retrying.`)
      }
      sentStarts = starts
      roomAsked = true
      roomId = res.headers.get(ROOM_HEADER)
      syncRoom()
      return res.status === 204 ? null : v.parse(PageSchema, await res.json())
    }
    let page = await readPage(poll)
    const seen = new Set<string>()
    const replayLimit = pendingAcks.size + SETTLED_MAX
    if (page === undefined) return 0
    checkConnection()
    record({ lastPollAt: new Date(now()).toISOString(), error: null })
    // Read again within a minute, whether or not this turn gets to the end. An empty read keeps a recheck already set for events.
    if (page?.events.length || recheckAt <= now()) recheckAt = now() + recheckMs
    while (page) {
      const before = seen.size
      // One session's events go in order, and distinct sessions go side by side, so a slow wake holds up only its own.
      type ParsedItem = { ok: true; event: FeedEvent } | { ok: false; raw: unknown }
      const sessions = new Map<unknown, ParsedItem[]>()
      for (const raw of page.events) {
        const parsed = v.safeParse(FeedEventSchema, raw)
        const id = parsed.success ? parsed.output.id : rawEventId(raw)
        if (typeof id === "string") {
          if (seen.has(id)) continue
          seen.add(id)
          // Count replays for pagination, but only the flush may retry a saved acknowledgement.
          if (pendingAcks.has(id)) continue
        }
        const key = parsed.success ? (parsed.output.session ?? parsed.output.dropId) : raw
        const item: ParsedItem = parsed.success ? { ok: true, event: parsed.output } : { ok: false, raw }
        let bucket = sessions.get(key)
        if (!bucket) {
          bucket = []
          sessions.set(key, bucket)
        }
        bucket.push(item)
      }
      const outcomes = await Promise.allSettled(
        [...sessions.values()].map(async (items) => {
          for (const item of items) {
            // A read or an earlier wake may have outlasted the permission to dispatch.
            checkConnection()
            const latest = readSettings()
            if (signal.aborted || !latest?.enabled) return false
            if (item.ok) await handle(item.event, send, signIn, latest).catch(rememberRefusal)
            else await refuse(item.raw, send).catch(rememberRefusal)
          }
          return true
        }),
      )
      throwFailure(outcomes)
      if (outcomes.some((outcome) => outcome.status === "fulfilled" && !outcome.value)) return idleMs
      const advanced = page.cursor > cursor
      cursor = Math.max(cursor, page.cursor)
      if (page.events.length >= FEED_PAGE) {
        dirty = true
        // More is waiting, so the next read takes the short pause of a notice. A page that repeats keeps the full gap.
        if (advanced) noticed = true
      }
      // Backoff can outlast the resend interval. Read past refused replays while
      // the app holds them, stopping on repeats or at the replay cache budget.
      if (!refused || page.events.length < FEED_PAGE || seen.size === before || seen.size >= replayLimit) break
      checkConnection()
      query.set("after", String(cursor))
      query.set("wait", "0")
      pollLong = false
      poll = new AbortController()
      page = await readPage(poll)
    }
    await telling
    if (endError) throw endError
    if (refused) throw refused
    backoff = 0
    return 0
  }

  async function wakeOne(event: FeedEvent, signIn: string): Promise<WakeResult> {
    const session = event.session
    if (session !== null) {
      if (!(await host.find(session))) return { status: "elsewhere", session }
      // A wake the app won't let go yet still goes before this one.
      if (busy(session)) return { status: "queued", via: session.split(":")[0], session }
    }
    return host.send(event, context(event.id, signIn))
  }

  // Matched by id: an unacknowledged event comes back, possibly with a seq below the cursor.
  async function handle(event: FeedEvent, send: Send, signIn: string, settings: Settings, startResult?: WakeResult) {
    // After a restart only the saved acknowledgement remembers this wake. The flush owns its retries.
    if (pendingAcks.has(event.id)) return
    let ack = getSettled(event.id)
    if (!ack) {
      const known = plain(event)
      if (event.kind === "start" && known && settings.starts && !startResult) {
        const key = JSON.stringify([signIn, event.id])
        if (pendingStarts.has(key)) return
        const pending: { account: string; event: FeedEvent; result?: WakeResult } = { account: signIn, event }
        pendingStarts.set(key, pending)
        host.start(event, context(event.id, signIn)).then(
          (result) => (pending.result = result),
          () => (pending.result = { status: "failed" }),
        ).finally(() => wake())
        return
      }
      let result = startResult ?? (known && event.kind !== "start" ? await wakeOne(event, signIn) : { status: "failed" as const })
      if (result.status === "busy") return
      // A busy session would otherwise collect every wake.
      if (result.status === "queued" && result.via !== "t3" && queue.filter((entry) => entry.session === result.session).length >= MAX_QUEUED) result = { status: "failed" }
      // The app sends an unacknowledged event again after a minute. That is the retry for a failed wake, until it is old.
      if (known && event.kind !== "start" && result.status === "failed" && now() - Date.parse(event.createdAt) < SENT_MS) {
        note({ event: "wake_failed", id: event.id, kind: event.kind })
        return
      }
      ack = toAck(event.id, result)
      if (ack.status === "elsewhere") ack.listener = listener
      rememberSettled(event.id, ack)
      if (waits(ack) || (woken.has(event.id) && (ack.status === "delivered" || ack.status === "queued"))) pendingAcks.set(event.id, ack)
      await follow(event, ack)
    } else if (batchDirty) {
      // The save failed the first time this event came, so the app still waits for its answer.
      await persist()
    }
    const res = await acknowledge(ack, send)
    if (pendingAcks.delete(event.id)) batchDirty = true
    await res.body?.cancel()
    note({ event: "acknowledged", id: event.id, kind: event.kind, status: ack.status, http: res.status })
  }

  function rawEventId(raw: unknown) {
    return typeof raw === "object" && raw !== null && "id" in raw ? raw.id : undefined
  }

  /** Acknowledges an event that isn't one as failed, so the app stops sending it. One with no id can't be answered. */
  async function refuse(raw: unknown, send: Send) {
    const id = rawEventId(raw)
    if (typeof id !== "string") return note({ event: "malformed" })
    await (await acknowledge({ id, status: "failed" }, send)).body?.cancel()
    note({ event: "acknowledged", id, status: "failed" })
  }

  /** Queues a wake that waits for a busy session, and keeps a delivered wake's turn until the app hears that it ended. */
  async function follow(event: FeedEvent, ack: Ack, dirtyQueue = false) {
    const woke = woken.get(event.id)
    woken.delete(event.id)
    const queued = queue.some((entry) => entry.event.id === event.id)
    if (waits(ack) && !queued) {
      queue = [...queue, { event, via: ack.via, session: ack.session! }]
      dirtyQueue = true
    } else if (!waits(ack) && queued) {
      queue = queue.filter((entry) => entry.event.id !== event.id)
      dirtyQueue = true
    }
    if (woke) {
      if (waits(ack) || (ack.status === "delivered" && ack.via !== "t3")) hold(ack.session!, woke.ended)
      if (ack.status === "delivered" || (ack.status === "queued" && ack.via === "t3")) {
        const item: TurnRecord = { id: event.id, ...woke.turn }
        turns = [...turns, item]
        dirtyQueue = true
        void track(item, woke.ended)
      }
    }
    if (dirtyQueue) {
      batchDirty = true
      await persist()
    }
  }

  /** The first queued wake of each session that no running turn holds. One with an older acknowledgement to send waits for it. */
  function ready() {
    const heads = new Map<string, QueueEntry>()
    for (const entry of queue) if (!heads.has(entry.session)) heads.set(entry.session, entry)
    return [...heads.values()].filter((entry) => !blocked.has(entry.session) && !pendingAcks.has(entry.event.id))
  }

  async function post(ack: Ack, send: Send) {
    const res = await send(`${FEED_PATH}/ack`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ack) })
    if (!retryable(res.status)) return res
    await res.body?.cancel()
    throw new AckRefused(res.status)
  }

  async function acknowledge(ack: Ack, send: Send) {
    const res = await post(ack, send)
    if (res.ok) return res
    await res.body?.cancel()
    throw new AckRefused(res.status)
  }

  // Claims the wake as delivered first: the app answers with the status it keeps, so a message cancelled meanwhile never reaches the session.
  async function drain(entry: QueueEntry, send: Send, signIn: string) {
    const { event, via, session } = entry
    // The service stopped while this wake went out. It may have arrived, so it is not sent again.
    if (entry.sending) {
      const res = await post({ id: event.id, status: "failed", ...(via && { via }), session }, send)
      await res.body?.cancel()
      unqueue(event.id)
      return note({ event: "unqueued", id: event.id, status: "uncertain" })
    }
    const claim = await post({ id: event.id, status: "delivered", ...(via && { via }), session }, send)
    const kept = claim.ok ? (v.safeParse(AckResponseSchema, await claim.json()).output as { status?: string } | undefined)?.status ?? "delivered" : (await claim.body?.cancel(), claim.status)
    if (kept !== "delivered") {
      unqueue(event.id)
      return note({ event: "unqueued", id: event.id, status: kept })
    }
    entry.sending = true
    try {
      await persist()
    } catch (error) {
      // Nothing went out, so the next turn sends it instead of reporting it as uncertain.
      delete entry.sending
      throw error
    }
    const ack = toAck(event.id, await host.send({ ...event, session }, context(event.id, signIn, true)))
    delete entry.sending
    rememberSettled(event.id, ack)
    if (ack.status !== "delivered") pendingAcks.set(event.id, ack)
    await follow(event, ack, true)
    if (ack.status !== "delivered") {
      await (await acknowledge(ack, send)).body?.cancel()
      pendingAcks.delete(event.id)
      batchDirty = true
    }
    note({ event: "acknowledged", id: event.id, kind: event.kind, status: ack.status })
  }

  // Sent once. An app that doesn't know `ended` answers 400, and nothing waits on it.
  async function end(item: TurnRecord, send: Send) {
    const res = await post({ id: item.id, status: "ended" }, send)
    await res.body?.cancel()
    turns = turns.filter((other) => other !== item)
    batchDirty = true
    note({ event: "ended", id: item.id, http: res.status })
  }

  async function loop() {
    let last = 0
    while (!signal.aborted) {
      await pause(Math.max(0, last + gapMs - Date.now()), false, true)
      noticed = false
      last = Date.now()
      let next: number
      let failed = false
      try {
        endHalt = undefined
        try {
          next = await turn()
        } finally {
          await telling
          if (endHalt) checkConnection()
        }
        if (next < 0) break
      } catch (error) {
        if (signal.aborted) break
        if (error === replaced) continue
        const reason = (error as { halt?: HaltReason }).halt
        if (reason) {
          record({ error: (error as Error).message, stopped: reason })
          note({ event: "stopped", reason })
          await goodbye(reason)
          continue
        }
        failed = true
        // With the socket open nothing else asks for this read again.
        dirty = true
        backoff = Math.min(backoff ? backoff * 2 : backoffMs, maxBackoffMs)
        const message = error instanceof TypeError ? `Could not reach the app (${(error.cause as { code?: string })?.code ?? "network error"}). Retrying.` : (error as Error).message
        // The same disk failure can prevent writing the status. Keep retrying the queue.
        try {
          record({ error: message })
        } catch {}
        note({ event: "poll_failed", reason: message })
        next = backoff
      }
      await pause(next, !failed)
    }
    closeRoom()
  }

  /** Tells the app this computer stopped reading, with the reason when it stopped on its own. */
  async function goodbye(reason?: HaltReason) {
    closeRoom()
    const signedIn = state.tokens(origin) ?? tokens
    if (!polledWith || !signedIn || account(signedIn) !== account(polledWith)) return
    polledWith = undefined
    try {
      const res = await fetch(new URL(`${FEED_PATH}/bye`, origin), {
        method: "POST",
        headers: { authorization: `Bearer ${signedIn.accessToken}`, "content-type": "application/json", [LISTENER_HEADER]: listener },
        body: JSON.stringify({ ...self, ...(reason && { reason }) }),
        signal: AbortSignal.timeout(byeMs),
      })
      await res.body?.cancel()
    } catch {}
  }

  const running = loop()
  let stopped: Promise<void> | undefined
  return {
    origin,
    nudge: () => wake(),
    live: () => room?.connected() ?? false,
    /** Stops reading and says goodbye. Call before the sign-in is removed, so the goodbye can still sign in. */
    stop: () =>
      (stopped ??= (async () => {
        stopping.abort()
        await running
        if (saving) await saving
        await goodbye()
      })()),
  }
}

/**
 * Runs one reader per connected app under `dir`, starting readers for apps connected later (by this process or
 * another) and ending those disconnected. Returns the state changes the Link page needs, which also start and stop
 * readers at once, and `stop`, which says goodbye to every app.
 */
export function startConnect(options: ConnectOptions) {
  const {
    dir, host, logger, joinRoom, label, now = Date.now, idleMs = 2000, gapMs = 1000, backoffMs = 2000, maxBackoffMs = 60_000,
    byeMs = BYE_MS, roomRestMs = 10 * 60_000, recheckMs = RECHECK_MS, waitSeconds = MAX_WAIT_SECONDS,
  } = options
  const state = connectState(dir)
  const listener = listenerId(dir)
  const readers = new Map<string, ReturnType<typeof startReader>>()
  const leaving = new Set<string>()
  const settings = { host, logger, joinRoom, label, now, idleMs, gapMs, backoffMs, maxBackoffMs, byeMs, roomRestMs, recheckMs, waitSeconds }

  function sync() {
    const origins = state.origins()
    const current = new Set(origins)
    for (const origin of origins) if (!readers.has(origin) && !leaving.has(origin)) readers.set(origin, startReader(origin, state, listener, settings))
    for (const [origin, reader] of readers) {
      if (current.has(origin)) continue
      readers.delete(origin)
      void reader.stop()
    }
  }
  sync()
  const scan = setInterval(sync, idleMs)
  scan.unref()
  const live = (app: AppStatus): LiveAppStatus => ({ ...app, live: readers.get(app.origin)?.live() ?? false })

  return {
    listener,
    status: () => state.status().map(live),
    begin,
    /** Saves the sign-in `pending` started, for `pending.origin`, and starts its reader. */
    async finish(pending: Pending, reply: { code: string; iss?: string }, { starts = false } = {}) {
      state.save(await exchange(pending, reply), { enabled: true, starts })
      readers.get(pending.origin)?.nudge()
      sync()
      return live(state.status().find((app) => app.origin === pending.origin)!)
    },
    set(origin: string, patch: Partial<Settings>) {
      const status = state.set(origin, patch)
      readers.get(origin)?.nudge()
      return live(status)
    },
    /** Says goodbye to one app and forgets its sign-in. Every other app keeps reading. */
    async disconnect(origin: string) {
      const reader = readers.get(origin)
      readers.delete(origin)
      leaving.add(origin)
      try {
        await reader?.stop()
        return state.disconnect(origin)
      } finally {
        leaving.delete(origin)
      }
    },
    async stop() {
      clearInterval(scan)
      const all = [...readers.values()]
      readers.clear()
      await Promise.all(all.map((reader) => reader.stop()))
    },
  }
}
export type Connect = ReturnType<typeof startConnect>
