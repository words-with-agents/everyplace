import { execFile, spawnSync } from "node:child_process"
import { classify, DEAD, failedToStart } from "./recovery-policy.mjs"
import { readLatestRuns } from "./t3-threads.mjs"

export { hasT3, readT3, showThread, showThreadLater, t3Home } from "./t3-threads.mjs"

export { classify, DEAD, leaveAlone } from "./recovery-policy.mjs"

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

/** Sends one message. A timeout may still have reached T3, so it counts as sent. */
export function sendMessage({ t3, dir, thread, text }) {
  const out = spawnSync(t3, ["thread", "send", "--base-dir", dir, thread, text], { encoding: "utf8", timeout: 30_000 })
  if (out.status === 0) return { ok: true }
  if (out.error?.code === "ETIMEDOUT") return { ok: false, timedOut: true }
  if (!failedToStart(out)) return { ok: false, uncertain: true }
  return { ok: false, error: out.error.message.trim().slice(0, 200) }
}

/** `sendMessage` without blocking the event loop, for a caller that serves others while T3 answers. */
export function sendMessageLater({ t3, dir, thread, text }) {
  return new Promise(done => execFile(t3, ["thread", "send", "--base-dir", dir, thread, text], { encoding: "utf8", timeout: 30_000 }, (error) => {
    if (!error) return done({ ok: true })
    if (error.killed) return done({ ok: false, timedOut: true })
    if (!failedToStart({ status: null, error })) return done({ ok: false, uncertain: true })
    done({ ok: false, error: error.message.trim().slice(0, 200) })
  }))
}
