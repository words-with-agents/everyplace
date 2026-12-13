import type { Inventory } from "../../../shared/connection-inventory.ts"
import type { UsageBody } from "../../utils/everyplace-schemas.ts"
import type { InferOutput } from "valibot"
import { user } from "./auth.ts"
import { type AnySQLiteColumn, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"

/** A workspace belongs to one user. `revision` goes up on every item change, so a machine knows when to fetch. */
export const everyplaceWorkspaces = sqliteTable(
  "loadout_workspaces",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    primaryMachineId: text("primary_machine_id").references((): AnySQLiteColumn => everyplaceMachines.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    revision: integer("revision").notNull().default(0),
    agentAccess: text("agent_access", { enum: ["off", "read", "publish"] }).notNull().default("off"),
    agentUsageAccess: integer("agent_usage_access", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [uniqueIndex("loadout_workspaces_user_name_idx").on(table.userId, table.name)],
)

export const connectionInventory = sqliteTable("connection_inventory", {
  workspaceId: text("workspace_id").primaryKey().references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  apps: text("apps", { mode: "json" }).$type<Inventory["apps"]>().notNull(),
})

/** Skills, connections, scripts and instructions. `version` goes up on each edit; a stale edit gets a 409. */
export const everyplaceItems = sqliteTable(
  "loadout_items",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["skill", "connection", "script", "instruction"] }).notNull(),
    name: text("name").notNull(),
    body: text("body").notNull(),
    source: text("source").notNull().default(""),
    version: integer("version").notNull().default(1),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [uniqueIndex("loadout_items_name_idx").on(table.workspaceId, table.kind, table.name)],
)

/** A paired computer. Only the SHA-256 of its token is stored. `revision` is -1 until it applies one. */
export const everyplaceMachines = sqliteTable(
  "loadout_machines",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    lastSeen: integer("last_seen").notNull(),
    revision: integer("revision").notNull().default(-1),
    skillTargets: integer("skill_targets", { mode: "boolean" }).notNull().default(false),
    conflict: integer("conflict", { mode: "boolean" }).notNull().default(false),
    diskFree: integer("disk_free"),
    memoryFree: integer("memory_free"),
    doctor: text("doctor", { mode: "json" }).$type<{
      id: string
      requestedAt: number
      result?: { completedAt: number; changed: number | null }
    }>(),
    discoveryId: text("discovery_id"),
    tailscale: text("tailscale", { mode: "json" }).$type<{
      checkedAt: number
      peers: { id: string; name: string; online: boolean }[] | null
    }>(),
    jobs: text("jobs").notNull().default("[]"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("loadout_machines_workspace_idx").on(table.workspaceId)],
)

/** One-use pairing codes, stored as SHA-256. `usedAt` is set by the one request that claims it. */
export const everyplacePairings = sqliteTable(
  "loadout_pairings",
  {
    codeHash: text("code_hash").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at").notNull(),
    usedAt: integer("used_at"),
  },
  (table) => [index("loadout_pairings_workspace_idx").on(table.workspaceId)],
)

export const everyplaceUsage = sqliteTable(
  "loadout_usage",
  {
    machineId: text("machine_id")
      .notNull()
      .references(() => everyplaceMachines.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    updatedAt: integer("updated_at").notNull(),
    rows: text("rows", { mode: "json" }).notNull().$type<InferOutput<typeof UsageBody>["rows"]>(),
  },
  (table) => [primaryKey({ columns: [table.machineId, table.day] }), index("loadout_usage_day_idx").on(table.day)],
)

export const consoleLinks = sqliteTable("console_links", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().unique().references(() => user.id, { onDelete: "cascade" }),
  userEmail: text("user_email").notNull(),
  consoleEmail: text("console_email").notNull(),
  consoleId: text("console_id").unique(),
  expiresAt: integer("expires_at").notNull(),
})

/** Skills go to both agent folders unless the owner turns a destination off. */
export const skillExclusions = sqliteTable(
  "skill_exclusions",
  {
    machineId: text("machine_id").notNull().references(() => everyplaceMachines.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull().references(() => everyplaceItems.id, { onDelete: "cascade" }),
    agent: text("agent", { enum: ["codex", "claude"] }).notNull(),
  },
  table => [primaryKey({ columns: [table.machineId, table.itemId, table.agent] })],
)
