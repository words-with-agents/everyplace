// The app half: the feed a machine reads, its acks and goodbyes, and the deadlines that end every notice.
// Web-standard Request and Response only, so it runs on Cloudflare Workers and on Node.
import * as v from "valibot"
import {
  AckBodySchema,
  ByeBodySchema,
  CLOSED_STATUSES,
  EVENT_KINDS,
  FEED_PAGE,
  FeedQuerySchema,
  LISTEN_MS,
  LISTENER_HEADER,
  ListenerSchema,
  NOTICE_STATUSES,
  PENDING_START_STATUSES,
  ProjectsSchema,
  RECHECK_MS,
  ROOM_HEADER,
  RESEND_MS,
  SENT_MS,
  TURN_MS,
  TURN_STATUSES,
  type FeedEvent,
  type NoticeStatus,
  type RoomNotice,
} from "./protocol.ts"
import type { ConnectStore, Match, NewNotice, Notice, NoticePatch } from "./store.ts"

export { matches, memoryStore } from "./store.ts"
export type { ConnectStore, Listener, Match, NewNotice, Notice, NoticePatch, NoticeRow } from "./store.ts"

type Maybe<T> = T | Promise<T>

/** A pushed connection per owner, such as a ViteHub Realtime room. */
export interface Channel {
  /** Tells the owner's open connections that the feed has something. */
  notify(owner: string, notice: RoomNotice): Maybe<void>
  /** How many connections the owner has open. */
  connections(owner: string): Maybe<number>
  /** The room a machine joins for the owner's notices, sent in the feed answer's room header. Null names none. */
  room(owner: string): Maybe<string | null>
  close(owner: string): Maybe<void>
}

/** `Context` is whatever the app's handler passes along with the request, such as its framework event. */
export interface ConnectAppOptions<Context = void> {
  store: ConnectStore
  /** The owner the request is signed in as, or the Response to answer with. */
  authenticate(request: Request, context: Context): Maybe<string | Response>
  channel?: Channel
  /** Whether the session a start woke replied before it ended. Such a start ends `replied`, not `ended`. */
  answered?(notice: Notice): Maybe<boolean>
}

/** The listener id of a reader that sends none. */
// A released first claim must pass the cursor while still counting as undelivered for decision deduplication.
const RELEASED_FIRST = 0
const NAMELESS = "-"
const CLOSED_SET = new Set<NoticeStatus>(CLOSED_STATUSES)
const TURN_SET = new Set<NoticeStatus>(TURN_STATUSES)
const PENDING_START_SET = new Set<NoticeStatus>(PENDING_START_STATUSES)
const OPEN_STATUSES: readonly NoticeStatus[] = NOTICE_STATUSES.filter((status) => !CLOSED_SET.has(status))
const OPEN_SET = new Set<NoticeStatus>(OPEN_STATUSES)
const KINDS_BUT_START = EVENT_KINDS.filter((kind) => kind !== "start")
const MAX_RECHECK_MS = 5000
const SWEEP_CONCURRENCY = 6
const NO_STORE = { "cache-control": "no-store" }

