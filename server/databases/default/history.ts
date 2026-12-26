import { sql } from "drizzle-orm"
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { everyplaceWorkspaces } from "./everyplace.ts"

/**
 * Everything that happened in a workspace, kept until its owner removes it. `type` and `v` name the shape of `data`
 * in shared/history/types.ts. `subject` and `machine_id` carry no foreign key, so an event outlives what it names.
 */
export const history = sqliteTable(
  "history",
  {
    // A ULID: sorts by time and serves as the page cursor.
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
    at: integer("at").notNull(),
    type: text("type").notNull(),
    v: integer("v").notNull().default(1),
    subject: text("subject"),
    label: text("label"),
    actor: text("actor").notNull(),
    machineId: text("machine_id"),
    data: text("data", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    bytes: integer("bytes").notNull(),
  },
  (table) => [
    index("history_workspace_idx").on(table.workspaceId, table.id),
    index("history_subject_idx").on(table.workspaceId, table.subject, table.id),
    index("history_type_idx").on(table.workspaceId, table.type, table.id),
    // Seeks per-computer history pages without scanning the whole workspace.
    index("history_workspace_machine_idx").on(table.workspaceId, table.machineId, table.id).where(sql`${table.machineId} IS NOT NULL`),
    // Seeks actor-kind filters (`owner`, `agent`, `machine`, `system`) by the prefix before `:`.
    index("history_workspace_actor_kind_idx").on(
      table.workspaceId,
      sql`(CASE WHEN instr("actor", ':') > 0 THEN substr("actor", 1, instr("actor", ':') - 1) ELSE "actor" END)`,
      table.id,
    ),
  ],
)

/** The running size of a workspace's history, written in the same batch as each row, for its quota. */
export const historyUsage = sqliteTable("history_usage", {
  workspaceId: text("workspace_id").primaryKey().references(() => everyplaceWorkspaces.id, { onDelete: "cascade" }),
  bytes: integer("bytes").notNull().default(0),
  rows: integer("rows").notNull().default(0),
})
