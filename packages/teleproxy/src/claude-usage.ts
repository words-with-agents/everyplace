import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync } from "node:fs"
import { isPrivateDirectory } from "./accounts.ts"
import { fallbackModels } from "./claude-fallback.ts"
import { activeQuotaWindow, claudeEnvironment, quota, replaceFile, snapshot } from "./claude-launch.mjs"
import { claudeProfiles, type ClaudeProfile } from "./claude.ts"
import { pollCooldowns, claudeIdle, reconcileClaudeCooldowns } from "./claude-rotation.ts"
import { parseLimits, remaining, type Window } from "./routing.ts"
import type { Pool } from "./pool.ts"

const interval = 15 * 60_000
const maxConcurrency = 3
const flags = ["-p", "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--disable-slash-commands", "--setting-sources", ""]

function currentProfile(profile: ClaudeProfile, now: number) {
  if (!isPrivateDirectory(profile.home)) return
  const file = lstatSync(profile.executable, { throwIfNoEntry: false })
  if (!file?.isFile()) return
  const registration = createHash("sha256").update(JSON.stringify([profile.name, file.ino, file.birthtimeMs])).digest("hex")
  if (registration !== profile.registration) return
  const { models, ...limits } = quota(profile.home, now)
  return {
    name: profile.name, home: profile.home, executable: profile.executable, registration,
    ...limits, models: new Map<string, Window>(Object.entries(models ?? {})),
  }
}

function claude(profile: ClaudeProfile, args: string[], input: string) {
  // On macOS Claude Code finds its sign-in in the Keychain by user name, and without USER it reports no plan.
  const { PATH, HOME, USER, LOGNAME } = process.env
  const env = claudeEnvironment(profile.home, { PATH, HOME, USER, LOGNAME })
  return new Promise<string>((resolve, reject) => {
    const child = execFile("claude", [...flags, ...args], { cwd: profile.home, env, timeout: 30_000, killSignal: "SIGKILL" },
      (error, stdout) => error ? reject(new Error("Claude Code unavailable")) : resolve(stdout))
    child.stdin?.on("error", reject).end(input)
  })
}

// Claude Code owns authentication. Its SDK control request reads plan limits without a model turn.
async function usage(profile: ClaudeProfile) {
  const requests = [{ subtype: "initialize" }, { subtype: "get_usage", skip_behaviors: true }]
  const input = requests.map((request, i) => JSON.stringify({ type: "control_request", request_id: String(i), request }) + "\n").join("")
  const output = await claude(profile, ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], input)
  for (const line of output.trim().split("\n")) {
    const frame = JSON.parse(line)
    const reply = frame.response
    if (frame.type !== "control_response" || reply?.request_id !== "1" || reply.subtype !== "success") continue
    const info = reply.response
    if (info?.subscription_type && info.rate_limits_available === true && info.rate_limits) return info
  }
  throw new Error("Claude Code plan usage unavailable")
}

export async function pollClaude(pool: Pool, next: Map<string, number>) {
  const model = pool.env.TELEPROXY_CLAUDE_WARM_MODEL
  if (pool.env.TELEPROXY_POOL_READ_ONLY === "1" || (!model && pool.env.TELEPROXY_CLAUDE_USAGE !== "1")) return
  const profiles = claudeProfiles(pool.dir)
  let index = 0
  await Promise.all(Array.from({ length: Math.min(maxConcurrency, profiles.length) }, async () => {
    while (index < profiles.length) {
      const profile = profiles[index++]
      const { home, name, registration } = profile
      const checked = Date.now()
      if (checked < (next.get(registration) ?? 0)) continue
      next.set(registration, checked + interval)
      try {
        const cooldowns = pollCooldowns(pool.dir, registration, checked)
        const { rate_limits: raw, rate_limit_tier: tier, subscription_type: subscription } = await usage(profile)
        const now = Date.now()
        const parsed = parseLimits("claude", raw, now)
        const active = (limit?: Window) => activeQuotaWindow(limit?.left, limit?.renews, now)
        // A window with quota and no reset date has not started, so the recorded one is over.
        const unused = (limit?: Window) => limit?.renews === null && limit.left > 0
        const session = active(parsed.session)
        const week = active(parsed.week)
        const sessionRead = !!session || unused(parsed.session)
        const weekRead = !!week || unused(parsed.week)
        const models = new Map<string, Window | undefined>()
        for (const [modelName, limit] of parsed.models ?? []) {
          const current = active(limit)
          if (current || unused(limit)) models.set(modelName, current)
        }
        const current = currentProfile(profile, now)
        if (!current || (current.checked ?? 0) >= checked || (!sessionRead && !weekRead && !models.size)) continue
        const modelLimits = new Map(current.models)
        for (const [modelName, limit] of models) {
          if (limit) modelLimits.set(modelName, limit)
          else modelLimits.delete(modelName)
        }
        const limits = {
          plan: tier === "default_claude_max_20x" ? "max20" : tier === "default_claude_max_5x" ? "max5"
            : subscription === "pro" || subscription === "team" ? subscription : undefined,
          session: sessionRead ? session : current.session, sessionChecked: sessionRead ? checked : current.sessionChecked,
          week: weekRead ? week : current.week, weekChecked: weekRead ? checked : current.weekChecked,
          // Keep the last cleared reset so idle status lines cannot restore that window.
          clearedSession: session ? undefined : sessionRead ? current.session?.renews ?? current.clearedSession : current.clearedSession,
          clearedWeek: week ? undefined : weekRead ? current.week?.renews ?? current.clearedWeek : current.clearedWeek,
          models: modelLimits,
          modelChecked: { ...current.modelChecked, ...Object.fromEntries(Array.from(models.keys(), name => [name, checked])) },
        }
        next.set(registration, Math.min(checked + interval, limits.week?.renews ?? Infinity))
        replaceFile(snapshot(home), JSON.stringify({ ...limits, checked, models: Object.fromEntries(limits.models) }), 0o600)
        const accountAvailable = Boolean(
          (sessionRead || weekRead)
          && (!limits.session || limits.session.left > 0)
          && (!limits.week || limits.week.left > 0),
        )
        const availableModels = new Set(
          Array.from(models.entries()).filter(([, limit]) => !limit || limit.left > 0).map(([modelName]) => modelName),
        )
        if (accountAvailable && weekRead) {
          for (const family of fallbackModels) {
            if (remaining(limits, now, family).left > 0) availableModels.add(family)
          }
        }
        if (cooldowns && (accountAvailable || availableModels.size))
          reconcileClaudeCooldowns(pool.dir, registration, cooldowns, {
            session: accountAvailable && sessionRead, week: accountAvailable && weekRead, models: availableModels,
          })
        if (!week || !model || raw.extra_usage?.is_enabled !== false || (raw.five_hour && !session)
          || (limits.session && limits.session.left !== 100) || !remaining(limits, now, model).left
          || !claudeIdle(pool.dir, registration, checked - interval) || !pool.reserve("claude-" + name, week, now)) continue
        await claude(profile, ["--model", model, "--max-turns", "1", "--system-prompt", "Reply with one word."], "hey")
        console.error(JSON.stringify({ event: "claude_warm_complete" }))
      } catch {
        // Never log CLI output or retry a reserved turn after an uncertain result.
        console.error(JSON.stringify({ event: "claude_usage_error" }))
      }
    }
  }))
}