async function runConcurrent<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
) {
  if (!items.length) return
  let next = 0
  let failed = false
  const run = async () => {
    while (!failed && next < items.length) {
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
  const rejection = outcomes.find((outcome) => outcome.status === "rejected")
  if (rejection) throw rejection.reason
}

const problem = (status: number, message: string) => Response.json({ message }, { status, headers: NO_STORE })
const empty = (status: number) => new Response(null, { status, headers: NO_STORE })
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("")

const toEvent = (notice: Notice): FeedEvent => ({
  seq: notice.seq,
  id: notice.id,
  kind: notice.kind,
  dropId: notice.dropId,
  version: notice.version,
  ...(notice.messageId ? { messageId: notice.messageId } : {}),
  ...(notice.questionId ? { questionId: notice.questionId } : {}),
  ...(notice.actionId ? { actionId: notice.actionId } : {}),
  session: notice.session,
  ...(notice.project ? { project: notice.project } : {}),
  createdAt: new Date(notice.createdAt).toISOString(),
})

/** The listener a request names, `NAMELESS` when it names none, or null when the header isn't a valid id. */
function listenerOf(request: Request, given: string | undefined) {
  if (given) return given
  const header = request.headers.get(LISTENER_HEADER)
  if (header === null) return NAMELESS
  const parsed = v.safeParse(ListenerSchema, header)
  return parsed.success ? parsed.output : null
}
const badListener = () => problem(400, `The ${LISTENER_HEADER} header isn't a valid listener id.`)

async function body<T extends v.GenericSchema>(request: Request, schema: T) {
  const text = await request.text()
  try {
    return v.safeParse(schema, text ? JSON.parse(text) : {})
  } catch {
    return null
  }
}

export function createConnectApp<Context = void>({ store, authenticate, channel, answered }: ConnectAppOptions<Context>) {
  // Reads waiting in this process, woken at once when this process adds or returns an event.
  const waiters = new Map<string, Set<() => void>>()
  const wake = (owner: string) => waiters.get(owner)?.forEach((done) => done())

  /** Calls `woke` on each wake of the owner, until the returned function is called. */
  function onWake(owner: string, woke: () => void) {
    const mine = waiters.get(owner) ?? new Set()
    waiters.set(owner, mine)
    mine.add(woke)
    return () => {
      mine.delete(woke)
      if (!mine.size) waiters.delete(owner)
    }
  }

  function nap(owner: string, ms: number, signal: AbortSignal) {
    if (signal.aborted) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const finish = (woken: boolean) => {
        clearTimeout(timer)
        off()
        signal.removeEventListener("abort", slept)
        resolve(woken)
      }
      const off = onWake(owner, () => finish(true))
      const slept = () => finish(false)
      const timer = setTimeout(slept, ms)
      signal.addEventListener("abort", slept)
    })
  }

  const connections = async (owner: string) => (channel ? await channel.connections(owner) : 0)

  /** First reader wins: the claim only holds a notice that is still due. */
  async function take(owner: string, listener: string, after: number, starts: boolean, signal: AbortSignal, retry = true): Promise<Notice[]> {
    const now = Date.now()
    const due = { status: ["sent"], takenBefore: now - RESEND_MS } satisfies Match
    const candidates = await store.find(owner, { ...due, kinds: starts ? EVENT_KINDS : KINDS_BUT_START })
    const page = candidates
      .filter((notice) => !notice.declined.includes(listener))
      .filter((notice) => notice.takenAt != null || notice.seq > after || notice.kind === "start" || notice.declined.length)
      .slice(0, FEED_PAGE)
    if (!page.length) return []
    if (signal.aborted) {
      // The departing listener may have been the last one willing to take a released notice.
      let count: Promise<number> | undefined
      const socketCount = () => count ??= rollbackConnections(owner)
      for (const notice of page) {
        if (notice.takenBy == null && notice.declined.length) await finishDecline(notice, socketCount)
      }
      return []
    }
    const ids = page.map((notice) => notice.id)
    const claimId = randomId()
    // Only restore snapshots that still matched when this claim replaced them.
    const expectedClaims = new Map(page.map((notice) => [notice.id, notice.claimId ?? null]))
    const taken = await store.update(owner, { ...due, ids, expectedClaims, notDeclinedBy: listener }, { takenAt: now, takenBy: listener, claimId })
    if (!taken.length && retry && !signal.aborted && page.some((notice) => notice.claimId)) {
      const retried = await take(owner, listener, after, starts, signal, false)
      // An aborted retry lookup leaves the original missed claims to reconcile below.
      if (retried.length || !signal.aborted) return retried
    }
    if (signal.aborted) {
      // The store checks for intervening declines atomically when restoring a claim.
      const previous = new Map(page.map((notice) => [notice.id, notice]))
      // Notices claimed together can restore the same holder and timestamp in one write.
      const batches = new Map<string, { ids: string[], patch: NoticePatch }>()
      // Release first claims first so the room notification names a new event when possible.
      const first = { takenAt: RELEASED_FIRST, takenBy: null, claimId: null, cancelSupersededAt: now }
      batches.set(JSON.stringify(first), { ids: [], patch: first })
      for (const notice of taken) {
        const prior = previous.get(notice.id)
        let patch: NoticePatch = first
        if (prior && prior.takenAt != null && prior.takenAt > RELEASED_FIRST) {
          patch = { takenAt: prior.takenAt, takenBy: prior.takenBy ?? null, claimId: prior.claimId ?? null, restoreAt: now, restorePrevious: prior.previousHolder }
        } else if (prior && notice.declined.length) {
          // A decline between selection and claim can leave the claim ID null again.
          patch = { ...first, takenAt: null, restoreAt: now, restorePrevious: prior.previousHolder }
        }
        const key = JSON.stringify(patch)
        const batch = batches.get(key)
        if (batch) batch.ids.push(notice.id)
        else batches.set(key, { ids: [notice.id], patch })
      }
      let releasedId: string | undefined
      // A holder may have declined before the conditional claim, then the
      // replacement disconnected. Recheck whether that decline was the last.
      const claimed = new Set(taken.map((notice) => notice.id))
      const missed = page.filter((notice) => notice.takenBy && !claimed.has(notice.id))
      const deferred: Notice[] = []
      if (missed.length) {
        const released = await store.find(owner, { ids: missed.map((notice) => notice.id), status: ["sent"], untaken: true })
        for (const notice of released) {
          const holder = previous.get(notice.id)?.takenBy
          if (holder && notice.declined.includes(holder)) deferred.push(notice)
        }
      }
      for (const batch of batches.values()) {
        if (!batch.ids.length) continue
        // Guard against a newer claim by the same listener.
        const released = await store.update(owner, {
          ids: batch.ids, status: ["sent"], takenBy: listener, claimId,
        }, batch.patch)
        for (const notice of released) {
          if (notice.status !== "sent") continue
          if (batch.patch.restoreAt !== undefined && notice.takenBy == null) deferred.push(notice)
          else releasedId ??= notice.id
        }
      }
      // Release every batch first. Share one bounded socket lookup across deferred declines.
      let count: Promise<number> | undefined
      const socketCount = () => count ??= rollbackConnections(owner)
      for (const notice of deferred) {
        if (!(await finishDecline(notice, socketCount)) && claimed.has(notice.id)) releasedId ??= notice.id
      }
      if (releasedId !== undefined) {
        wake(owner)
        await channel?.notify(owner, { type: "feed", id: releasedId })
      }
      return []
    }
    return taken.sort((a, b) => a.seq - b.seq)
  }

  async function statusOf(owner: string, id: string) {
    const [notice] = await store.find(owner, { ids: [id] })
    return notice?.status
  }

  /** The listener gave the notice back. Once everyone listening has, nobody has its session. */
  async function elsewhere(notice: Notice, listener: string): Promise<NoticeStatus> {
    const { owner, id } = notice
    const [back] = await store.update(owner, { ids: [id], status: ["sent"] }, { declineBy: listener, cancelSupersededAt: Date.now() })
    if (!back || back.takenBy != null || !back.declined.includes(listener)) return notice.status
    if (back.status === "cancelled") return back.status
    const finished = await finishDecline(back)
    if (finished) return finished
    wake(owner)
    await channel?.notify(owner, { type: "feed", id })
    return "sent"
  }

  async function rollbackConnections(owner: string) {
    // An unknown count cannot prove that everyone declined. Leave the event available.
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<number>((resolve) => {
      timer = setTimeout(() => resolve(Infinity), 250)
    })
    try {
      return await Promise.race([connections(owner), timeout])
    } catch {
      return Infinity
    } finally {
      clearTimeout(timer)
    }
  }

  /** A deferred decline applied on rollback can also be the last one. */
  async function finishDecline(notice: Notice, socketCount = () => connections(notice.owner)): Promise<NoticeStatus | undefined> {
    const { owner, id, declined } = notice
    const now = Date.now()
    const heard = await store.heard(owner, now)
    const able = heard.filter((one) => notice.kind !== "start" || one.starts).map((one) => one.id)
    const cannotStart = notice.kind === "start" ? heard.filter((one) => !one.starts).map((one) => one.id) : []
    // A channel counts sockets without naming them: each may belong to a listener that hasn't read lately.
    const unwilling = new Set([...declined, ...cannotStart]).size
    if (able.every((one) => declined.includes(one)) && (await socketCount()) <= unwilling) {
      const [gone] = await store.update(owner, { ids: [id], status: ["sent"], untaken: true }, { status: "gone", ackedAt: now })
      if (gone) return "gone"
      return (await statusOf(owner, id)) ?? "sent"
    }
  }

  return {
    /** GET: the owner's due events, waiting up to `wait` seconds for one. 204 when there is none. */
    async feed(request: Request, context: Context): Promise<Response> {
      const owner = await authenticate(request, context)
      if (owner instanceof Response) return owner
      const { searchParams } = new URL(request.url)
      const query = v.safeParse(FeedQuerySchema, Object.fromEntries(searchParams))
      if (!query.success) return problem(400, v.summarize(query.issues))
      const names = []
      for (const [key, name] of searchParams) {
        if (key === "project" || key === "repo") names.push(name)
      }
      const projects = v.safeParse(ProjectsSchema, names)
      if (!projects.success) return problem(400, v.summarize(projects.issues))
      const { after, wait, id, starts } = query.output
      const listener = listenerOf(request, id)
      if (listener === null) return badListener()
      const mayStart = starts !== "0"
      const named = mayStart && projects.output.length ? { projects: projects.output } : {}
      await store.hear(owner, { id: listener, starts: mayStart, until: Date.now() + LISTEN_MS, ...named })
      const room = await channel?.room(owner)
      const headers = room ? { ...NO_STORE, [ROOM_HEADER]: room } : NO_STORE
      const until = Date.now() + wait * 1000
      let recheckMs = RECHECK_MS
      for (;;) {
        let left: number
        let pushed: boolean
        // An event can arrive after `take` looked and before the nap starts, so wakes count from here.
        let changed = false
        let interrupt: (() => void) | undefined
        const off = onWake(owner, () => {
          changed = true
          interrupt?.()
        })
        try {
          const events = await take(owner, listener, after, mayStart, request.signal)
          if (events.length) return Response.json({ events: events.map(toEvent), cursor: Math.max(after, events.at(-1)!.seq) }, { headers })
          left = until - Date.now()
          if (left <= 0 || request.signal.aborted) return new Response(null, { status: 204, headers })
          // With a socket open, the room tells the machine about events other workers add, so only this process's wake counts.
          pushed = false
          if (!changed && channel) {
            const stopped = new Promise<void>((resolve) => { interrupt = resolve })
            const stop = () => interrupt?.()
            const timer = setTimeout(stop, left)
            request.signal.addEventListener("abort", stop)
            try {
              const count = await Promise.race([connections(owner), stopped])
              left = until - Date.now()
              if (request.signal.aborted || left <= 0) return new Response(null, { status: 204, headers })
              pushed = count !== undefined && count > 0
            } finally {
              clearTimeout(timer)
              request.signal.removeEventListener("abort", stop)
            }
          }
        } finally {
          off()
        }
        // An aborted read must not take the event: nobody would get it until it is resent.
        if (changed && !request.signal.aborted) {
          recheckMs = RECHECK_MS
          continue
        }
        const woken = await nap(owner, pushed ? left : Math.min(left, recheckMs), request.signal)
        if (request.signal.aborted || (pushed && !woken)) return new Response(null, { status: 204, headers })
        recheckMs = woken ? RECHECK_MS : Math.min(recheckMs * 2, MAX_RECHECK_MS)
      }
    },

    /** POST: what a machine did with a notice. Answers the status the app keeps. */
    async ack(request: Request, context: Context): Promise<Response> {
      const owner = await authenticate(request, context)
      if (owner instanceof Response) return owner
      const parsed = await body(request, AckBodySchema)
      if (!parsed?.success) return problem(400, parsed ? v.summarize(parsed.issues) : "The body isn't JSON.")
      const { id, status, via, session } = parsed.output
      const answer = (kept: NoticeStatus | undefined) => Response.json({ recorded: true, status: kept }, { headers: NO_STORE })
      const ids = [id]
      if (status === "elsewhere") {
        const [notice] = await store.find(owner, { ids })
        if (!notice) return problem(404, "No event like that.")
        const listener = listenerOf(request, parsed.output.listener)
        return listener === null ? badListener() : answer(await elsewhere(notice, listener))
      }
      const now = Date.now()
      if (status === "ended") {
        const match: Match = answered ? { ids, kinds: KINDS_BUT_START, status: TURN_STATUSES } : { ids, status: TURN_STATUSES }
        const [ended] = await store.update(owner, match, { status: "ended", ackedAt: now })
        if (ended) return answer(ended.status)
        const [notice] = await store.find(owner, { ids })
        if (!notice) return problem(404, "No event like that.")
        if (answered && notice.kind === "start" && TURN_SET.has(notice.status)) {
          const ending = (await answered(notice)) ? "replied" : "ended"
          const [finished] = await store.update(owner, { ids, status: TURN_STATUSES }, { status: ending, ackedAt: now })
          return answer(finished?.status ?? (await statusOf(owner, id)))
        }
        return answer(notice.status)
      }
      const patch = { status, via, session, ackedAt: now, takenBy: null, claimId: null }
      if (status === "delivered" && !session) {
        const [recorded] = await store.update(owner, { ids, kinds: KINDS_BUT_START, status: OPEN_STATUSES }, patch)
        if (recorded) return answer(recorded.status)
        const [notice] = await store.find(owner, { ids })
        if (!notice) return problem(404, "No event like that.")
        if (notice.kind === "start" && PENDING_START_SET.has(notice.status))
          return problem(400, "A delivered start needs a session.")
        return answer(notice.status)
      }
      const [recorded] = await store.update(owner, { ids, status: PENDING_START_STATUSES }, patch)
      if (recorded) return answer(recorded.status)
      const [notice] = await store.find(owner, { ids })
      if (!notice) return problem(404, "No event like that.")
      if (notice.kind !== "start" && OPEN_SET.has(notice.status)) {
        const [updated] = await store.update(owner, { ids, status: OPEN_STATUSES }, patch)
        return answer(updated?.status ?? (await statusOf(owner, id)))
      }
      return answer(notice.status)
    },

    /** POST: the machine stops listening. */
    async bye(request: Request, context: Context): Promise<Response> {
      const owner = await authenticate(request, context)
      if (owner instanceof Response) return owner
      const parsed = await body(request, ByeBodySchema)
      if (!parsed?.success) return problem(400, parsed ? v.summarize(parsed.issues) : "The body isn't JSON.")
      const listener = listenerOf(request, parsed.output.id)
      if (listener === null) return badListener()
      await store.forget(owner, listener)
      return empty(204)
    },

    /**
     * Adds an event for the owner's machines and tells the owner's room. Returns null when nothing was added:
     * the id is taken, the message already has an event, a start for the drop is pending, an untaken event for
     * the same answer and session already waits, or with `unchangedSince` (an answer saved again unchanged) one
     * was made since.
     */
    async add({ id = randomId(), ...event }: NewNotice, { unchangedSince }: { unchangedSince?: number } = {}) {
      const { kind, dropId, version, questionId, actionId, messageId } = event
      const subject: Match = { kinds: [kind], dropId, version, questionId, actionId }
      const unless: Match[] = [{ ids: [id] }]
      if (messageId) unless.push({ messageId })
      if (kind === "start") unless.push({ kinds: ["start"], dropId, status: PENDING_START_STATUSES })
      if (kind === "decision") unless.push({ ...subject, status: ["sent"], takenBefore: RELEASED_FIRST, session: event.session })
      if (unchangedSince !== undefined) unless.push({ ...subject, createdSince: unchangedSince })
      const notice = await store.insert({ ...event, id, status: "sent", createdAt: Date.now(), declined: [] }, unless)
      if (!notice) return null
      wake(event.owner)
      await channel?.notify(event.owner, { type: "feed", id: notice.id })
      return notice
    },

    /** A machine has a socket open for the owner, or read the feed in the last 90 s. */
    async listening(owner: string) {
      if (await connections(owner)) return true
      return (await store.heard(owner, Date.now())).length > 0
    },

    /** The projects the owner's listening machines that may start sessions named in their last read, without duplicates. */
    async projects(owner: string) {
      const heard = await store.heard(owner, Date.now())
      return [...new Set(heard.flatMap((listener) => (listener.starts ? (listener.projects ?? []) : [])))]
    },

    /**
     * Disconnect: forgets the owner's listeners, then closes its sockets. In that order, a machine that reads again
     * while its socket closes keeps the listener that read records.
     */
    async close(owner: string) {
      await store.forget(owner)
      await channel?.close(owner)
    },

    /**
     * The owner cancelled a message no session has taken yet: one still `sent`, or `queued` on a machine that
     * still holds it. A message queued `via` T3 is T3's to deliver, so it can't be cancelled.
     */
    async cancel(messageId: string) {
      const now = Date.now()
      const sent = await store.update(null, { messageId, status: ["sent"] }, { status: "cancelled", ackedAt: now })
      let cancelled = sent.length
      for (const { id, via } of await store.find(null, { messageId, status: ["queued"] }))
        if (via && via !== "t3")
          cancelled += (await store.update(null, { ids: [id], status: ["queued"], via }, { status: "cancelled", ackedAt: now })).length
      return cancelled > 0
    },

    /** A session replied to the message. */
    async replied(messageId: string) {
      const replied = await store.update(null, { messageId, status: OPEN_STATUSES }, { status: "replied", ackedAt: Date.now() })
      return replied.length > 0
    },

    /** Ends what nobody will end: an event still sent past its deadline fails, a turn that never ended ends. */
    async sweep(now: number) {
      // A start can't reach `replied` through `replied(messageId)`, so ask whether its session answered first.
      const stale = { status: TURN_STATUSES, ackedBefore: now - TURN_MS } satisfies Match
      if (answered) {
        const starts = await store.find(null, { ...stale, kinds: ["start"] })
        await runConcurrent(starts, SWEEP_CONCURRENCY, async (notice) => {
          if (await answered(notice)) await store.update(notice.owner, { ...stale, ids: [notice.id] }, { status: "replied", ackedAt: now })
        })
      }
      const failed = await store.update(null, { status: ["sent"], createdBefore: now - SENT_MS }, { status: "failed", ackedAt: now })
      const ended = await store.update(null, stale, { status: "ended", ackedAt: now })
      return { failed: failed.length, ended: ended.length }
    },
  }
}

export type ConnectApp = ReturnType<typeof createConnectApp>
