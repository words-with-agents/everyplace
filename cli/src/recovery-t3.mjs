import { spawnSync } from "node:child_process"
import { readLatestRuns } from "./t3-threads.mjs"

export { hasT3, readT3, showThread, t3Home, t3Projects } from "./t3-threads.mjs"

export const DEAD = ["failed", "interrupted", "cancelled"]

// T3 states the failure itself: a class, a code and sometimes the reset time.
const OUTAGE_CODES = /^(httpConnectionFailed|api_error_5\d\d)$/

/**
 * Why a run ended.
 *   quota           a usage limit, with or without a reset time
 *   provider_outage the provider or its proxy did not answer; the thread did nothing wrong
 *   memory          the agent process was killed
 *   restart         T3 closed the run when it restarted
 *   transient       a dropped stream or an unknown event failure
 *   stopped         someone asked it to stop
 *   other           anything a retry will not fix
 */
export function classify({ status, failure, stopped }) {
  if (stopped) return "stopped"
  if (!failure) return status === "failed" ? "other" : "restart"
  switch (failure.class) {
    case "usage_limit": return "quota"
    case "transport_error": return ["process_killed_by_signal", "oom_kill"].includes(failure.code) ? "memory" : "transient"
    case "provider_error": return !failure.code || OUTAGE_CODES.test(failure.code) ? "provider_outage" : "other"
    case "unknown": return "transient"
    default: return "other"
  }
}

export function latestRuns(dir, since, tracked = []) {
  return readLatestRuns(dir, since, tracked).map(({ failure: parsed, stopped, limitRecovery: recovery, ...row }) => {
    const dead = DEAD.includes(row.status) && !(row.status === "cancelled" && !row.startedAt) // a queued turn that never ran
    return {
      ...row, dead,
      cause: dead ? classify({ status: row.status, failure: parsed, stopped }) : null,
      // T3 arms its own resume for a usage limit with a reset time, and no one else may touch that thread.
      armed: dead && (!!parsed?.resetAt || recovery?.runId === row.run) ? { resetAt: parsed?.resetAt ?? recovery?.resetAt } : null,
      detail: dead && parsed ? { class: parsed.class, code: parsed.code } : null,
    }
  })
}

/** Why a live thread must be left alone, or null when it can take a message about this dead run. */
export function leaveAlone(view, thread, run) {
  if (view?.threadId !== thread) return "T3 could not show the thread"
  if (view.latestRunId !== run || view.activeRunId) return "moved on: a newer run exists"
  if (!DEAD.includes(view.status)) return "moved on: it is no longer dead"
  if (view.archived || view.settled) return "settled or archived"
  if (view.parentThreadId) return "a delegate: its parent decides"
  if (view.pendingRequestCount) return "waiting for an answer from you"
  if (view.snoozedUntil) return "snoozed by hand"
  return null
}

/** Sends one message. A timeout may still have reached T3, so it counts as sent. */
export function sendMessage({ t3, dir, thread, text }) {
  const out = spawnSync(t3, ["thread", "send", "--base-dir", dir, thread, text], { encoding: "utf8", timeout: 30_000 })
  return { ok: out.status === 0, timedOut: out.error?.code === "ETIMEDOUT", error: out.status === 0 ? undefined : (out.stderr || out.error?.message || "").trim().slice(0, 200) }
}
