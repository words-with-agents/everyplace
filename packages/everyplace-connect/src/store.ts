// The store the app half keeps notices and listeners in, and `memoryStore()`, the reference implementation.
// Every method maps to one SQL statement: `insert` to INSERT … SELECT … WHERE NOT EXISTS, `update` to
// UPDATE … WHERE … RETURNING, so a take or a transition stays atomic on D1 too.
import type { EventKind, NoticeStatus } from "./protocol.ts"

/** What the app adds: ids only. */
export interface NewNotice {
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
  /** Listeners that answered `elsewhere`. */
  declined: string[]
}

/** A new row as `insert` receives it. The store assigns `seq` (ascending) and `id` (opaque). */
export type NoticeRow = Omit<Notice, "seq" | "id">

/** Fields `update` may change. `undefined` leaves a field as it is, `null` clears it. */
export type NoticePatch = Partial<Pick<Notice, "status" | "via" | "session" | "ackedAt" | "takenAt" | "takenBy" | "declined">>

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
    (!match.untaken || taken === null) &&
    (match.takenBefore === undefined || taken === null || taken <= match.takenBefore) &&
    (match.createdSince === undefined || notice.createdAt >= match.createdSince) &&
    (match.createdBefore === undefined || notice.createdAt <= match.createdBefore) &&
    (match.ackedBefore === undefined || (notice.ackedAt !== undefined && notice.ackedAt <= match.ackedBefore))
  )
}

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("")

/** Keeps everything in this process. For tests and as the reference for a database-backed store. */
export function memoryStore(): ConnectStore {
  const notices: Notice[] = []
  const listeners = new Map<string, Map<string, Listener>>()
  let seq = 0
  const of = (owner: string | null, match: Match) =>
    notices.filter((notice) => (owner === null || notice.owner === owner) && matches(notice, match))
  return {
    async insert(row, unless = []) {
      if (unless.some((match) => of(row.owner, match).length)) return null
      const notice = { ...structuredClone(row), seq: ++seq, id: randomId() }
      notices.push(notice)
      return structuredClone(notice)
    },
    async find(owner, match) {
      return structuredClone(of(owner, match))
    },
    async update(owner, match, patch) {
      const changed = of(owner, match)
      const set = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))
      for (const notice of changed) Object.assign(notice, structuredClone(set))
      return structuredClone(changed)
    },
    async hear(owner, listener) {
      const mine = listeners.get(owner) ?? new Map()
      listeners.set(owner, mine.set(listener.id, { ...listener }))
    },
    async heard(owner, now) {
      return [...(listeners.get(owner)?.values() ?? [])].filter((listener) => listener.until > now).map((listener) => ({ ...listener }))
    },
    async forget(owner, id) {
      if (id === undefined) listeners.delete(owner)
      else listeners.get(owner)?.delete(id)
    },
  }
}
