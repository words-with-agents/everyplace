// `everyplace drop`: read this account's owner feed in Drop and wake the session each event names, or
// start a new one when `--allow-start` is on (drop-start.mjs).
// Off by default. `everyplace link serve` runs the reader, which reads `feed.json` on every turn, so
// `enable` and `disable` work without a restart. Events carry ids only, and so do the logs and status.
import { createHash, randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { route, runnerScope } from "./automation.mjs"
import { turnEnded } from "./drop-deliver.mjs"
import { connect, dropFiles, FEED_PATH, readJson, readTokens, refresh, saveTokens, writeJson } from "./drop-oauth.mjs"
import { joinDropRoom } from "./drop-room.mjs"

export const DEFAULT_ORIGIN = "https://drop.vitehub.dev"
const WAIT_SECONDS = 50
// Drop answers at most this many events at once. A full page means more may wait.
const FULL_PAGE = 20
// While the room's socket is open, nothing tells this computer that Drop sends an event again after 60 s.
const RECHECK_MS = 61_000
// Drop sends an unacknowledged event again after 60 s. That is the retry for a failed wake, until this age.
const RETRY_FOR_MS = 10 * 60_000
const EARLY_MS = 30_000
// A room notice waits this long for more of its burst before the feed is read, even inside the gap between turns.
const NOTICE_MS = 25
// A goodbye that Drop doesn't answer in time, or answers 404 as a Drop from before goodbyes does, is dropped.
const BYE_MS = 2000
// deliver() reports "uncertain" when a wake may have arrived unconfirmed. Waking again could send it twice.
const ACK_AS = { uncertain: "failed", blocked: "failed" }
const ACK_PATH = `${FEED_PATH}/ack`
const ackRequest = ack => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ack) })
const toAck = (id, result) => ({ id, status: ACK_AS[result.status] ?? result.status, ...(result.via && { via: result.via }), ...(result.session && { session: result.session }) })
// A claude or codex session takes one turn at a time, so a wake for a busy one waits in Everyplace's queue. T3 queues its own.
const waits = ack => ack.status === "queued" && ack.via !== "t3"
// A session that never ends its turn would otherwise collect every wake. Past this, a wake fails like an unreachable session.
const MAX_QUEUED = 20
// Drop may answer these to any request. Every other refusal of an acknowledgement is final.
const retryable = status => status >= 500 || status === 408 || status === 429
const connection = tokens => JSON.stringify([tokens?.origin, tokens?.clientId])
// A failed start may have half-run, so it is acknowledged at once and never tried again.
const ONCE = new Set(["start"])

const SIGN_IN = "Drop did not accept this computer's sign-in. Sign in again with everyplace drop connect."
const NOT_ADMIN = "This Drop account is not an admin, so it has no agent feed."

// These go into an agent's prompt. Whoever runs the Drop writes them, so they must be plain ids and never a sentence.
const PROMPT_IDS = ["dropId", "messageId", "questionId", "actionId"]
const plain = event => Number.isInteger(event.version) && PROMPT_IDS.every(name => event[name] === undefined || /^[\p{L}\p{N}_.:-]{1,100}$/u.test(event[name]))

const halt = (message, reason) => Object.assign(new Error(message), { halt: reason })

/**
 * Reads the feed while `feed.json` says enabled and a sign-in is saved, one request at a time.
 * `handlers` maps an event kind to `(event, { resolver }) => ({ status, via, session })`, the shape of
 * `deliver` in drop-deliver.mjs. A kind with no handler is acknowledged `failed`.
 * A handler hands the turn it woke to `onTurn`; `watch` follows such a turn again after a restart (`turnEnded`).
 * `machine` labels this computer in Drop. `thumbprint`, the machine key's, tells two computers with one label
 * apart: Drop gets a hash of it, never the key. Returns `{ stop }`, which tells Drop this computer went offline.
 * When a feed answer names the owner's room (`Agent-Feed-Room`), the reader joins it and reads the feed only when
 * a notice comes, the socket (re)connects, or events it got may come back. While the socket is down, or Drop names
 * no room, it long-polls as before. A room that keeps refusing the socket is left alone for `roomRestMs`.
 */
