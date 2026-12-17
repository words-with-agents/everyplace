#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { chmodSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const home = process.env.T3CODE_HOME || join(homedir(), ".t3")
const primary = process.env.TELEPROXY_T3_SSH
const claudePool = process.env.TELEPROXY_CLAUDE_POOL_DIR || process.env.TELEPROXY_POOL_DIR
const resume = "Your last turn stopped at a usage limit. Continue the same task from the saved context. Check what already ran and what is still running before acting. Do not repeat completed actions. Keep the original instructions and permissions."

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

function recover(t3: DatabaseSync, claims: DatabaseSync) {
  t3.exec("PRAGMA busy_timeout = 5000")
  const since = new Date(Date.now() - 15 * 60_000).toISOString()
  const until = new Date(Date.now() - 10_000).toISOString()
  const window = { 1: since, 2: until }
  const rows = t3.prepare(failures + " ORDER BY r.completed_at").all(window)
  const latest = t3.prepare(failures + " AND t.thread_id = ?3 AND r.run_id = ?4")
  claims.exec("PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS attempts (thread TEXT PRIMARY KEY, run TEXT UNIQUE, at TEXT)")
  claims.prepare("DELETE FROM attempts WHERE at < ?").run(since)
  const attempted = claims.prepare("SELECT 1 FROM attempts WHERE thread = ?")
  const claim = claims.prepare("INSERT OR IGNORE INTO attempts VALUES (?, ?, ?)")
  let attempts = 0
  let sent = 0
  for (const { threadId, runId, sessionId, failedAt, model, instance, snoozedUntil, recovery } of rows) {
    if (typeof threadId !== "string" || typeof sessionId !== "string" || !sessionId
      || typeof model !== "string" || attempted.get(threadId)) continue
    const claude = instance === "claudeAgent"
    // Claude sessions live with the profiles on this computer, so another host cannot vouch for them.
    if (claude ? primary : !/^gpt-[\d.]+-astra$/.test(model)) continue
    const wake = recovery && JSON.parse(String(recovery))
    if (wake && (wake.runId !== runId || wake.autoResume !== true)) continue
    if (snoozedUntil && (!wake?.snooze || wake.resetAt !== snoozedUntil)) continue
    const current = () => {
      const thread = command("t3", ["thread", "show", "--json", "--messages", "1", "--base-dir", home, threadId])?.thread
      return thread?.threadId === threadId && thread.latestRunId === runId && thread.status === "failed"
        && thread.activeRunId === null && thread.providerInstanceId === instance && thread.model === model
        && thread.pendingRequestCount === 0 && thread.parentThreadId === null && thread.archived === false && thread.settled === false
        && thread.snoozedUntil === snoozedUntil && thread.snoozed === !!snoozedUntil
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
    if (!claim.run(threadId, runId, new Date().toISOString()).changes) continue
    const send = spawnSync("t3", ["thread", "send", "--base-dir", home, threadId, resume], { timeout: 30_000, stdio: "ignore" })
    if (send.status === 0) sent++
    if (++attempts === 3) break
  }
  return { attempts, sent }
}

const t3 = new DatabaseSync(join(home, "userdata", "statev2.sqlite"), { readOnly: true })
const file = join(home, "everyplace-recovery.sqlite")
const claims = new DatabaseSync(file)
try {
  chmodSync(file, 0o600)
  console.log(JSON.stringify(recover(t3, claims)))
} finally {
  claims.close()
  t3.close()
}
