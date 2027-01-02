import type { DatabaseSync } from "node:sqlite"

export function openLocalStore(file: string, options?: { wal?: boolean; busyMs?: number }): DatabaseSync

export type Budget = { table: string; column?: string; before?: number | string; keep?: number; where?: string }

export function maintain(db: DatabaseSync, options?: { name?: string; budgets?: Budget[]; now?: number; every?: number; batch?: number; beforeCheckpoint?: () => boolean | void }): boolean

export function compactDaily(db: DatabaseSync, options: { source: string; target: string; keys?: string[]; value?: string; ts?: string; before: number }): void
