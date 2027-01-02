// The store the app half keeps notices and listeners in, and `memoryStore()`, the reference implementation.
// Every method maps to one SQL statement: `insert` to INSERT … SELECT … WHERE NOT EXISTS, `update` to
// UPDATE … WHERE … RETURNING, so a take or a transition stays atomic on D1 too.
import type { EventKind, NoticeStatus } from "./protocol.ts"

/** What the app adds: ids only. Without `id`, `add` makes one. */
export interface NewNotice {
  id?: string
  owner: string
  kind: EventKind
  dropId: string
  version: number
  messageId?: string
  questionId?: string
  actionId?: string
  session: string | null
  project?: string
}

export interface Notice extends NewNotice {
  seq: number
  id: string
  status: NoticeStatus
  createdAt: number
  via?: string
  ackedAt?: number
  /** When a listener last took it. Null when nobody holds it. */
  takenAt?: number | null
  takenBy?: string | null
  /** One identifier per current claim, replaced on retry and cleared on release. */
  claimId?: string | null
  /** One outstanding predecessor per notice, replaced on retry or cleared on decline. */
  previousHolder?: string
  /** Listeners that answered `elsewhere`. */
  declined: string[]
}

/** A new row as `insert` receives it. The store assigns `seq` (ascending). */
export type NoticeRow = Omit<Notice, "seq">

/** Fields `update` may change. `undefined` leaves a field as it is, `null` clears it. */
export type NoticePatch = Partial<Pick<Notice, "status" | "via" | "session" | "ackedAt" | "takenAt" | "takenBy" | "claimId" | "declined">> & {
  /** On release, atomically cancel decisions with a newer answer for the same subject and session.
   * SQL stores should use CASE WHEN EXISTS in the release UPDATE, setting cancelled and ackedAt together. */
  cancelSupersededAt?: number
  /** Release and append a decline from the holder. For its immediate predecessor,
   * record the decline without releasing the current claim. Return only released notices. */
  declineBy?: string
  /** Restore the prior claim unless it declined. In that case release it as
   * untaken and check for superseding answers atomically at this time. */
  restoreAt?: number
  /** The restored claim’s immediate predecessor, if any. */
  restorePrevious?: string
}

/** A filter every field of which must hold. Absent fields don't filter. */
export interface Match {
  ids?: readonly string[]
  status?: readonly NoticeStatus[]
  kinds?: readonly EventKind[]
  dropId?: string
  version?: number
  messageId?: string
  questionId?: string
  actionId?: string
  via?: string
  /** `null` matches a notice without a session. */
  session?: string | null
  /** Nobody took it yet. */
  untaken?: boolean
  /** Nobody took it, or the last take was at or before this time. */
  takenBefore?: number
  takenBy?: string
  claimId?: string
  /** Match each selected notice to its claim at selection, including an absent claim. */
  expectedClaims?: ReadonlyMap<string, string | null>
  /** Exclude notices already returned by this listener. */
  notDeclinedBy?: string
  createdSince?: number
  createdBefore?: number
  ackedBefore?: number
}

export interface Listener {
  /** The opaque id the machine sends. */
  id: string
  /** Whether it may start sessions. */
  starts: boolean
  /** It counts as listening until this time. */
  until: number
  /** The projects it may start a session in, when it may start sessions. */
  projects?: string[]
}

export interface ConnectStore {
  /** Adds `row` unless one of the owner's notices matches any of `unless`. Returns the stored notice or null. */
  insert(row: NoticeRow, unless?: readonly Match[]): Promise<Notice | null>
  /** The notices matching `match`, of one owner or, with `null`, of all, by ascending `seq`. */
  find(owner: string | null, match: Match): Promise<Notice[]>
  /** Applies `patch` to every notice matching `match` at that moment, and returns the changed notices. */
  update(owner: string | null, match: Match, patch: NoticePatch): Promise<Notice[]>
  /** Records a feed read of `listener`, replacing its last one. */
  hear(owner: string, listener: Listener): Promise<void>
  /** The owner's listeners whose `until` is after `now`. */
  heard(owner: string, now: number): Promise<Listener[]>
  /** Forgets one listener of the owner, or with no id all of them. */
  forget(owner: string, id?: string): Promise<void>
}

const within = <T>(list: readonly T[] | undefined, value: T) => !list || list.includes(value)
const equal = <T>(expected: T | undefined, value: T | undefined) => expected === undefined || expected === value

