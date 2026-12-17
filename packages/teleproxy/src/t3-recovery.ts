#!/usr/bin/env node
import { failedToStart, leaveAlone, mayUsePool } from "@everyplace/ai-recovery"
import { openQuotaClaims } from "@everyplace/ai-recovery/claims"
import { spawnSync } from "node:child_process"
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

function recover(t3: DatabaseSync, claims: ReturnType<typeof openQuotaClaims>) {
  t3.exec("PRAGMA busy_timeout = 5000")
  const since = new Date(Date.now() - 15 * 60_000).toISOString()
  const until = new Date(Date.now() - 10_000).toISOString()
  const window = { 1: since, 2: until }
  const rows = t3.prepare(failures + " ORDER BY r.completed_at").all(window)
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
}

const t3 = new DatabaseSync(join(home, "userdata", "statev2.sqlite"), { readOnly: true })
const claims = openQuotaClaims(home)
try {
  console.log(JSON.stringify(recover(t3, claims)))
} finally {
  claims.close()
  t3.close()
}
