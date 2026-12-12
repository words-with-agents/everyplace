import * as v from "valibot"

export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
// Scripts and instructions become file names on every computer: no slashes, no leading dot.
export const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const MAX_BODY = 256 * 1024

const Id = (prefix: string) => v.pipe(v.string(), v.regex(new RegExp(`^${prefix}[a-z0-9]{1,40}$`)))

export const WorkspaceParams = v.object({ id: Id("ws_") })
export const ItemParams = v.object({ id: Id("ws_"), itemId: Id("it_") })
export const MachineParams = v.object({ id: Id("ws_"), machineId: Id("mc_") })

export const WorkspaceBody = v.object({ name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(60)) })

export const ItemBody = v.pipe(
  v.object({
    id: v.optional(Id("it_")),
    kind: v.picklist(["skill", "connection", "script", "instruction"]),
    name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)),
    body: v.pipe(v.string(), v.maxLength(MAX_BODY)),
    source: v.optional(v.pipe(v.string(), v.maxLength(500))),
    version: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  }),
  v.check(
    (item) => item.kind !== "skill" || SKILL_NAME.test(item.name),
    "A skill name is lowercase words joined by dashes, like pdf-tools.",
  ),
  v.check(
    (item) => !["script", "instruction"].includes(item.kind) || (FILE_NAME.test(item.name) && !item.name.includes("..")),
    "Use letters, digits, dots, dashes and underscores for this name.",
  ),
  v.check((item) => item.kind !== "connection" || isHttps(item.body), "A connection is an https URL."),
  v.check((item) => item.kind === "connection" || item.body.trim().length > 0, "Write something first."),
)

function isHttps(value: string) {
  try {
    const url = new URL(value.trim())
    return url.protocol === "https:" && !url.username && !url.password
  } catch {
    return false
  }
}

export const PairBody = v.object({
  code: v.pipe(v.string(), v.maxLength(20)),
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
})

const Bytes = v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0)))
export const SyncBody = v.object({
  applied: v.pipe(v.number(), v.integer(), v.minValue(-1)),
  since: v.pipe(v.number(), v.integer(), v.minValue(-1)),
  conflict: v.optional(v.boolean()),
  doctor: v.optional(v.strictObject({
    id: Id("dc_"),
    changed: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1_000_000))),
  })),
  diskFree: v.optional(Bytes),
  memoryFree: v.optional(Bytes),
  jobs: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(120))), v.maxLength(50))),
})

const PrimaryId = v.nullable(Id("mc_"))
export const AccessBody = v.object({ access: v.picklist(["off", "read", "publish"]) })
export const PrimaryBody = v.object({ machineId: PrimaryId, previous: PrimaryId })
export const DiscoveryBody = v.object({ enabled: v.boolean() })
const Peer = v.strictObject({
  id: v.pipe(v.string(), v.regex(/^[a-f0-9]{32}$/)),
  name: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9_-]{0,62}$/i)),
  online: v.boolean(),
})
export const TailscaleBody = v.strictObject({
  discoveryId: Id("ts_"),
  peers: v.nullable(v.pipe(v.array(Peer), v.maxLength(100), v.check((peers) => new Set(peers.map(p => p.id)).size === peers.length))),
})

export const FeedbackBody = v.object({ message: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000)) })
