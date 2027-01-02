import { MAX_ITEM_BODIES, MAX_ITEMS_BATCH, MAX_ITEMS_BATCH_BODY } from "../../shared/items-batch.ts"
import type { Row } from "@loadsheet/harnesses/workflows"
import { distinctLimitationRows, type LimitationRow, validLimitationRow } from "../../cli/src/usage/limitations.mjs"
import { label as usageLabel } from "../../cli/src/usage/label.mjs"
import { distinctWorkflowRows, maxWorkflowRows, validWorkflowRow } from "../../cli/src/usage/workflow-rows.mjs"
import { ModelDefaults, ModelReport, ModelTarget } from "../../shared/model-settings.ts"
import { computerIcons } from "../../shared/computer-activity.ts"
import { connectionUrlError } from "../../shared/connection-url.ts"
import * as v from "valibot"
import { hostedTools, serviceToolNames } from "../../shared/mcp-tools.ts"
import { FILE_NAME, ImportProfile, MAX_BODY, SKILL_NAME } from "../../shared/item-rules.ts"
import { agentIds } from "../../shared/agents.ts"
import { AccountQuota, AccountSelection, accountAlias } from "../../shared/account-selection.ts"
import { ACTION_ACTORS, ACTION_CAUSES, ACTION_KINDS, ACTION_OUTCOMES, ACTION_SUBJECTS } from "../../shared/action-constants.ts"

const Id = (prefix: string) => v.pipe(v.string(), v.regex(new RegExp(`^${prefix}[a-z0-9]{1,40}$`)))

export const WorkspaceParams = v.object({ id: Id("ws_") })
export const ItemParams = v.object({ id: Id("ws_"), itemId: Id("it_") })
export const MachineParams = v.object({ id: Id("ws_"), machineId: Id("mc_") })

const PngImage = v.pipe(v.string(), v.maxLength(65536), v.regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/))
export const DeviceIcon = v.nullable(v.union([v.picklist(computerIcons), v.pipe(PngImage, v.transform(value => value as `data:image/png;base64,${string}`))]))

export const WorkspaceSettings = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(60)),
  logo: v.nullable(PngImage),
})

export const ItemBody = v.pipe(
  v.object({
    id: v.optional(Id("it_")),
    kind: v.picklist(["skill", "connection", "script", "instruction"]),
    name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)),
    body: v.pipe(v.string(), v.maxLength(MAX_BODY)),
    source: v.optional(v.pipe(v.string(), v.maxLength(500))),
    profile: v.optional(ImportProfile),
    version: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
    /** A new instruction for this computer only: every other paired computer starts with it off. */
    machineId: v.optional(Id("mc_")),
  }),
  v.check((item) => !item.machineId || (item.kind === "instruction" && !item.id), "Choose a computer only for a new instruction."),
  v.check(
    (item) => item.kind !== "skill" || SKILL_NAME.test(item.name),
    "A skill name is lowercase words joined by dashes, like pdf-tools.",
  ),
  v.check(
    (item) => !["script", "instruction"].includes(item.kind) || (FILE_NAME.test(item.name) && !item.name.includes("..")),
    "Use letters, digits, dots, dashes and underscores for this name.",
  ),
  v.check((item) => item.kind !== "connection" || isConnectionUrl(item.body), "Use a public HTTPS server address without credentials."),
  v.check((item) => item.kind === "connection" || item.body.trim().length > 0, "Write something first."),
)

export { MAX_ITEMS_BATCH, MAX_ITEMS_BATCH_BODY, MAX_ITEMS_BATCH_REQUEST_BYTES } from "../../shared/items-batch.ts"

export const ItemBodiesInput = v.strictObject({
  ids: v.pipe(v.array(Id("it_")), v.minLength(1), v.maxLength(MAX_ITEM_BODIES), v.check(ids => new Set(ids).size === ids.length)),
})

export const saveItemsBatchInput = v.pipe(
  v.strictObject({
    items: v.pipe(v.array(ItemBody), v.minLength(1), v.maxLength(MAX_ITEMS_BATCH)),
    profile: v.optional(ImportProfile),
  }),
  v.check((input) => {
    let total = 0
    for (const item of input.items) {
      total += item.body.length
      if (total > MAX_ITEMS_BATCH_BODY) return false
    }
    return true
  }, "Batch body exceeds the 4 MB limit."),
)

