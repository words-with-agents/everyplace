#!/usr/bin/env node
import { failedToStart, leaveAlone, mayUsePool, poolResumeMessage as resume } from "@everyplace/ai-recovery"
import { openQuotaClaims } from "@everyplace/ai-recovery/claims"
import { spawnSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const home = process.env.T3CODE_HOME || join(homedir(), ".t3")
const primary = process.env.TELEPROXY_T3_SSH
const claudePool = process.env.TELEPROXY_CLAUDE_POOL_DIR || process.env.TELEPROXY_POOL_DIR

// Start with the index of recently updated, open threads. A message already
// queued before the limit belongs to the next turn and stays in the queue.
const failures = `
  SELECT t.thread_id AS threadId, r.run_id AS runId, r.completed_at AS failedAt,
    json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS sessionId,
    json_extract(t.payload_json, '$.modelSelection.model') AS model,
    json_extract(t.payload_json, '$.modelSelection.instanceId') AS instance,
    json_extract(t.payload_json, '$.snoozedUntil') AS snoozedUntil,
    json_extract(t.payload_json, '$.limitRecovery') AS recovery
  FROM orchestration_v2_projection_threads t
  CROSS JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id
  JOIN orchestration_v2_projection_provider_threads p ON p.provider_thread_id = r.provider_thread_id AND p.thread_id = t.thread_id
  WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND t.updated_at >= ?1
    AND r.status = 'failed' AND r.completed_at BETWEEN ?1 AND ?2
    AND r.provider_thread_id = t.active_provider_thread_id
    AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL
    AND json_extract(t.payload_json, '$.modelSelection.instanceId') IN ('codex', 'claudeAgent')
    AND json_extract(t.payload_json, '$.modelSelection') = json_extract(r.payload_json, '$.modelSelection')
    AND EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items e
      WHERE e.thread_id = t.thread_id AND e.run_id = r.run_id AND e.provider_thread_id = p.provider_thread_id
        AND e.type = 'error' AND e.status = 'failed'
        AND json_extract(e.payload_json, '$.failure.class') = 'usage_limit'
        AND json_extract(e.payload_json, '$.failure.code') =
          CASE json_extract(t.payload_json, '$.modelSelection.instanceId') WHEN 'codex' THEN 'usageLimitExceeded' ELSE 'api_error_429' END)
    AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items s
      WHERE s.thread_id = t.thread_id AND s.run_id = r.run_id AND s.type = 'run_interrupt_request')
    AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs n
      WHERE n.thread_id = t.thread_id AND n.ordinal > r.ordinal
        AND (n.status != 'queued' OR n.requested_at >= r.completed_at))`

// T3 indexes threads by (project_id, updated_at), so the recent ones are a seek per project.
const SEEKABLE = `
  SELECT 1 FROM pragma_index_list('orchestration_v2_projection_threads') i
  WHERE i.partial = 0 AND (SELECT wr FROM pragma_table_list('orchestration_v2_projection_threads')) = 0
    AND (SELECT name FROM pragma_index_info(i.name) WHERE seqno = 0) = 'project_id'
    AND (SELECT name FROM pragma_index_info(i.name) WHERE seqno = 1) = 'updated_at'`

export function failuresQuery(t3: DatabaseSync) {
  if (!t3.prepare(SEEKABLE).get()) return failures
  return `
  WITH RECURSIVE project(id) AS (
    SELECT min(project_id) FROM orchestration_v2_projection_threads
    UNION ALL
    SELECT (SELECT min(project_id) FROM orchestration_v2_projection_threads WHERE project_id > project.id)
    FROM project WHERE project.id IS NOT NULL),
  hit(id) AS (
    SELECT t.rowid FROM project JOIN orchestration_v2_projection_threads t ON t.project_id = project.id AND t.updated_at >= ?1
    UNION SELECT rowid FROM orchestration_v2_projection_threads WHERE project_id IS NULL AND updated_at >= ?1)
  ${failures}
    AND t.rowid IN (SELECT id FROM hit)`
}

function command(bin: string, args: string[], input?: string, env = process.env) {
  const result = spawnSync(bin, args, { input, env, encoding: "utf8", timeout: 15_000 })
  if (result.status !== 0) {
    console.error(`Could not run ${bin} for T3 recovery`)
    return
  }
  try {
    return JSON.parse(result.stdout)
  } catch {
    console.error(`Invalid response from ${bin} for T3 recovery`)
    return
  }
}

function recover(t3: DatabaseSync) {
  t3.exec("PRAGMA busy_timeout = 5000")
  const since = new Date(Date.now() - 15 * 60_000).toISOString()
  const until = new Date(Date.now() - 10_000).toISOString()
  const window = { 1: since, 2: until }
  const rows = t3.prepare(failuresQuery(t3) + " ORDER BY r.completed_at").all(window)
  if (!rows.length) return { attempts: 0, sent: 0 }
  const claims = openQuotaClaims(home)
  try {
    const latest = t3.prepare(failures + " AND t.thread_id = ?3 AND r.run_id = ?4")
    let attempts = 0
    let sent = 0
    for (const { threadId, runId, sessionId, failedAt, model, instance, snoozedUntil, recovery } of rows) {
      if (typeof threadId !== "string" || typeof runId !== "string" || (snoozedUntil !== null && typeof snoozedUntil !== "string")
        || typeof sessionId !== "string" || !sessionId
        || typeof model !== "string" || claims.held(threadId)) continue
      const claude = instance === "claudeAgent"
      // Claude sessions live with the profiles on this computer, so another host cannot vouch for them.
      if (claude ? primary : !/^gpt-[\d.]+-astra$/.test(model)) continue
      const wake = recovery && JSON.parse(String(recovery))
      if (!mayUsePool(runId, snoozedUntil, wake)) continue
      const current = () => {
        const thread = command("t3", ["thread", "show", "--json", "--messages", "1", "--base-dir", home, threadId])?.thread
        return leaveAlone(thread, threadId, runId, snoozedUntil) === null
          && thread.status === "failed" && thread.providerInstanceId === instance && thread.model === model
      }
      if (!current()) continue
      const input = JSON.stringify({ sessionId, failedAt, model }) + "\n"
      const result = primary
        ? command("ssh", ["-o", "BatchMode=yes", "--", primary, ".local/bin/everyplace-recover-codex"], input)
        : claude
          ? command("teleproxy-pilot", ["recover-claude"], input, { ...process.env, TELEPROXY_POOL_DIR: claudePool })
          : command("teleproxy-pilot", ["recover-codex"], input)
      if (result?.ready !== true) continue
      const eligible = () => {
        const checked = latest.get({ ...window, 3: threadId, 4: runId })
        return checked?.sessionId === sessionId && checked.snoozedUntil === snoozedUntil && checked.recovery === recovery
      }
      // The CLI lookup can take seconds and does not report auto-resume permission.
      if (!eligible() || !current() || !eligible()) continue

      // A timeout can mean T3 accepted the message. Commit before dispatch and
      // retain the claim even when the response is lost.
      if (!claims.claim(runId, threadId)) continue
      const send = spawnSync("t3", ["thread", "send", "--base-dir", home, threadId, resume], { timeout: 30_000, stdio: "ignore" })
      if (send.status === 0) sent++
      else if (failedToStart(send)) claims.release(runId)
      if (++attempts === 3) break
    }
    return { attempts, sent }
  } finally {
    claims.close()
  }
}

function isCli() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    const resolved = realpathSync(entry)
    return resolved === import.meta.filename || basename(resolved) === "teleproxy-t3-recover.mjs"
  } catch {
    return false
  }
}

if (isCli()) {
  const t3 = new DatabaseSync(join(home, "userdata", "statev2.sqlite"), { readOnly: true })
  try {
    console.log(JSON.stringify(recover(t3)))
  } finally {
    t3.close()
  }
}
