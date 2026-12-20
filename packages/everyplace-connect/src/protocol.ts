// What an app and a machine say to each other. Events and notices carry ids only, never what someone wrote.
import * as v from "valibot"

export const FEED_PATH = "/api/agent/feed"

export const EVENT_KINDS = ["comment", "private-message", "decision", "action", "start"] as const
export type EventKind = (typeof EVENT_KINDS)[number]

/** What a machine reports about a notice it took. `elsewhere`: this machine doesn't have that session. */
export const ACK_STATUSES = ["delivered", "queued", "working", "failed", "gone", "ended", "elsewhere"] as const
export type AckStatus = (typeof ACK_STATUSES)[number]

/** Where a notice stands. `replied` and `cancelled` are set by the app, the rest by the machine or by `sweep`. */
export const NOTICE_STATUSES = [
  "sent",
  "delivered",
  "queued",
  "working",
  "replied",
  "failed",
  "gone",
  "ended",
  "cancelled",
] as const
export type NoticeStatus = (typeof NOTICE_STATUSES)[number]

/** A woken turn may still answer, so an `ended` ack applies only to these. */
export const TURN_STATUSES = ["delivered", "queued", "working"] as const satisfies NoticeStatus[]
/** No ack changes these. */
export const CLOSED_STATUSES = ["replied", "cancelled"] as const satisfies NoticeStatus[]
/** A start in one of these blocks another start for the same drop. */
export const PENDING_START_STATUSES = ["sent", "queued", "working"] as const satisfies NoticeStatus[]

/** The header a machine sends on the room socket and on its requests, holding its opaque listener id. */
export const LISTENER_HEADER = "everyplace-listener"
/** The header a feed answer may carry, naming the owner's room a machine can join for pushed notices. */
export const ROOM_HEADER = "agent-feed-room"

/** The longest a feed read waits, in seconds. */
export const MAX_WAIT_SECONDS = 50
/** At most this many events come in one feed answer. A full page means more may wait. */
export const FEED_PAGE = 20
/** How often a waiting read checks the store when no pushed channel is open for the owner. */
export const RECHECK_MS = 2000
/** A taken notice nobody acknowledged comes back to the next read after this long. */
export const RESEND_MS = 60_000
/** A machine counts as listening this long after its last feed read. */
export const LISTEN_MS = 90_000
/** A notice still `sent` this long after it was made fails: nobody took it, or nobody acknowledged it. */
export const SENT_MS = 10 * 60_000
/** A woken turn that hasn't reported `ended` this long after its last ack counts as ended. */
export const TURN_MS = 2 * 60 * 60_000

const whole = (max: number) => v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(0), v.maxValue(max))
const word = (max: number) => v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max))
/** A listener id, in the query, a body or the listener header. */
export const ListenerSchema = word(80)

/** The most project names one feed read may carry. */
export const MAX_PROJECTS = 30
const PROJECT_PART = /^[^/\\~:\p{Cc}]+$/u
/**
 * A project name a machine can start a session in: one name, or `owner/repo`. Never a path: no leading or doubled
 * slash, no `.` or `..` part, no backslash, `~`, `:` or control character.
 */
export const ProjectSchema = v.pipe(
  word(100),
  v.check((name) => {
    const parts = name.split("/")
    return parts.length <= 2 && parts.every((part) => PROJECT_PART.test(part) && !["", ".", ".."].includes(part.trim()))
  }, "A project is a name or owner/repo, not a path."),
)
// Older machines could advertise names like site:dev. Count them against the limit but omit them from discovery.
const LegacyProjectSchema = v.pipe(word(100), v.regex(/^[^/\\\p{Cc}]+$/u))
export const ProjectsSchema = v.pipe(
  v.array(v.union([ProjectSchema, LegacyProjectSchema])),
  v.maxLength(MAX_PROJECTS),
  v.transform((names) => names.filter((name) => v.is(ProjectSchema, name))),
)

/**
 * A feed read. `id` is the listener id. Older readers send `machine`, which is accepted and ignored. A reader with
 * `starts=1` may also repeat `project` and `repo`, read apart with `ProjectsSchema`.
 */
export const FeedQuerySchema = v.object({
  after: v.optional(whole(Number.MAX_SAFE_INTEGER), "0"),
  wait: v.optional(whole(MAX_WAIT_SECONDS), "0"),
  id: v.optional(ListenerSchema),
  machine: v.optional(v.string()),
  starts: v.optional(v.picklist(["1", "0"])),
})
export type FeedQuery = v.InferOutput<typeof FeedQuerySchema>

export const AckBodySchema = v.object({
  id: word(80),
  status: v.picklist(ACK_STATUSES),
  via: v.optional(word(40)),
  session: v.optional(word(320)),
  listener: v.optional(ListenerSchema),
})
export type AckBody = v.InferOutput<typeof AckBodySchema>

export const AckResponseSchema = v.object({ recorded: v.literal(true), status: v.picklist(NOTICE_STATUSES) })
export type AckResponse = v.InferOutput<typeof AckResponseSchema>

/** Why a machine stopped reading on its own: the app refused its sign-in, or the account may not have a feed. */
export const HALT_REASONS = ["sign_in", "not_admin"] as const
export type HaltReason = (typeof HALT_REASONS)[number]

/** A machine going offline, with `reason` when it stopped on its own. Older readers also send `machine`. */
export const ByeBodySchema = v.object({
  id: v.optional(ListenerSchema),
  machine: v.optional(v.string()),
  reason: v.optional(v.picklist(HALT_REASONS)),
})
export type ByeBody = v.InferOutput<typeof ByeBodySchema>

export const FeedEventSchema = v.object({
  seq: v.pipe(v.number(), v.integer()),
  id: v.string(),
  kind: v.picklist(EVENT_KINDS),
  dropId: v.string(),
  version: v.pipe(v.number(), v.integer()),
  messageId: v.optional(v.string()),
  questionId: v.optional(v.string()),
  actionId: v.optional(v.string()),
  session: v.nullable(v.string()),
  project: v.optional(v.string()),
  createdAt: v.string(),
})
export type FeedEvent = v.InferOutput<typeof FeedEventSchema>

/** A 200 feed answer. An empty feed answers 204 with no body. */
export const FeedResponseSchema = v.object({ events: v.array(FeedEventSchema), cursor: v.number() })
export type FeedResponse = v.InferOutput<typeof FeedResponseSchema>

/** What a room pushes to a machine: read the feed, an event with this id waits. Drop before this package sends no id. */
export const RoomNoticeSchema = v.object({ type: v.literal("feed"), id: v.optional(v.string()) })
export type RoomNotice = v.InferOutput<typeof RoomNoticeSchema>
