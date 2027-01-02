import type { Action } from "whoacted"
import type { ModelRule, ModelStatus } from "../../../shared/model-settings.ts"
import type { ComputerIcon } from "../../../shared/computer-activity.ts"
import type { AccountSelection } from "../../../shared/account-selection.ts"
import type { ClaudeFallback, ProxyAccount, ProxyEndpoint } from "../../../shared/teleproxy.ts"
import type { Inventory } from "../../../shared/connection-inventory.ts"
import type { ReadPreferenceSelection } from "../../../shared/read-preference.ts"
import type { TaskSchedule } from "../../../shared/schedule.ts"
import type { McpFeedbackReport } from "@vite-hub/mcp"
import type { LimitationRow } from "../../../cli/src/usage/limitations.mjs"
import type { CuaSettings, AgentFiles, DoctorMcp, JobReport, MachineSetup, SyncBody, UsageBody, WorkflowRow } from "../../utils/everyplace-schemas.ts"
import type { InferOutput } from "valibot"
import { agentIds, type SkillAgent } from "../../../shared/agents.ts"
import type { SkillIndexEntry } from "vite-hub/skills"
import { member, user } from "./auth.ts"
import { sql } from "drizzle-orm"
import { type AnySQLiteColumn, blob, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"

/** A workspace belongs to one user. `revision` goes up on every item change, so a machine knows when to fetch. */
export const everyplaceWorkspaces = sqliteTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    modelRules: text("model_rules", { mode: "json" }).$type<ModelRule[]>(),
    primaryMachineId: text("primary_machine_id").references((): AnySQLiteColumn => everyplaceMachines.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    logo: text("logo"),
    // One 12-char digest or dirty sentinel per profile, set eagerly on logo write and overwritten lazily on read.
    logoTag: text("logo_tag"),
    importProfile: text("import_profile").notNull().default(""),
    revision: integer("revision").notNull().default(0),
    agentAccess: text("agent_access", { enum: ["off", "read", "publish"] }).notNull().default("off"),
    agentUsageAccess: integer("agent_usage_access", { mode: "boolean" }).notNull().default(false),
    // Paired browsers read sessions live from computers over link. The owner keeps one value on every profile.
    shareSessions: integer("share_sessions", { mode: "boolean" }).notNull().default(true),
    // Off turns agent memory off on the profile's computers. On leaves each computer's own setting.
    agentMemory: integer("agent_memory", { mode: "boolean" }).notNull().default(true),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("workspaces_user_name_idx").on(table.userId, table.name),
    uniqueIndex("workspaces_user_profile_idx").on(table.userId, table.importProfile),
    index("workspaces_primary_machine_idx").on(table.primaryMachineId),
    // Covers user workspace listings in (created_at, name) order without touching logo/model_rules overflow pages.
    index("workspaces_user_list_idx").on(
      table.userId,
      table.createdAt,
      table.name,
      table.id,
      table.importProfile,
      table.agentAccess,
      table.agentUsageAccess,
      table.revision,
      table.primaryMachineId,
      table.logoTag,
    ),
  ],
)

export const connectionInventory = sqliteTable("connection_inventory", {
  workspaceId: text("workspace_id").primaryKey().references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  apps: text("apps", { mode: "json" }).$type<Inventory["apps"]>().notNull(),
})