function isConnectionUrl(value: string) {
  try {
    const url = new URL(value.trim())
    return !connectionUrlError(url)
  } catch {
    return false
  }
}

const MachineName = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80))
export const SyncScope = v.strictObject({ skillsOnly: v.boolean() })
// Older clients send the entire selection. New clients edit one provider at a time.
export const AccountEdit = v.union([
  AccountSelection,
  v.strictObject({ provider: v.picklist(["claude", "codex"]), choice: v.union([accountAlias, v.literal("auto")]) }),
])
export const CuaSettings = v.strictObject({
  preference: v.picklist(["preferred", "available"]),
  instructions: v.optional(v.pipe(v.string(), v.maxLength(1000)), ""),
})
export const ComputerUseInput = v.strictObject({
  ...MachineParams.entries,
  cua: v.nullable(CuaSettings),
})
export const MachineBody = v.union([
  v.strictObject({ name: MachineName, icon: v.optional(DeviceIcon) }),
  SyncScope,
  v.strictObject({ accountSelection: AccountEdit }),
  v.strictObject({ cua: v.nullable(CuaSettings) }),
])
export { AccountSelection }
/** A computer pairs with the device code Better Auth gave it. */
export const PairBody = v.strictObject({
  skillsOnly: v.optional(v.boolean()),
  deviceCode: v.pipe(v.string(), v.minLength(8), v.maxLength(128)),
  name: MachineName,
})
export const DeviceApproveBody = v.strictObject({
  userCode: v.pipe(v.string(), v.maxLength(20)),
  workspaceId: Id("ws_"),
  skillsOnly: v.optional(v.boolean()),
})

const Bytes = v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0)))
const Percent = v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100)))
export const SkillTargetBody = v.strictObject({
  itemId: Id("it_"),
  agent: v.picklist(agentIds),
  enabled: v.boolean(),
})
export const TargetDefault = v.strictObject({
  itemIds: v.pipe(v.array(Id("it_")), v.minLength(1)),
  agent: v.picklist(["codex", "claude"]),
  enabled: v.boolean(),
})
export const MachineTarget = v.strictObject({ ...SkillTargetBody.entries, enabled: v.nullable(v.boolean()) })
const Count = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1_000_000))
const Size = v.pipe(v.number(), v.integer(), v.minValue(0))
const SharedPath = v.pipe(v.string(), v.maxLength(500))
/** A file's text a computer shares with --share-agent-files, or why it held it back. */
const SharedText = {
  text: v.optional(v.pipe(v.string(), v.maxLength(25 * 1024))),
  truncated: v.optional(v.boolean()),
  withheld: v.optional(v.boolean()),
}
/** One agent's global instruction file and memory on a computer (cli/src/agent-files.mjs). */
const AgentFilesEntry = v.strictObject({
  agent: v.picklist(agentIds),
  /** Why the computer couldn't read this agent's files, as an error code. Beside `memory`, how many of them it skipped too. */
  error: v.optional(v.pipe(v.string(), v.maxLength(40))),
  instructions: v.optional(v.strictObject({
    path: SharedPath,
    exists: v.boolean(),
    /** Why the computer leaves the file alone. */
    held: v.optional(v.picklist(["symlink", "not-a-file", "removed", "edited"])),
    bytes: v.optional(Size),
    lines: v.optional(Count),
    everyplace: v.optional(v.boolean()),
    ...SharedText,
  })),
  memory: v.optional(v.strictObject({
    path: SharedPath,
    inInstructions: v.optional(v.boolean()),
    folders: Count,
    files: Count,
    bytes: Size,
    indexes: v.optional(v.pipe(v.array(v.strictObject({
      project: v.optional(SharedPath),
      file: v.pipe(v.string(), v.maxLength(100)),
      ...SharedText,
    })), v.maxLength(20))),
  })),
})
/** The CLI shares at most 100 KB of text in one report; this leaves room for its JSON escapes. */
const MAX_AGENT_FILES = 256 * 1024
export const AgentFilesBody = v.pipe(
  v.array(AgentFilesEntry),
  v.maxLength(agentIds.length),
  v.check(entries => JSON.stringify(entries).length <= MAX_AGENT_FILES, "Agent files report is too large."),
)
export type AgentFiles = v.InferOutput<typeof AgentFilesBody>
const SkillCount = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100_000))
const SkillFolder = v.optional(v.strictObject({ everyplace: SkillCount, elsewhere: SkillCount }))
const Route = v.picklist(["teleproxy", "local-proxy", "remote-proxy", "default"])
const Built = v.optional(v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))))
/** What `everyplace sync` reports about this computer's setup: counts and categories only, never paths or URLs. */
export const MachineSetup = v.strictObject({
  cores: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  memoryTotal: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  skills: v.strictObject({ claude: SkillFolder, codex: SkillFolder, antigravity: SkillFolder }),
  routing: v.strictObject({ claude: Route, codex: Route }),
  // Aliases of the Claude accounts signed in to this computer's Teleproxy pool. Absent without a pool.
  claudeAccounts: v.optional(v.pipe(v.array(v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9_-]{0,47}$/))), v.maxLength(50))),
  // Latest local status-line quota windows per Claude account, read without the Teleproxy service.
  claudeQuotas: v.optional(v.pipe(v.array(AccountQuota), v.maxLength(50))),
  // Aliases of the manual Codex shadow-home accounts signed in on this computer. Absent without any.
  codexAccounts: v.optional(v.pipe(v.array(v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9_-]{0,47}$/))), v.maxLength(50))),
  // Whether the Teleproxy service answers on this computer. Automatic rotation needs it; a fixed account does not.
  teleproxyService: v.optional(v.boolean()),
  // When each running Everyplace program was built, or null for a Teleproxy too old to say. A CLI too old to say sends no `builds`.
  builds: v.optional(v.strictObject({ everyplace: Built, claude: Built, codex: Built, pool: Built })),
})

