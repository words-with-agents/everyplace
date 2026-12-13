import { execFile } from "node:child_process"
import { createHmac, randomUUID } from "node:crypto"
import { isAbsolute } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

const label = /^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,47}$/u
const millis = seconds => seconds == null ? null : Math.round(seconds * 1000)
const quota = (left, reset) => left == null ? null : { left, renews: millis(reset) }

export function quotaReport(summary, key, allowResets) {
  const resets = new Map()
  function account(row, provider) {
    const id = createHmac("sha256", key).update(provider + "\0" + row.id).digest("hex").slice(0, 32)
    const alias = provider === "codex" && row.name && label.test(row.name) ? row.name : null
    const name = alias || (row.apiKey ? "API " : "Acct ") + id.slice(0, 5)
    const state = row.disabled ? "paused" : row.error?.includes("Sign in") ? "signin"
      : row.error || row.unavailable ? "unavailable" : row.apiKey ? "metered" : !row.name ? "untracked" : "ready"
    if (allowResets && provider === "codex" && row.eligible && row.revision && !summary.pending)
      resets.set(id, { account: row.id, revision: row.revision })
    return {
      id, name, provider, state, checkedAt: millis(row.checkedAt ?? summary.updated),
      session: quota(row.sessionRemaining, row.sessionReset),
      week: quota(row.remaining, row.weeklyReset),
      models: (row.modelQuotas ?? []).filter(m => m.remaining != null && label.test(m.name))
        .map(m => ({ name: m.name, ...quota(m.remaining, m.reset) })),
      credits: row.available ?? null, eligible: resets.has(id),
      activity: (row.recentRequests ?? []).map(({ time, success, failed }) => ({ time, success, failed })),
    }
  }
  const accounts = [
    ...summary.accounts.map(row => account(row, "codex")),
    ...summary.claude.map(row => account(row, "claude")),
    ...(summary.activity ?? []).map(row => account(row, row.provider)),
  ]
  return { report: { snapshot: randomUUID(), accounts }, resets }
}

function pool(file, reset) {
  return new Promise((resolve, reject) => {
    const child = execFile("python3", [file, reset ? "reset" : "summary"], { timeout: 120_000 }, (error, stdout) => {
      if (error) return reject(new Error("Check Quota Bar on the primary server."))
      try {
        resolve(JSON.parse(stdout))
      } catch {
        reject(new Error("Quota Bar returned an unreadable report."))
      }
    })
    child.stdin.end(reset ? JSON.stringify(reset) : "")
  })
}

export async function shareQuotas({ file, config, watch, allowResets, post, log }) {
  if (!file || !isAbsolute(file)) throw new Error("Set EVERYPLACE_QUOTA_BAR to the absolute path of Quota Bar’s pool.py.")
  if (allowResets && !watch) throw new Error("Use --watch with --allow-resets.")
  const send = body => post(config.server, "/api/device/teleproxy", body, config.token, "error")
  do {
    const { report, resets } = quotaReport(await pool(file), config.token, allowResets)
    await send({ action: "report", ...report })
    log(`Shared ${report.accounts.length} Teleproxy accounts.`)
    if (!watch) return 0
    let refreshAt = Date.now() + 300_000
    while (resets.size && Date.now() < refreshAt) {
      await sleep(10_000)
      const { reset } = await send({ action: "claim", snapshot: report.snapshot })
      if (!reset) continue
      const preview = resets.get(reset.account)
      if (!preview) throw new Error("Reset unavailable. Review a new report.")
      let result
      try {
        result = await pool(file, { ...preview, requestID: reset.id })
      } catch (error) {
        await send({ action: "finish", request: reset.id, report: null })
        throw error
      }
      const updated = quotaReport(result.snapshot, config.token, false)
      await send({ action: "finish", request: reset.id, report: updated.report })
      log("One reset applied.")
      refreshAt = Date.now() + 300_000
      break
    }
    await sleep(Math.max(0, refreshAt - Date.now()))
  } while (watch)
}