/** Skills, connections, scripts and instructions. `version` goes up on each edit; a stale edit gets a 409. */
export const everyplaceItems = sqliteTable(
  "items",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["skill", "connection", "script", "instruction"] }).notNull(),
    name: text("name").notNull(),
    body: text("body").notNull(),
    files: text("files", { mode: "json" }).$type<Record<string, string>>(),
    digest: text("digest"),
    publisher: text("publisher"),
    authorship: text("authorship", { mode: "json" }).$type<Action>(),
    grantId: text("grant_id").unique().references((): AnySQLiteColumn => skillGrants.id, { onDelete: "cascade" }),
    following: integer("following", { mode: "boolean" }).notNull().default(false),
    targetDefaults: text("target_defaults", { mode: "json" }).$type<Partial<Record<SkillAgent, boolean>>>(),
    optIn: integer("opt_in", { mode: "boolean" }).notNull().default(false),
    readPreference: text("read_preference", { mode: "json" }).$type<ReadPreferenceSelection>(),
    source: text("source").notNull().default(""),
    version: integer("version").notNull().default(1),
    updatedAt: integer("updated_at").notNull(),
    // The workspace revision at this item's last write, set by the item_revision triggers. One value per item, overwritten.
    revision: integer("revision").notNull().default(0),
  },
  (table) => [
    uniqueIndex("items_name_idx").on(table.workspaceId, table.kind, table.name),
    // Seeks only items written after a client's revision on dashboard delta polls and held device syncs.
    index("items_workspace_revision_idx").on(table.workspaceId, table.revision),
    // Covers item target, summary, and library list metadata without touching body/files overflow pages.
    index("items_workspace_targets_idx").on(
      table.workspaceId,
      table.kind,
      table.name,
      table.id,
      table.optIn,
      table.targetDefaults,
      table.version,
      table.updatedAt,
      table.following,
      table.grantId,
      table.digest,
    ),
  ],
)

/** A paired computer. Only the SHA-256 of its token is stored. `revision` is -1 until it applies one. */
export const everyplaceMachines = sqliteTable(
  "machines",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    icon: text("icon").$type<ComputerIcon>(),
    actionsEpoch: integer("actions_epoch").notNull().default(0),
    keyId: text("token_hash").notNull().unique(),
    lastSeen: integer("last_seen").notNull(),
    revision: integer("revision").notNull().default(-1),
    skillsOnly: integer("skills_only", { mode: "boolean" }).notNull().default(false),
    skillFiles: integer("skill_files", { mode: "boolean" }).notNull().default(false),
    skillTargets: integer("skill_targets", { mode: "boolean" }).notNull().default(false),
    connectionTargets: integer("connection_targets", { mode: "boolean" }).notNull().default(false),
    conflict: integer("conflict", { mode: "boolean" }).notNull().default(false),
    diskFree: integer("disk_free"),
    memoryFree: integer("memory_free"),
    /** One reading per computer, overwritten on each sync. The computer keeps the hours behind the peaks of its last day. */
    load: text("load", { mode: "json" }).$type<{ cpu: number | null; cpuPeak: number | null; memoryFreeLow: number | null }>(),
    doctor: text("doctor", { mode: "json" }).$type<{
      id: string
      requestedAt: number
      result?: {
        completedAt: number
        changed: number | null
        mcp?: InferOutput<typeof DoctorMcp>
        files?: InferOutput<typeof SyncBody>["doctorFiles"]
        disk?: InferOutput<typeof SyncBody>["doctorDisk"]
      }
    }>(),
    claudeFallback: text("claude_fallback", { mode: "json" }).$type<ClaudeFallback>(),
    claudeFallbackRevision: integer("claude_fallback_revision").notNull().default(0),
    claudeFallbackDeviceEdits: integer("claude_fallback_device_edits", { mode: "boolean" }).notNull().default(false),
    // One owner preference per machine, cleared on disable or machine removal.
    cua: text("cua", { mode: "json" }).$type<InferOutput<typeof CuaSettings>>(),
    accountSelection: text("account_selection", { mode: "json" }).$type<AccountSelection>(),
    proxyEndpoint: text("proxy_endpoint", { mode: "json" }).$type<ProxyEndpoint>(),
    discoveryId: text("discovery_id"),
    tailscale: text("tailscale", { mode: "json" }).$type<{
      checkedAt: number
      peers: { id: string; name: string; online: boolean }[] | null
    }>(),
    jobs: text("jobs").notNull().default("[]"),
    /** Each agent's global instruction file and memory, as the computer last reported them. */
    modelReport: text("model_report", { mode: "json" }).$type<ModelStatus>(),
    agentFiles: text("agent_files", { mode: "json" }).$type<AgentFiles>(),
    setup: text("setup", { mode: "json" }).$type<InferOutput<typeof MachineSetup> & Pick<InferOutput<typeof SyncBody>, "memoryPressure" | "runs">>(),
    // One 12-char digest or dirty sentinel per computer, overwritten lazily on read.
    blobTag: text("blob_tag"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("machines_workspace_idx").on(table.workspaceId)],
)