export function matches(notice: Notice, match: Match): boolean {
  const taken = notice.takenAt ?? null
  return (
    within(match.ids, notice.id) &&
    within(match.status, notice.status) &&
    within(match.kinds, notice.kind) &&
    equal(match.dropId, notice.dropId) &&
    equal(match.version, notice.version) &&
    equal(match.messageId, notice.messageId) &&
    equal(match.questionId, notice.questionId) &&
    equal(match.actionId, notice.actionId) &&
    equal(match.via, notice.via) &&
    equal(match.session, notice.session) &&
    equal(match.takenBy, notice.takenBy ?? undefined) &&
    equal(match.claimId, notice.claimId ?? undefined) &&
    (!match.expectedClaims || match.expectedClaims.get(notice.id) === (notice.claimId ?? null)) &&
    (match.notDeclinedBy === undefined || !notice.declined.includes(match.notDeclinedBy)) &&
    (!match.untaken || taken === null) &&
    (match.takenBefore === undefined || taken === null || taken <= match.takenBefore) &&
    (match.createdSince === undefined || notice.createdAt >= match.createdSince) &&
    (match.createdBefore === undefined || notice.createdAt <= match.createdBefore) &&
    (match.ackedBefore === undefined || (notice.ackedAt !== undefined && notice.ackedAt <= match.ackedBefore))
  )
}

const EMPTY: readonly Notice[] = []
const cloneNotice = (notice: Notice): Notice => ({ ...notice, declined: notice.declined.slice() })
const cloneListener = (listener: Listener): Listener =>
  listener.projects === undefined ? { ...listener } : { ...listener, projects: listener.projects.slice() }

function indexNotice(map: Map<string, Notice[]>, key: string, notice: Notice): void {
  const bucket = map.get(key)
  if (bucket) bucket.push(notice)
  else map.set(key, [notice])
}

function addToSet<K>(map: Map<K, Set<Notice>>, key: K, notice: Notice): void {
  let set = map.get(key)
  if (!set) {
    set = new Set<Notice>()
    map.set(key, set)
  }
  set.add(notice)
}

function removeFromSet<K>(map: Map<K, Set<Notice>>, key: K, notice: Notice): void {
  const set = map.get(key)
  if (!set) return
  set.delete(notice)
  if (set.size === 0) map.delete(key)
}

function applyPatch(notice: Notice, patch: NoticePatch): void {
  if (patch.status !== undefined) notice.status = patch.status
  if (patch.via !== undefined) notice.via = patch.via
  if (patch.session !== undefined) notice.session = patch.session
  if (patch.ackedAt !== undefined) notice.ackedAt = patch.ackedAt
  if (patch.takenAt !== undefined) notice.takenAt = patch.takenAt
  if (patch.takenBy !== undefined) notice.takenBy = patch.takenBy
  if (patch.claimId !== undefined) notice.claimId = patch.claimId
  if (patch.declined !== undefined) notice.declined = patch.declined.slice()
}

