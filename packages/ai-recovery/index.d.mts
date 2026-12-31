export const poolResumeMessage: string
export type Cause = "stopped" | "other" | "quota" | "memory" | "provider_outage" | "restart" | "transient"
export const DEAD: readonly string[]
export const REVIEW_ATTEMPTS: number
export function classify(input: { status: string; failure?: { class: string; code?: string | null } | null; stopped?: boolean }): Cause
export function failedToStart(result: { status: number | null; error?: Error }): boolean
export function mayUsePool(run: string, snoozedUntil: string | null, recovery?: {
  runId: string; autoResume: boolean; snooze?: boolean; resetAt?: string
} | null): boolean
export function leaveAlone(view: {
  threadId: string; latestRunId: string; status: string; activeRunId: string | null
  archived: boolean; settled: boolean; parentThreadId: string | null; pendingRequestCount: number
  snoozedUntil: string | null; snoozed: boolean
} | null | undefined, thread: string, run: string, allowedSnooze?: string | null): string | null
export type Wake = { kind: "memory" | "none" } | { kind: "rest"; until: number }
  | { kind: "breaker" | "capacity"; provider: string } | { kind: "t3"; resetAt?: string }
export function planRecovery(input: {
  cause: Cause; provider: string; now: number; diedAt: number
  armed?: { resetAt?: string } | null; breakerOpen?: boolean; review?: boolean
  reviewAttempts?: number; afterIcu?: boolean; deaths?: number
}): { state: "ignored" | "observation" | "icu" | "review"; wake: Wake | null; nextAt: number | null }
export function probeWait(probes: number): number
export function memoryReady(now: number, diedAt: number, lowSince: number | undefined, lastRelease: number): boolean
interface Window { left?: number; renews?: number | null }
export function poolCapacity(accounts: readonly {
  state: string; session?: Window; week?: Window; retriesAt?: number
}[], now: number): { available: boolean; resetAt?: number }