const Registrations = v.nullable(v.strictObject({ configured: Count, executor: Count }))
export const DoctorMcp = v.strictObject({ claude: Registrations, codex: Registrations, antigravity: Registrations })

export const ModelEdit = v.strictObject({
  revision: v.pipe(v.number(), v.integer(), v.minValue(0)),
  machineId: v.nullable(MachineParams.entries.machineId),
  target: ModelTarget,
  defaults: v.nullable(ModelDefaults),
  remove: v.boolean(),
})

// A whatfrees source id, such as `pnpm-store`, never a path or free text.
const DiskCategory = v.strictObject({
  source: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]{0,39}$/)),
  atLeast: Size,
  atMost: v.nullable(Size),
  entries: Count,
})

export const SyncBody = v.object({
  modelSettings: v.optional(v.boolean()),
  claudeFallback: v.optional(v.boolean()),
  accountSelection: v.optional(v.boolean()),
  cua: v.optional(v.boolean()),
  modelReport: v.optional(ModelReport),
  skillFiles: v.optional(v.boolean()),
  // The computer keeps the list it got at `since`: skills written before then come as `{ id, held: true }`.
  holdsItems: v.optional(v.boolean()),
  skillTargets: v.optional(v.boolean()),
  connectionTargets: v.optional(v.boolean()),
  applied: v.pipe(v.number(), v.integer(), v.minValue(-1)),
  since: v.pipe(v.number(), v.integer(), v.minValue(-1)),
  conflict: v.optional(v.boolean()),
  doctorMcp: v.optional(DoctorMcp),
  doctorDisk: v.optional(v.strictObject({
    atLeast: Size,
    atMost: v.optional(v.nullable(Size)),
    entries: Count,
    complete: v.boolean(),
    mirrors: Count,
    total: v.optional(Size),
    categories: v.optional(v.pipe(v.array(DiskCategory), v.maxLength(40))),
  })),
  doctorFiles: v.optional(v.strictObject({
    settings: v.picklist(["off", "synced", "pending", "conflict"]),
    historyDays: v.optional(v.pipe(v.number(), v.integer(), v.minValue(30), v.maxValue(3650))),
    skills: v.nullable(v.strictObject({ required: SkillCount, protected: SkillCount, issues: SkillCount })),
  })),
  doctor: v.optional(v.strictObject({
    id: Id("dc_"),
    changed: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1_000_000))),
  })),
  diskFree: v.optional(Bytes),
  load: v.optional(v.object({ cpu: Percent, cpuPeak: Percent, memoryFreeLow: Bytes })),
  memoryFree: v.optional(Bytes),
  memoryPressure: v.optional(v.picklist(["normal", "warning", "critical"])),
  // Whether this computer takes webhook and task runs, and each agent it has, false when signed out. An older CLI sends none.
  runs: v.optional(v.object({ on: v.boolean(), agents: v.object({ t3: v.optional(v.boolean()), claude: v.optional(v.boolean()), codex: v.optional(v.boolean()) }) })),
  jobs: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(120))), v.maxLength(50))),
  agentFiles: v.optional(AgentFilesBody),
  setup: v.optional(MachineSetup),
})

