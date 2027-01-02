import { execFile, spawnSync } from "node:child_process"
import { classify, DEAD, failedToStart } from "./recovery-policy.mjs"
import { hasT3, readLatestRuns, readT3 } from "./t3-threads.mjs"

export { hasT3, readT3, showThread, showThreadLater, t3Home, t3ProjectNames, t3ProjectNamesSnapshot, t3Projects } from "./t3-threads.mjs"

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

/**
 * The provider and model to start a thread in a project (id or folder) with, as `t3 thread start` takes
 * them: the model of the project's newest thread. Null when the project has a default model of its own,
 * or when there is nothing to go by.
 */
export function t3StartModel(dir, project) {
  if (!hasT3(dir)) return null
  const [found] = readT3(dir, "SELECT project_id AS id, default_model_selection_json AS model FROM projection_projects WHERE deleted_at IS NULL AND (project_id = ? OR workspace_root = ?)", project, project)
  if (!found || found.model) return null
  const [newest] = readT3(dir, `SELECT json_extract(payload_json, '$.modelSelection.instanceId') AS provider, json_extract(payload_json, '$.modelSelection.model') AS model
    FROM orchestration_v2_projection_threads WHERE project_id = ? AND deleted_at IS NULL AND model IS NOT NULL ORDER BY created_at DESC LIMIT 1`, found.id)
  return newest?.provider && newest.model ? { provider: newest.provider, model: newest.model } : null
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