export const computerJobs = sqliteTable("computer_jobs", {
  machineId: text("machine_id").primaryKey().references(() => everyplaceMachines.id, { onDelete: "cascade" }),
  epoch: integer("epoch").notNull().default(0),
  reportedAt: integer("reported_at"),
  report: text("report", { mode: "json" }).$type<Omit<InferOutput<typeof JobReport>, "reportedAt">>(),
})

/** One row per automatic action. `subject` is a hash made on the computer. Rows follow `machines.actions_epoch`: clearing sharing deletes them and bumps it. */
export const computerActions = sqliteTable(
  "computer_actions",
  {
    machineId: text("machine_id").notNull().references(() => everyplaceMachines.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    at: integer("at").notNull(),
    kind: text("kind").notNull(),
    actor: text("actor").notNull(),
    subjectKind: text("subject_kind").notNull(),
    subject: text("subject").notNull(),
    cause: text("cause"),
    outcome: text("outcome").notNull(),
    parentId: text("parent_id"),
    project: text("project"),
  },
  table => [
    primaryKey({ columns: [table.machineId, table.id] }),
    index("computer_actions_machine_at_idx").on(table.machineId, table.at),
    // Covers per-machine newest-first cursor seeks in workspaceActions without a temp B-tree for `id DESC`.
    index("computer_actions_machine_at_id_idx").on(table.machineId, table.at, table.id),
  ],
)

/** The workspace an approved device request joins, keyed by a hash of its user code. `usedAt` is set by the one claim. */
export const everyplacePairings = sqliteTable(
  "pairings",
  {
    skillsOnly: integer("skills_only", { mode: "boolean" }).notNull().default(false),
    codeHash: text("code_hash").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at").notNull(),
    usedAt: integer("used_at"),
  },
  (table) => [
    index("pairings_workspace_idx").on(table.workspaceId),
    // Seeks expired or claimed pairings on bindDevice sweeps without scanning pairings.
    index("pairings_expires_at_idx").on(table.expiresAt),
    index("pairings_used_at_idx").on(table.usedAt).where(sql`${table.usedAt} IS NOT NULL`),
  ],
)

export const everyplaceUsage = sqliteTable(
  "usage_days",
  {
    machineId: text("machine_id")
      .notNull()
      .references(() => everyplaceMachines.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    updatedAt: integer("updated_at").notNull(),
    rows: text("rows", { mode: "json" }).notNull().$type<InferOutput<typeof UsageBody>["rows"]>(),
  },
  (table) => [
    primaryKey({ columns: [table.machineId, table.day] }),
    index("usage_days_day_idx").on(table.day),
    // Covers 304 ETag metadata aggregates without walking rows JSON leaf/overflow pages.
    index("usage_days_machine_day_updated_idx").on(table.machineId, table.day, table.updatedAt),
  ],
)

export const everyplaceWorkflows = sqliteTable(
  "workflow_days",
  {
    machineId: text("machine_id").notNull().references(() => everyplaceMachines.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    updatedAt: integer("updated_at").notNull(),
    rows: text("rows", { mode: "json" }).notNull().$type<WorkflowRow[]>(),
  },
  table => [primaryKey({ columns: [table.machineId, table.day] }), index("workflow_days_day_idx").on(table.day)],
)

export const everyplaceLimitations = sqliteTable(
  "limitation_days",
  {
    machineId: text("machine_id").notNull().references(() => everyplaceMachines.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    updatedAt: integer("updated_at").notNull(),
    rows: text("rows", { mode: "json" }).notNull().$type<LimitationRow[]>(),
  },
  table => [
    primaryKey({ columns: [table.machineId, table.day] }),
    index("limitation_days_day_idx").on(table.day),
    // Covers 304 ETag metadata aggregates without walking rows JSON leaf/overflow pages.
    index("limitation_days_machine_day_updated_idx").on(table.machineId, table.day, table.updatedAt),
  ],
)

export const directLimitations = sqliteTable(
  "direct_limitations",
  {
    id: integer("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
    at: integer("at").notNull(),
    report: text("report", { mode: "json" }).notNull().$type<McpFeedbackReport>(),
    contributed: integer("contributed", { mode: "boolean" }).notNull().default(false),
  },
  table => [
    index("direct_limitations_workspace_at_idx").on(table.workspaceId, table.at),
    index("direct_limitations_at_idx").on(table.at),
    index("direct_limitations_contributed_at_idx").on(table.at).where(sql`${table.contributed} = 1`),
  ],
)

export const consoleLinks = sqliteTable("console_links", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().unique().references(() => user.id, { onDelete: "cascade" }),
  userEmail: text("user_email").notNull(),
  consoleEmail: text("console_email").notNull(),
  consoleId: text("console_id").unique(),
  expiresAt: integer("expires_at").notNull(),
})

/** Skills, connections and instructions reach every agent unless the owner turns a destination off. */
export const skillExclusions = sqliteTable(
  "skill_exclusions",
  {
    machineId: text("machine_id").notNull().references(() => everyplaceMachines.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull().references(() => everyplaceItems.id, { onDelete: "cascade" }),
    agent: text("agent", { enum: agentIds }).notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    automatic: integer("automatic", { mode: "boolean" }).notNull().default(false),
  },
  table => [
    primaryKey({ columns: [table.machineId, table.itemId, table.agent] }),
    index("skill_exclusions_item_idx").on(table.itemId),
  ],
)

const folder = () => ({
  name: text("name").notNull(),
  version: integer("version").notNull(),
  body: text("body").notNull(),
  files: text("files", { mode: "json" }).$type<Record<string, string>>().notNull(),
  createdAt: integer("created_at").notNull(),
})

const skillId = () => text("item_id").notNull().references(() => everyplaceItems.id, { onDelete: "cascade" })

export const skillActivity = sqliteTable("skill_activity", {
  id: integer("id").primaryKey(),
  itemId: skillId(),
  version: integer("version").notNull(),
  event: text("event", { mode: "json" }).$type<Action>().notNull(),
}, t => [index("skill_activity_item").on(t.itemId, t.id)])

export const skillReleases = sqliteTable("skill_releases", {
  ...folder(),
  itemId: skillId(),
  digest: text("digest").notNull(),
  publisher: text("publisher").notNull(),
}, t => [
  primaryKey({ columns: [t.itemId, t.version] }),
  // Covers skill release history metadata without walking body/files overflow pages.
  index("skill_releases_meta_idx").on(t.itemId, t.version, t.createdAt, t.digest, t.publisher),
])

export const skillGrants = sqliteTable("skill_grants", {
  memberId: text("member_id").references(() => member.id, { onDelete: "cascade" }),
  id: text("id").primaryKey(),
  itemId: skillId(),
  email: text("email").notNull(),
  role: text("role", { enum: ["read", "propose", "publish"] }).notNull(),
}, t => [
  uniqueIndex("skill_recipient").on(t.itemId, t.email),
  index("skill_grants_email_member_idx").on(t.email, t.memberId),
  index("skill_grants_member_idx").on(t.memberId),
])

export const skillProposals = sqliteTable("skill_proposals", {
  ...folder(),
  id: text("id").primaryKey(),
  itemId: skillId(),
  author: text("author").notNull(),
  authorship: text("authorship", { mode: "json" }).$type<Action>(),
  grantId: text("grant_id").references(() => skillGrants.id, { onDelete: "cascade" }),
}, t => [
  index("skill_proposals_item_idx").on(t.itemId),
  index("skill_proposals_grant_idx").on(t.grantId),
])

// One active link per skill, removed on revocation or when the skill is deleted.
export const skillLinks = sqliteTable("skill_links", {
  itemId: skillId().primaryKey(),
  id: text("id").notNull().unique(),
  version: integer("version").notNull(),
})

export const publicSkills = sqliteTable("public_skills", {
  itemId: skillId().primaryKey(),
  name: text("name").notNull().unique(),
  discovery: text("discovery", { mode: "json" }).$type<{ version: number; metadata: Omit<SkillIndexEntry, "name"> }>(),
  archive: blob("archive", { mode: "buffer" }).$type<Uint8Array<ArrayBuffer>>(),
  version: integer("version").notNull(),
}, t => [
  // Covers publicIndex without reading archive BLOB overflow pages.
  index("public_skills_discovery_idx").on(t.name, t.itemId, t.version, t.discovery),
])

// Keep both empty tables until the preceding Worker stops listing and revoking tokens.
export const skillTokens = sqliteTable("skill_tokens", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
  itemId: text("item_id").references(() => everyplaceItems.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: integer("created_at").notNull(),
}, t => [
  index("skill_tokens_workspace_idx").on(t.workspaceId),
  index("skill_tokens_item_idx").on(t.itemId),
])

export const organizationTokens = sqliteTable("organization_tokens", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  name: text("name").notNull(),
  itemIds: text("item_ids", { mode: "json" }).$type<string[]>(),
  createdAt: integer("created_at").notNull(),
}, t => [index("organization_tokens_workspace_idx").on(t.workspaceId)])

export const teleproxyReports = sqliteTable("teleproxy_reports", {
  machineId: text("machine_id").primaryKey().references(() => everyplaceMachines.id, { onDelete: "cascade" }),
  snapshot: text("snapshot").notNull(),
  updatedAt: integer("updated_at").notNull(),
  accounts: text("accounts", { mode: "json" }).notNull().$type<ProxyAccount[]>(),
  reset: text("reset", { mode: "json" }).$type<{
    id: string
    account: string
    requestedAt: number
    state: "queued" | "running" | "applied" | "not_applied" | "unconfirmed"
  }>(),
})

export const teleproxyReaders = sqliteTable("teleproxy_readers", {
  workspaceId: text("workspace_id").primaryKey().references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
})

export const teleproxyActions = sqliteTable("teleproxy_actions", {
  workspaceId: text("workspace_id").notNull().references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
  machineId: text("machine_id").notNull().references(() => everyplaceMachines.id, { onDelete: "cascade" }),
  repositoryId: text("repository_id").notNull(),
  repository: text("repository").notNull(),
  ownerId: text("owner_id").notNull(),
  workflow: text("workflow").notNull(),
  branch: text("branch").notNull(),
  lastRunId: text("last_run_id"),
  lastUsedAt: integer("last_used_at"),
}, table => [
  primaryKey({ columns: [table.workspaceId, table.repositoryId] }),
  index("teleproxy_actions_machine_idx").on(table.machineId),
])

export type WebhookSignature = { header: string; encoding: "hex" | "base64"; prefix: string; secret: string }
export type WebhookFilter = { path: string; equals?: string | number | boolean | (string | number | boolean)[]; not?: boolean }
export const webhookOutcomes = ["accepted", "duplicate", "filtered", "rejected_signature", "rate_limited", "disabled", "expired"] as const
export const webhookStates = ["queued", "claimed", "started", "finished", "failed"] as const

/**
 * An incoming HTTP request starts an agent session. Only the SHA-256 of the URL token is stored.
 * A row with a `schedule` is a scheduled task, not a webhook: it never answers on the public URL, its token hash
 * belongs to a random value nobody sees, and computers create its runs when they poll (see `server/utils/tasks.ts`).
 */
export const webhooks = sqliteTable("webhooks", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  signature: text("signature", { mode: "json" }).$type<WebhookSignature>(),
  prompt: text("prompt").notNull(),
  fields: text("fields", { mode: "json" }).$type<Record<string, string>>(),
  /** An empty provider, model or project is left to the computer that takes the run. */
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  options: text("options", { mode: "json" }).$type<Record<string, string>>().notNull(),
  project: text("project").notNull(),
  worktreeBase: text("worktree_base"),
  /** Null with `anyComputer` set means any paired computer. Null without it means the target computer was removed. */
  machineId: text("machine_id").references(() => everyplaceMachines.id, { onDelete: "set null" }),
  anyComputer: integer("any_computer", { mode: "boolean" }).notNull().default(false),
  filters: text("filters", { mode: "json" }).$type<WebhookFilter[]>().notNull(),
  replayKey: text("replay_key"),
  maxPerHour: integer("max_per_hour").notNull(),
  maxAgeSeconds: integer("max_age_seconds").notNull(),
  createdAt: integer("created_at").notNull(),
  schedule: text("schedule", { mode: "json" }).$type<TaskSchedule>(),
  /** The next slot of a task that is not paused. The slot's time is also the replay key of its run. */
  nextRunAt: integer("next_run_at"),
  /** Monotonic integer incremented on public field edits for zero-blob ETag checks; one value per webhook or task, overwritten in place. */
  rowVersion: integer("row_version").notNull().default(1),
}, t => [
  index("webhooks_workspace_idx").on(t.workspaceId),
  index("webhooks_machine_idx").on(t.machineId),
  index("webhooks_next_run_idx").on(t.nextRunAt).where(sql`${t.nextRunAt} IS NOT NULL`),
  // Covers scheduled task ETag checks without touching prompt/options/schedule blobs.
  index("webhooks_workspace_tasks_meta_idx").on(t.workspaceId, t.createdAt, t.id, t.rowVersion, t.machineId, t.enabled, t.nextRunAt).where(sql`${t.schedule} IS NOT NULL`),
  // Covers webhook ETag checks without touching prompt/filters/signature blobs.
  index("webhooks_workspace_hooks_meta_idx").on(t.workspaceId, t.createdAt, t.id, t.rowVersion, t.machineId, t.enabled).where(sql`${t.schedule} IS NULL`),
  // Covers enabled webhook/task dispatch checks and claim scans without touching prompt/filters overflow pages.
  index("webhooks_workspace_dispatch_idx").on(
    t.workspaceId,
    t.enabled,
    t.machineId,
    t.anyComputer,
    t.nextRunAt,
    t.id,
    t.provider,
    t.schedule,
    t.rowVersion,
    t.project,
    t.worktreeBase,
    t.options,
  ).where(sql`${t.enabled} = 1`),
])

/** One row per request. `state` follows an accepted delivery from queued to the session the computer started. */
export const webhookDeliveries = sqliteTable("webhook_deliveries", {
  id: text("id").primaryKey(),
  webhookId: text("webhook_id").notNull().references(() => webhooks.id, { onDelete: "cascade" }),
  at: integer("at").notNull(),
  outcome: text("outcome", { enum: webhookOutcomes }).notNull(),
  replayKey: text("replay_key"),
  /** What the agent gets as data: the chosen fields, or the whole body. Kept for accepted deliveries only. */
  payload: text("payload"),
  state: text("state", { enum: webhookStates }),
  machineId: text("machine_id").references(() => everyplaceMachines.id, { onDelete: "set null" }),
  claimedAt: integer("claimed_at"),
  finishedAt: integer("finished_at"),
  runner: text("runner", { enum: ["t3", "claude", "codex"] }),
  sessionId: text("session_id"),
  detail: text("detail"),
}, t => [
  index("webhook_deliveries_webhook_at_idx").on(t.webhookId, t.at),
  uniqueIndex("webhook_deliveries_replay_idx").on(t.webhookId, t.replayKey).where(sql`${t.outcome} = 'accepted' AND ${t.replayKey} IS NOT NULL`),
  // Covers waiting-delivery lease checks and keeps queued claim scans ordered by `at` without touching payload overflow pages.
  index("webhook_deliveries_webhook_pending_idx").on(t.webhookId, t.state, t.at, t.claimedAt).where(sql`${t.state} IN ('queued', 'claimed')`),
  // Supports ON DELETE SET NULL on machines without scanning webhook_deliveries.
  index("webhook_deliveries_machine_idx").on(t.machineId).where(sql`${t.machineId} IS NOT NULL`),
])

/** One tool of a connected service. `hash` stands for everything its service said about it. */
export interface ServiceTool {
  name: string
  description: string
  /** The service says that it only reads. */
  reads: boolean
  hash: string
  /** Set on a refreshed definition until the person decides. Replaced with the service catalog. */
  pendingReview?: boolean
  /** The person lets their assistants use it without asking. Only for a tool that reads. */
  allowed?: boolean
}

/**
 * An online service that one person connected. It says where the service is and never holds a key: keys stay sealed in
 * the connections store, under the same person and `id`. A row stays until the person disconnects the service or their
 * account is deleted, and a person has at most 50. `tools` is what the service offered when they connected it, at most
 * 300 tools with 200 characters of description each, and is empty until they finish signing in.
 */
export const services = sqliteTable("services", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  url: text("url").notNull(),
  tools: text("tools", { mode: "json" }).$type<ServiceTool[]>(),
  createdAt: integer("created_at").notNull(),
}, t => [index("services_user_idx").on(t.userId, t.createdAt)])