/** Keeps everything in this process. For tests and as the reference for a database-backed store. */
export function memoryStore(): ConnectStore {
  // One displaced predecessor per notice until the claim changes or is released.
  const displaced = new WeakMap<Notice, { holder: string, declined: boolean }>()
  const notices: Notice[] = []
  const byId = new Map<string, Notice[]>()
  const byOwner = new Map<string, Notice[]>()
  const byMessageId = new Map<string, Notice[]>()
  const byDrop = new Map<string, Notice[]>()
  const byStatus = new Map<NoticeStatus, Set<Notice>>()
  const byOwnerStatus = new Map<string, Set<Notice>>()
  const listeners = new Map<string, Map<string, Listener>>()
  let seq = 0

  function candidates(owner: string | null, match: Match, sorted: boolean): Iterable<Notice> {
    if (match.ids !== undefined) {
      if (match.ids.length === 0) return EMPTY
      if (match.ids.length === 1) {
        const only = match.ids[0]
        return only === undefined ? EMPTY : (byId.get(only) ?? EMPTY)
      }
      const seen = new Set<string>()
      const bucket: Notice[] = []
      for (const id of match.ids) {
        if (seen.has(id)) continue
        seen.add(id)
        const list = byId.get(id)
        if (list) for (const notice of list) bucket.push(notice)
      }
      if (sorted && bucket.length > 1) bucket.sort((a, b) => a.seq - b.seq)
      return bucket
    }
    if (match.messageId !== undefined) return byMessageId.get(match.messageId) ?? EMPTY
    if (owner !== null && match.dropId !== undefined) return byDrop.get(`${owner}\0${match.dropId}`) ?? EMPTY
    if (match.status !== undefined) {
      if (match.status.length === 0) return EMPTY
      if (match.status.length === 1) {
        const only = match.status[0]
        if (only === undefined) return EMPTY
        const set = owner !== null ? byOwnerStatus.get(`${owner}\0${only}`) : byStatus.get(only)
        if (!set || set.size === 0) return EMPTY
        if (!sorted || set.size === 1) return set
        const bucket = Array.from(set)
        bucket.sort((a, b) => a.seq - b.seq)
        return bucket
      }
      const seen = new Set<NoticeStatus>()
      const bucket: Notice[] = []
      for (const status of match.status) {
        if (seen.has(status)) continue
        seen.add(status)
        const set = owner !== null ? byOwnerStatus.get(`${owner}\0${status}`) : byStatus.get(status)
        if (set) for (const notice of set) bucket.push(notice)
      }
      if (sorted && bucket.length > 1) bucket.sort((a, b) => a.seq - b.seq)
      return bucket
    }
    if (owner !== null) return byOwner.get(owner) ?? EMPTY
    return notices
  }

  const of = (owner: string | null, match: Match): Notice[] => {
    const out: Notice[] = []
    for (const notice of candidates(owner, match, true)) {
      if ((owner === null || notice.owner === owner) && matches(notice, match)) out.push(notice)
    }
    return out
  }

  const anyMatch = (owner: string | null, match: Match): boolean => {
    for (const notice of candidates(owner, match, false)) {
      if ((owner === null || notice.owner === owner) && matches(notice, match)) return true
    }
    return false
  }

  return {
    async insert(row, unless = []) {
      if (unless.some((match) => anyMatch(row.owner, match))) return null
      const notice: Notice = { ...row, declined: row.declined.slice(), seq: ++seq }
      notices.push(notice)
      indexNotice(byId, notice.id, notice)
      indexNotice(byOwner, notice.owner, notice)
      if (notice.messageId !== undefined) indexNotice(byMessageId, notice.messageId, notice)
      indexNotice(byDrop, `${notice.owner}\0${notice.dropId}`, notice)
      addToSet(byStatus, notice.status, notice)
      addToSet(byOwnerStatus, `${notice.owner}\0${notice.status}`, notice)
      return cloneNotice(notice)
    },
    async find(owner, match) {
      return of(owner, match).map(cloneNotice)
    },
    async update(owner, match, patch) {
      const changed: Notice[] = []
      for (const notice of of(owner, match)) {
        const prevStatus = notice.status
        const prior = notice.previousHolder
        let change = patch
        if (patch.declineBy !== undefined) {
          if (notice.takenBy !== patch.declineBy) {
            if (prior !== patch.declineBy) {
              const pending = displaced.get(notice)
              if (pending?.holder === patch.declineBy) pending.declined = true
              continue
            }
            if (notice.declined.includes(prior)) continue
            if (notice.takenBy != null) {
              notice.declined.push(prior)
              delete notice.previousHolder
              continue
            }
          }
          change = {
            takenAt: null, takenBy: null, claimId: null,
            declined: [...notice.declined, patch.declineBy], cancelSupersededAt: patch.cancelSupersededAt,
          }
        } else if (patch.restoreAt !== undefined && patch.takenBy != null && notice.declined.includes(patch.takenBy)) {
          change = {
            takenAt: null, takenBy: null, claimId: null,
            cancelSupersededAt: patch.restoreAt,
          }
        }
        if (change.takenBy !== undefined) {
          let predecessor = prior
          const pending = displaced.get(notice)
          displaced.delete(notice)
          if (patch.restoreAt !== undefined) {
            predecessor = patch.restorePrevious
            if (pending?.declined && pending.holder === predecessor && !notice.declined.includes(predecessor)) {
              notice.declined.push(predecessor)
            }
          } else if (change.takenBy && notice.takenBy && change.takenBy !== notice.takenBy) {
            if (prior) displaced.set(notice, { holder: prior, declined: false })
            predecessor = notice.takenBy
          }
          if (predecessor && !(change.declined ?? notice.declined).includes(predecessor)) notice.previousHolder = predecessor
          else delete notice.previousHolder
        }
        changed.push(notice)
        applyPatch(notice, change)
        if (change.cancelSupersededAt !== undefined && notice.kind === "decision") {
          const { dropId, version, questionId, actionId, session } = notice
          const answers = of(notice.owner, { kinds: ["decision"], dropId, version, questionId, actionId, session })
          if (answers.some((answer) => answer.seq > notice.seq)) {
            notice.status = "cancelled"
            notice.ackedAt = change.cancelSupersededAt
          }
        }
        if (notice.status !== prevStatus) {
          removeFromSet(byStatus, prevStatus, notice)
          removeFromSet(byOwnerStatus, `${notice.owner}\0${prevStatus}`, notice)
          addToSet(byStatus, notice.status, notice)
          addToSet(byOwnerStatus, `${notice.owner}\0${notice.status}`, notice)
        }
      }
      return changed.map(cloneNotice)
    },
    async hear(owner, listener) {
      const mine = listeners.get(owner) ?? new Map<string, Listener>()
      listeners.set(owner, mine.set(listener.id, cloneListener(listener)))
    },
    async heard(owner, now) {
      const result: Listener[] = []
      const mine = listeners.get(owner)
      if (mine) {
        for (const listener of mine.values()) {
          if (listener.until > now) result.push(cloneListener(listener))
        }
      }
      return result
    },
    async forget(owner, id) {
      if (id === undefined) listeners.delete(owner)
      else listeners.get(owner)?.delete(id)
    },
  }
}
