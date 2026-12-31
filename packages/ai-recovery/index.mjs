const MIN = 60_000
const OBSERVE_WAIT = [90_000, 5 * MIN]
const PROBE_WAIT = [3, 6, 12, 24, 30]
export const REVIEW_ATTEMPTS = 3
export const poolResumeMessage = "Your last turn stopped at a usage limit. Continue the same task from the saved context. Check what already ran and what is still running before acting. Do not repeat completed actions. Keep the original instructions and permissions."
export const DEAD = Object.freeze(["failed", "interrupted", "cancelled"])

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

/** Once the CLI starts, a lost response and a rejected message can look identical. */
export function failedToStart(result) {
  return result.status === null && ["ENOENT", "EACCES", "EAGAIN"].includes(result.error?.code)
}

/** Only an explicitly armed automatic snooze can be interrupted for a pool retry. */
export function mayUsePool(run, snoozedUntil, recovery) {
  if (recovery && (recovery.runId !== run || recovery.autoResume !== true)) return false
  return !snoozedUntil || (recovery?.snooze === true && recovery.resetAt === snoozedUntil)
}

/** Recheck the live snapshot before dispatch. A missing approval count never grants permission. */
export function leaveAlone(view, thread, run, allowedSnooze = null) {
  if (!view || view.threadId !== thread) return "T3 could not show the thread"
  if (view.latestRunId !== run || view.activeRunId !== null) return "moved on: a newer run exists"
  if (!DEAD.includes(view.status)) return "moved on: it is no longer dead"
  if (view.archived !== false || view.settled !== false) return "settled or archived"
  if (view.parentThreadId !== null) return "a delegate: its parent decides"
  if (view.pendingRequestCount !== 0) return "waiting for an answer from you"
  if (view.snoozedUntil !== allowedSnooze || view.snoozed !== Boolean(allowedSnooze)) return "snoozed by hand"
  return null
}

/** A decision has a due time, a condition to wait for, or neither when the run must be left alone. */
export function planRecovery({ cause, provider, armed, breakerOpen, review, reviewAttempts = 0, afterIcu, deaths = 1, now, diedAt }) {
  const wait = wake => ({ state: "icu", wake, nextAt: null })
  if (!["quota", "provider_outage", "restart", "memory", "transient"].includes(cause))
    return { state: "ignored", wake: null, nextAt: null }
  if (cause === "quota" && armed) return wait({ kind: "t3", resetAt: armed.resetAt })
  if (cause === "provider_outage" && breakerOpen) return wait({ kind: "breaker", provider })
  if (review || afterIcu) {
    if (reviewAttempts >= REVIEW_ATTEMPTS) return { state: "review", wake: { kind: "none" }, nextAt: null }
    return { state: "review", wake: null, nextAt: diedAt + 24 * 60 * MIN }
  }
  if (cause === "quota") return wait({ kind: "capacity", provider })
  if (cause === "memory") return wait({ kind: "memory" })
  if (deaths > OBSERVE_WAIT.length) return wait({ kind: "rest", until: now + 30 * MIN })
  return { state: "observation", wake: null, nextAt: diedAt + OBSERVE_WAIT[deaths - 1] }
}

export const probeWait = probes => PROBE_WAIT[Math.min(probes, PROBE_WAIT.length - 1)] * MIN

export function memoryReady(now, diedAt, lowSince, lastRelease) {
  return lowSince != null && now - Math.max(lowSince, diedAt) >= 10 * MIN && now - lastRelease >= 2 * MIN
}

const exhausted = (window, now) => window && window.left !== undefined && window.left <= 0 && !(window.renews && window.renews <= now)

// A signed-out or paused account needs a person, so its windows say nothing about when work can go on.
const waiting = account => account.state !== "signin" && account.state !== "paused"

export function poolCapacity(accounts, now) {
  const open = accounts.filter(a => a.state === "ready" && !exhausted(a.session, now) && !exhausted(a.week, now))
  // An account is back when its last wait ends.
  const resets = accounts.filter(waiting).map(a =>
    Math.max(a.retriesAt ?? 0, ...[a.session, a.week].filter(w => exhausted(w, now)).map(w => w.renews ?? Infinity))).filter(t => Number.isFinite(t) && t > now)
  return { available: open.length > 0, resetAt: resets.length ? Math.min(...resets) : undefined }
}