const PrimaryId = v.nullable(Id("mc_"))
export const AccessBody = v.object({ access: v.picklist(["off", "read", "publish"]) })
export const UsageAccessBody = v.strictObject({ enabled: v.boolean() })
export const ShareSessionsBody = v.strictObject({ enabled: v.boolean() })
export const AgentMemoryBody = v.strictObject({ enabled: v.boolean() })
/** Without `enabled` the computer only reads the switch, for `everyplace status`. */
export const DeviceShareSessionsBody = v.strictObject({ enabled: v.optional(v.boolean()) })
export const PrimaryBody = v.object({ machineId: PrimaryId, previous: PrimaryId })
export const DiscoveryBody = v.object({ enabled: v.boolean() })
const Peer = v.strictObject({
  id: v.pipe(v.string(), v.regex(/^[a-f0-9]{32}$/)),
  name: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9_ -]{0,62}(?<! )$/i)),
  online: v.boolean(),
})
export const TailscaleBody = v.strictObject({
  discoveryId: Id("ts_"),
  peers: v.nullable(v.pipe(v.array(Peer), v.maxLength(100), v.check((peers) => new Set(peers.map(p => p.id)).size === peers.length))),
})

export const FeedbackBody = v.object({ message: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000)) })

// Usage summaries carry names only: no arguments, prompts, paths or results.
const USAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
const MAX_USAGE_ROWS = 256
const TokenCount = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10 ** 13))
// Model rows carry token counts per agent and model, never text.
const UsageTokens = v.strictObject({ input: TokenCount, cacheRead: TokenCount, cacheWrite: TokenCount, output: TokenCount })
const UsageRow = v.pipe(
  v.strictObject({
    kind: v.picklist(["session", "tool", "skill", "mcp", "model"]),
    source: v.optional(v.picklist(["claude", "codex"])),
    tokens: v.optional(UsageTokens),
    name: v.pipe(v.string(), v.regex(USAGE_NAME)),
    server: v.union([v.literal(""), v.pipe(v.string(), v.regex(USAGE_NAME))]),
    calls: v.pipe(Count, v.minValue(1)),
    errors: Count,
    timed: Count,
    durationMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
  }),
  v.check((row) => (row.kind === "mcp") === (row.server !== ""), "Only MCP rows name a server."),
  v.check((row) => (row.kind === "model") === (row.source !== undefined && row.tokens !== undefined), "Only model rows carry a source and token counts."),
  v.check((row) => row.kind !== "session" || ["claude", "codex", "proxy"].includes(row.name), "Unknown session source."),
  v.check((row) => row.errors <= row.calls && row.timed <= row.calls, "Errors and timed calls are part of calls."),
  // A resumed session reports its whole span on its start day, up to 90 days back.
  v.check((row) => row.durationMs <= row.timed * (row.kind === "session" ? 90 : 30) * 86_400_000, "Duration exceeds the reporting window."),
)
// isoDate alone accepts 2026-02-30.
function isCalendarDay(day: string) {
  const time = Date.parse(day)
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(day)
}
export const UsageQuery = v.object({
  ...WorkspaceParams.entries,
  machineId: v.optional(MachineParams.entries.machineId),
  day: v.optional(v.pipe(v.string(), v.isoDate(), v.check(isCalendarDay))),
  page: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1_000_000))),
})