export function startDropFeed({ where, machine, thumbprint, logger, handlers, env = process.env, watch = turn => turnEnded(turn, { env }), now = Date.now, idleMs = 2000, gapMs = 1000, backoffMs = 2000, maxBackoffMs = 60_000, byeMs = BYE_MS, roomRestMs = 10 * 60_000, recheckMs = RECHECK_MS }) {
  const files = dropFiles(where)
  const stopping = new AbortController()
  const { signal } = stopping
  const settled = new Map()
  const pendingStarts = new Map()
  const replaced = new Error("Drop connection replaced")
  let tokens
  let feedOrigin, account
  let cursor = 0
  let backoff = 0
  // Wakes that wait for a turn to end, in order, and the turns whose end Drop has yet to hear, by ids. Both outlive a restart.
  const state = readJson(files.queue) ?? {}
  let queue = state.queue ?? []
  let turns = state.turns ?? []
  const save = () => writeJson(files.queue, { queue, turns })
  const unqueue = id => {
    queue = queue.filter(entry => entry.event.id !== id)
    save()
  }
  // The turn each handler woke, by event id, and the sessions a running turn holds.
  const woken = new Map()
  const onTurn = id => (turn, ended) => woken.set(id, { turn, ended })
  const blocked = new Set()
  const hold = (session, ended) => {
    blocked.add(session)
    ended.finally(() => blocked.delete(session))
  }
  const track = (record, ended) => ended.then(yes => {
    turns = yes ? turns.map(item => item === record ? { ...item, ended: true } : item) : turns.filter(item => item !== record)
    save()
  })
  // A turn from before a restart: its process may still run, and then it holds the session.
  for (const record of turns.filter(item => !item.ended)) {
    const ended = watch(record)
    if (record.pid) hold(record.session, ended)
    track(record, ended)
  }
  let polledWith
  let stopped
  let roomId = null
  let room, roomKey, poll, pollLong
  let restUntil = 0
  let dirty = true
  let recheckAt = Infinity
  let sentStarts
  let wake = () => {}
  // A room notice shortens the gap between two turns to a short pause that a burst of notices keeps pushing back.
  let hasten = () => {}
  let noticed = false
  const id = thumbprint && createHash("sha256").update(`everyplace drop feed\n${thumbprint}`).digest("base64url").slice(0, 32)
  const self = { machine, ...(id && { id }) }

  const note = entry => logger.info({ dropFeed: entry })
  const record = change => writeJson(files.status, { ...readJson(files.status), ...change })
  // A notice or a change of the socket's status ends an idle pause early. The gap between two turns throttles
  // polling only: a notice cuts it to NOTICE_MS, a status change doesn't.
  const pause = (ms, early = false, gap = false) => new Promise(resolve => {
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
  const changed = notice => {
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
  // One socket per connection and room. A renewed token opens a new one, because Drop checks it when it connects.
  const syncRoom = () => {
    const key = roomId && now() >= restUntil ? JSON.stringify([tokens.origin, tokens.accessToken, roomId]) : undefined
    if (key === roomKey) return
    closeRoom()
    if (!key) return
    roomKey = key
    room = joinDropRoom({ origin: tokens.origin, room: roomId, self, token: tokens.accessToken, onChange: changed })
  }

  // A browser sign-in can replace this connection during any request, even at the same origin.
  const current = saved => saved?.origin === tokens?.origin && saved?.accessToken === tokens?.accessToken && saved?.refreshToken === tokens?.refreshToken
  const checkConnection = () => {
    if (!current(readTokens(where))) throw replaced
  }

  async function turn() {
    const saved = readTokens(where)
    if (!current(saved)) {
      settled.clear()
      pendingStarts.clear()
      cursor = 0
      roomId = null
      dirty = true
    }
    tokens = saved
    if (!readJson(files.config)?.enabled || !tokens || readJson(files.status)?.stopped) {
      closeRoom()
      return idleMs
    }
    feedOrigin = tokens.origin
    account = connection(tokens)
    let renewed = false
    let renewing
    const renew = () => (renewing ??= (async () => {
      renewed = true
      checkConnection()
      const next = await refresh(tokens, now(), signal).catch(error => {
        checkConnection()
        throw error.refused ? halt(SIGN_IN, "sign_in") : error
      })
      checkConnection()
      saveTokens(where, next)
      tokens = next
    })().finally(() => { renewing = undefined }))
    const send = async (path, init = {}) => {
      const go = async () => {
        const used = tokens.accessToken
        const res = await fetch(new URL(path, tokens.origin), { signal, ...init, headers: { ...init.headers, authorization: `Bearer ${used}` } })
        return { res, used }
      }
      checkConnection()
      let { res, used } = await go()
      if (res.status === 401 && (tokens.accessToken !== used || !renewed || renewing)) {
        await res.body?.cancel()
        if (tokens.accessToken === used) await renew()
        ;({ res } = await go())
      }
      checkConnection()
      if (res.status === 401) throw halt(SIGN_IN, "sign_in")
      if (res.status === 403) throw halt(NOT_ADMIN, "not_admin")
      return res
    }

    if (tokens.expiresAt - EARLY_MS < now()) await renew()
    syncRoom()
    let waiting = false
    for (const [key, pending] of pendingStarts) {
      if (pending.account !== account) continue
      if (!pending.result) {
        waiting = true
        continue
      }
      pendingStarts.delete(key)
      await handle(pending.event, null, send, pending.result)
    }
    for (const entry of ready()) await drain(entry, send)
    for (const record of turns.filter(item => item.origin === feedOrigin && item.ended)) await end(record, send)
    if (queue.some(entry => entry.origin === feedOrigin)) waiting = true
    const starts = readJson(files.config)?.startOrigin === feedOrigin ? 1 : 0
    const live = room?.connected()
    // Drop learns whether this computer may start sessions only from a read.
    if (live && !dirty && starts === sentStarts && now() < recheckAt) return idleMs
    dirty = false
    polledWith = tokens
    poll = new AbortController()
    pollLong = !live
    const query = new URLSearchParams({ after: cursor, wait: live ? 0 : waiting ? 2 : WAIT_SECONDS, ...self, starts })
    const res = await send(`${FEED_PATH}?${query}`, { signal: AbortSignal.any([signal, poll.signal]) }).catch(error => {
      if (signal.aborted || !poll.signal.aborted) throw error
    })
    poll = undefined
    if (!res) return 0
    if (!res.ok) {
      await res.body?.cancel()
      throw new Error(`Drop answered ${res.status}. Retrying.`)
    }
    sentStarts = starts
    roomId = res.headers.get("agent-feed-room")
    syncRoom()
    const page = res.status === 204 ? null : await res.json()
    checkConnection()
    record({ lastPollAt: new Date(now()).toISOString(), error: null })
    // Drop sends an unacknowledged event again after 60 s, whether or not this turn gets to the end.
    if (page?.events.length) recheckAt = now() + recheckMs
    if (page) {
      // One session's events go in order, and distinct sessions go side by side, so a slow wake holds up only its own.
      const sessions = Map.groupBy(page.events, event => event.session ?? event.dropId ?? event.id)
      const outcomes = await Promise.allSettled([...sessions.values()].map(async events => {
        for (const event of events) {
          // A poll or an earlier wake may have outlasted the permission to dispatch.
          checkConnection()
          const config = readJson(files.config)
          if (signal.aborted || !config?.enabled || account !== connection(readTokens(where))) return false
          await handle(event, config, send)
        }
        return true
      }))
      const failure = outcomes.find(outcome => outcome.status === "rejected")
      if (failure) throw failure.reason
      if (outcomes.some(outcome => !outcome.value)) return idleMs
      cursor = Math.max(cursor, page.cursor)
      if (page.events.length >= FULL_PAGE) dirty = true
    }
    if (!page?.events.length && recheckAt <= now()) recheckAt = Infinity
    backoff = 0
    return 0
  }

  // Matched by id: an unacknowledged event comes back, possibly with a seq below the cursor.
  async function handle(event, config, send, startResult) {
    let ack = settled.get(event.id)
    if (!ack) {
      const handler = plain(event) ? handlers[event.kind] : undefined
      if (event.kind === "start" && handler && !startResult) {
        const key = JSON.stringify([account, event.id])
        if (pendingStarts.has(key)) return
        const pending = { account, event }
        pendingStarts.set(key, pending)
        Promise.resolve(handler(event, { origin: feedOrigin, onTurn: onTurn(event.id) })).then(
          result => { pending.result = result },
          () => { pending.result = { status: "failed" } },
        )
        return
      }
      const wake = (session, options) => blocked.has(session)
        ? queue.filter(entry => entry.session === session).length < MAX_QUEUED ? { status: "queued", via: session.split(":")[0], session } : { status: "failed" }
        : handler({ ...event, session }, { resolver: config.resolver, onTurn: onTurn(event.id), ...options })
      let result = startResult
      if (!result && handler && event.kind === "comment" && config.reuse?.account === account) {
        result = await route(where, ["drop", account, config.reuse.grant, runnerScope(where, env)], [event.dropId, event.project], event.id, (previous, binding) => {
          if (event.session || config.resolver) return wake(event.session, { reuse: true })
          return wake(previous, { reuse: true, binding })
        })
        if (result.status === "busy") return
      }
      result ??= handler ? await wake(event.session) : { status: "failed" }
      if (handler && result.status === "failed" && !ONCE.has(event.kind) && now() - Date.parse(event.createdAt) < RETRY_FOR_MS) {
        note({ event: "wake_failed", id: event.id, kind: event.kind })
        return
      }
      ack = toAck(event.id, result)
      settled.set(event.id, ack)
      follow(event, ack)
    }
    const res = await acknowledge(ack, send)
    await res.body?.cancel()
    if (event.kind === "start") {
      const starts = readJson(files.starts) ?? []
      const entry = starts.find(item => item.origin === feedOrigin && item.id === event.id)
      if (entry && !entry.confirmed) {
        entry.confirmed = true
        writeJson(files.starts, starts)
      }
    }
    note({ event: "acknowledged", id: event.id, kind: event.kind, status: ack.status, http: res.status })
  }

  /** Queues a wake that waits for a busy session, and keeps a delivered wake's turn until Drop hears that it ended. */
  function follow(event, ack) {
    const woke = woken.get(event.id)
    woken.delete(event.id)
    const queued = queue.some(entry => entry.event.id === event.id)
    if (waits(ack) && !queued) {
      queue = [...queue, { origin: feedOrigin, event, via: ack.via, session: ack.session }]
      save()
    }
    if (!waits(ack) && queued) unqueue(event.id)
    if (!woke) return
    if (waits(ack) || (ack.status === "delivered" && ack.via !== "t3")) hold(ack.session, woke.ended)
    if (ack.status === "delivered" || (ack.status === "queued" && ack.via === "t3")) {
      const record = { origin: feedOrigin, id: event.id, ...woke.turn }
      turns = [...turns, record]
      save()
      track(record, woke.ended)
    }
  }

  /** The first queued wake of each session that no turn from this process holds. */
  function ready() {
    const heads = new Map()
    for (const entry of queue) if (entry.origin === feedOrigin && !heads.has(entry.session)) heads.set(entry.session, entry)
    return [...heads.values()].filter(entry => !blocked.has(entry.session))
  }

  async function acknowledge(ack, send) {
    const res = await send(ACK_PATH, ackRequest(ack))
    if (!res.ok) {
      await res.body?.cancel()
      throw new Error(`Drop acknowledgement failed (HTTP ${res.status}). Retrying.`)
    }
    return res
  }

  // Claims the wake as delivered first: Drop answers with the status it keeps, so a message cancelled meanwhile never reaches the session.
  async function drain(entry, send) {
    const { event, via, session } = entry
    // The service stopped while this wake went out. It may have arrived, so it is not sent again.
    if (entry.sending) {
      const res = await send(ACK_PATH, ackRequest({ id: event.id, status: "failed", via, session }))
      await res.body?.cancel()
      if (retryable(res.status)) throw new Error(`Drop acknowledgement failed (HTTP ${res.status}). Retrying.`)
      unqueue(event.id)
      return note({ event: "unqueued", id: event.id, status: "uncertain" })
    }
    const claim = await send(ACK_PATH, ackRequest({ id: event.id, status: "delivered", via, session }))
    if (retryable(claim.status)) {
      await claim.body?.cancel()
      throw new Error(`Drop acknowledgement failed (HTTP ${claim.status}). Retrying.`)
    }
    const kept = claim.ok ? (await claim.json()).status ?? "delivered" : (await claim.body?.cancel(), claim.status)
    if (kept !== "delivered") {
      unqueue(event.id)
      return note({ event: "unqueued", id: event.id, status: kept })
    }
    entry.sending = true
    save()
    const ack = toAck(event.id, await handlers[event.kind]({ ...event, session }, { onTurn: onTurn(event.id) }))
    delete entry.sending
    if (waits(ack)) save()
    else unqueue(event.id)
    settled.set(event.id, ack)
    follow(event, ack)
    if (ack.status !== "delivered") await (await acknowledge(ack, send)).body?.cancel()
    note({ event: "acknowledged", id: event.id, kind: event.kind, status: ack.status })
  }

  // Sent once. An older Drop answers 400 to a status it doesn't know, and nothing waits on it.
  async function end(record, send) {
    const res = await send(ACK_PATH, ackRequest({ id: record.id, status: "ended" }))
    await res.body?.cancel()
    if (retryable(res.status)) throw new Error(`Drop acknowledgement failed (HTTP ${res.status}). Retrying.`)
    turns = turns.filter(item => item !== record)
    save()
    note({ event: "ended", id: record.id, http: res.status })
  }

  async function loop() {
    let last = 0
    while (!signal.aborted) {
      await pause(Math.max(0, last + gapMs - Date.now()), false, true)
      noticed = false
      last = Date.now()
      let next
      let failed = false
      try {
        next = await turn()
      } catch (error) {
        if (signal.aborted) break
        if (error === replaced) continue
        if (error.halt) {
          record({ error: error.message, stopped: true })
          note({ event: "stopped", reason: error.halt })
          continue
        }
        failed = true
        // With the socket open nothing else asks for this read again.
        dirty = true
        backoff = Math.min(backoff ? backoff * 2 : backoffMs, maxBackoffMs)
        const message = error instanceof TypeError ? `Could not reach Drop (${error.cause?.code ?? "network error"}). Retrying.` : error.message
        record({ error: message })
        note({ event: "poll_failed", reason: message })
        next = backoff
      }
      await pause(next, !failed)
    }
  }

  const running = loop()
  async function bye() {
    stopping.abort()
    await running
    closeRoom()
    // The saved sign-in holds a refreshed token, and is gone or different after a disconnect or a new sign-in.
    const saved = readTokens(where)
    if (!polledWith || !saved || connection(saved) !== connection(polledWith)) return
    try {
      const res = await fetch(new URL(`${FEED_PATH}/bye`, saved.origin), {
        method: "POST",
        headers: { authorization: `Bearer ${saved.accessToken}`, "content-type": "application/json" },
        body: JSON.stringify(self),
        signal: AbortSignal.timeout(byeMs),
      })
      await res.body?.cancel()
    } catch {}
  }

  return {
    stop: () => stopped ??= bye(),
  }
}

function dropOrigin(value) {
  const url = URL.parse(value)
  const local = url?.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)
  if (!url || (url.protocol !== "https:" && !local)) throw new Error(`Use --origin with an https:// address, not ${value}.`)
  return url.origin
}

export async function drop(argv, { where, log, input = process.stdin, output = process.stdout }) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "reuse-sessions": { type: "boolean" }, "no-reuse-sessions": { type: "boolean" },
      origin: { type: "string" }, resolver: { type: "string" }, "no-resolver": { type: "boolean" },
      "allow-start": { type: "boolean" }, "no-allow-start": { type: "boolean" }, "start-provider": { type: "string" }, "start-model": { type: "string" },
    },
  })
  const [command, extra] = positionals
  if (extra !== undefined || !["connect", "enable", "disable", "status"].includes(command))
    throw new Error("Use everyplace drop connect [--origin <url>], enable [--resolver <command>|--no-resolver] [--reuse-sessions|--no-reuse-sessions] [--allow-start|--no-allow-start] [--start-provider <name>] [--start-model <name>], disable or status.")
  const files = dropFiles(where)
  const config = readJson(files.config) ?? {}
  const tokens = readTokens(where)
  const origin = tokens?.origin ?? DEFAULT_ORIGIN
  const status = readJson(files.status) ?? {}

  if ((values["reuse-sessions"] || values["no-reuse-sessions"]) &&
    (command !== "enable" || (values["reuse-sessions"] && values["no-reuse-sessions"])))
    throw new Error("Use drop enable with either --reuse-sessions or --no-reuse-sessions.")
  if (values["reuse-sessions"] && !tokens?.clientId) throw new Error("Connect to Drop before enabling session reuse.")
  if (command === "connect") {
    const origin = dropOrigin(values.origin ?? DEFAULT_ORIGIN)
    await connect({ origin, where, input, output })
    log(`Connected to ${origin}.${config.enabled ? "" : " Run everyplace drop enable to start reading the feed."}`)
    return 0
  }
  if (command === "enable" || command === "disable") {
    const named = values.resolver && [values.resolver.includes("/") ? resolve(values.resolver) : values.resolver]
    const resolver = values["no-resolver"] ? undefined : named || config.resolver
    const startOrigin = values["no-allow-start"] ? undefined : values["allow-start"] ? origin : config.startOrigin
    // An empty --start-provider or --start-model clears it.
    const start = Object.fromEntries(Object.entries({
      provider: values["start-provider"] ?? config.start?.provider, model: values["start-model"] ?? config.start?.model,
    }).filter(([, value]) => value))
    const reuse = values["reuse-sessions"] ? { account: connection(tokens), grant: randomUUID() }
      : command === "disable" || values["no-reuse-sessions"] || named || values["no-resolver"] ? undefined : config.reuse
    writeJson(files.config, { enabled: command === "enable", reuse, ...(resolver && { resolver }), startOrigin, ...(Object.keys(start).length && { start }) })
    if (command === "disable") {
      log("The Drop feed reader is off.")
      return 0
    }
    if (status.stopped) writeJson(files.status, { ...status, stopped: false, error: null })
    log(`The Drop feed reader is on. It runs inside everyplace link serve.${startOrigin === origin ? " It starts a new session when Drop asks for one." : ""}${tokens ? "" : " Connect first with everyplace drop connect."}`)
    return 0
  }
  log(tokens ? `Connected to ${tokens.origin}.` : "Not connected. Run everyplace drop connect.")
  log(`Reuse comment sessions: ${config.reuse?.account === connection(tokens) ? "on" : "off"}`)
  log(`Reader: ${config.enabled ? "on" : "off"}`)
  if (config.resolver) log(`Resolver: ${config.resolver.join(" ")}`)
  log(`Start sessions: ${[config.startOrigin === origin ? "on" : "off", config.start?.provider, config.start?.model].filter(Boolean).join(", ")}`)
  log(`Last poll: ${status.lastPollAt ?? "never"}`)
  log(`Last error: ${status.error ?? "none"}`)
  log(`Last start error: ${status.startError ?? "none"}`)
  return 0
}