const UsagePluginName = v.pipe(v.string(), v.minLength(1), v.maxLength(64))
export const UsageRouteQuery = v.pipe(
  v.strictObject({
    days: v.optional(v.picklist(["7", "30", "90"])),
    format: v.optional(v.picklist(["snapshots", "agents"])),
    summary: v.optional(v.picklist(["skills", "models", "plugin"])),
    machineId: v.optional(MachineParams.entries.machineId),
    kind: v.optional(v.picklist(["skill", "mcp"])),
    name: v.optional(v.union([UsagePluginName, v.pipe(v.array(UsagePluginName), v.minLength(1), v.maxLength(50))])),
  }),
  v.check(q => !q.format || !q.summary, "Choose either format or summary."),
  v.check(q => !q.machineId || q.summary === "skills", "machineId is only supported for skills summary."),
  v.check(q => q.summary === "plugin" ? q.kind !== undefined && q.name !== undefined : q.kind === undefined && q.name === undefined, "kind and name are only valid with plugin summary."),
)

export const UsageBody = v.strictObject({
  day: v.pipe(v.string(), v.isoDate(), v.check(isCalendarDay, "Not a calendar day.")),
  updatedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
  rows: v.pipe(
    v.array(UsageRow),
    v.maxLength(MAX_USAGE_ROWS),
    v.check((rows) => new Set(rows.map(r => `${r.kind}\0${r.source ?? ""}\0${r.server}\0${r.name}`)).size === rows.length, "Each row appears once."),
  ),
})

export const WorkflowQuery = v.strictObject({
  ...WorkspaceParams.entries,
  days: v.optional(v.picklist([1, 7, 30])),
  server: v.optional(v.pipe(v.string(), v.regex(USAGE_NAME), v.check(name => usageLabel(name) === name))),
  page: UsageQuery.entries.page,
})

const revision = {
  day: UsageBody.entries.day,
  updatedAt: UsageBody.entries.updatedAt,
  emptyDays: v.optional(v.pipe(v.array(UsageBody.entries.day), v.minLength(1), v.maxLength(89))),
}

function validDays({ day, emptyDays }: { day: string, emptyDays?: string[] }, rows: unknown[]) {
  return !emptyDays || (!rows.length && new Set([day, ...emptyDays]).size === emptyDays.length + 1)
}

// Everyplace reads T3 Code's own database and names that source "t3". loadsheet 0.5 calls it "host".
export type WorkflowRow = Omit<Row, "source"> & { source: Exclude<Row["source"], "host"> | "t3" }

export const WorkflowBody = v.pipe(
  v.strictObject({
    ...revision,
    workflows: v.strictObject({
      version: v.literal(1),
      rows: v.pipe(v.array(v.custom<WorkflowRow>(validWorkflowRow)), v.maxLength(maxWorkflowRows), v.check(distinctWorkflowRows)),
    }),
  }),
  v.check(body => validDays(body, body.workflows.rows)),
)

export const LimitationQuery = v.strictObject({
  ...WorkflowQuery.entries,
  includeDetails: v.optional(v.boolean()),
})

const FleetName = v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/), v.check(name => usageLabel(name) === name)))
export const FleetFilters = v.strictObject({
  days: WorkflowQuery.entries.days,
  machineId: UsageQuery.entries.machineId,
  server: FleetName,
  tool: FleetName,
  minReports: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(Number.MAX_SAFE_INTEGER))),
  impact: v.optional(v.picklist(["blocked", "completed", "unknown"])),
  page: UsageQuery.entries.page,
})

const NumericFilter = v.optional(v.pipe(v.string(), v.regex(/^[1-9]\d*$/), v.toNumber()))
export const FleetSearch = v.pipe(
  v.strictObject({ ...FleetFilters.entries, days: NumericFilter, minReports: NumericFilter, page: NumericFilter }),
  FleetFilters,
)

export const ProductQuery = v.pick(LimitationQuery, ["days", "page"])

// Keep private server and connector names out of product statistics.
export const Contribution = v.strictObject({
  ...WorkspaceParams.entries,
  tool: v.picklist([
    // The local gateway's own tools, kept by hand, then every tool the hosted connector lists.
    "search", "describe", "call", "execute", "skills", "write", "request_access", "get_local_usage", "get_decisions", "share_usage",
    "get_my_actions", "get_claude_fallback", "set_claude_fallback", ...hostedTools, ...Object.values(serviceToolNames),
  ].map(name => `everyplace.${name}` as const)),
  enabled: v.boolean(),
})

export const LimitationBody = v.pipe(
  v.strictObject({
    ...revision,
    limitations: v.strictObject({
      version: v.literal(1),
      rows: v.pipe(v.array(v.custom<LimitationRow>(validLimitationRow)), v.maxLength(maxWorkflowRows), v.check(distinctLimitationRows)),
    }),
  }),
  v.check(body => validDays(body, body.limitations.rows)),
)

const Timestamp = v.pipe(v.number(), v.safeInteger(), v.minValue(0))

export const BundleTicket = v.strictObject({
  source: Id("mc_"),
  revision: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
})

export const BundlePeer = v.strictObject({
  machineId: Id("mc_"),
  expires: v.pipe(v.number(), v.integer()),
  revision: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
  proof: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
})

const Project = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/))
const Lane = v.picklist(["heavy", "light"])
const job = { project: Project, lane: Lane, submittedAt: Timestamp, startedAt: v.optional(Timestamp), remote: v.boolean() }
const ordered = (row: { submittedAt: number; startedAt?: number }) => row.startedAt == null || row.startedAt >= row.submittedAt
const times = { count: Timestamp, waitMs: Timestamp, runMs: Timestamp }
const jobDay = v.strictObject({
  day: v.pipe(v.string(), v.isoDate()), lane: Lane, ...times,
  waitedLonger: Timestamp, failed: Timestamp, retried: Timestamp, remote: Timestamp, neverStarted: Timestamp,
})
const liveJob = v.pipe(v.strictObject({ ...job, estimateMs: v.optional(Timestamp) }), v.check(row => ordered(row)))
const finishedJob = v.pipe(
  v.strictObject({ ...job, endedAt: Timestamp, runMs: v.optional(Timestamp), failed: v.boolean(), retried: v.boolean() }),
  v.check(row => ordered(row) && row.endedAt >= (row.startedAt ?? row.submittedAt)
    && (row.runMs == null || (row.startedAt != null && row.runMs <= row.endedAt - row.submittedAt))),
)
export const JobReport = v.strictObject({
  reportedAt: Timestamp,
  liveCount: Timestamp,
  queue: v.pipe(v.array(liveJob), v.maxLength(100)),
  recent: v.pipe(v.array(finishedJob), v.maxLength(20)),
  days: v.pipe(v.array(jobDay), v.maxLength(14)),
  projects: v.pipe(v.array(v.strictObject({ project: Project, ...times })), v.maxLength(10)),
})
export const JobsBody = v.union([
  v.strictObject({ clear: v.literal(true) }),
  v.strictObject({ epoch: v.literal(true) }),
  v.strictObject({ epoch: Timestamp, report: JobReport }),
])

const ActionId = v.pipe(v.string(), v.uuid())
const ActionCursor = v.pipe(v.string(), v.regex(/^\d{1,16}\.[0-9a-f-]{36}$/))
/** What leaves the computer: no titles, paths or error text. `subject` is hashed there and `project` is a folder name. */
export const ActionUpload = v.strictObject({
  id: ActionId,
  at: Timestamp,
  kind: v.picklist(ACTION_KINDS),
  actor: v.picklist(ACTION_ACTORS),
  subjectKind: v.picklist(ACTION_SUBJECTS),
  subject: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
  cause: v.optional(v.picklist(ACTION_CAUSES)),
  outcome: v.picklist(ACTION_OUTCOMES),
  parentId: v.optional(ActionId),
  project: v.optional(Project),
})
export const ActionsBody = v.union([
  v.strictObject({ clear: v.literal(true) }),
  v.strictObject({ epoch: v.literal(true) }),
  v.strictObject({ epoch: Timestamp, actions: v.pipe(v.array(ActionUpload), v.minLength(1), v.maxLength(100)) }),
])
export const ActionLogFilters = v.strictObject({
  machineId: v.optional(MachineParams.entries.machineId),
  kind: v.optional(v.picklist(ACTION_KINDS)),
  after: v.optional(Timestamp),
  before: v.optional(ActionCursor),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(200))),
})
export const ActionLogQuery = v.strictObject({ ...WorkspaceParams.entries, ...ActionLogFilters.entries })
/** The same filters as query-string text. */
export const ActionLogSearch = v.pipe(
  v.strictObject({ ...ActionLogFilters.entries, after: NumericFilter, limit: NumericFilter }),
  ActionLogFilters,
)
