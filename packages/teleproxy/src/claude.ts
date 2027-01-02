import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { isPrivateDirectory, privateDirectory } from "./accounts.ts"
import { activeQuotaWindow, claudeEnvironment, quote, refreshStatusLine, runClaude, runPoolClaude, snapshot } from "./claude-launch.mjs"
import { remaining, type Window } from "./routing.ts"
import { isFreshMs, subscriptionEnds } from "./subscriptions.ts"

const label = /^[a-z0-9][a-z0-9_-]{0,47}$/

type RawQuota = {
  session?: { left?: number, renews?: number }
  week?: { left?: number, renews?: number }
  sessionChecked?: number
  weekChecked?: number
  models?: Record<string, { left?: number, renews?: number } | undefined>
  modelChecked?: Record<string, number | undefined>
  plan?: string
  checked?: number
}

const rootCache = new Map<string, { ino: number, mtimeMs: number, ctimeMs: number, scannedAt: number, names: string[] }>()
const registrationCache = new Map<string, { ino: number, birthtimeMs: number, registration: string }>()
const registrationIndex = new Map<string, { root: string, home: string, executable: string, ino: number, birthtimeMs: number }>()
const quotaCache = new Map<string, { ino: number, mtimeMs: number, ctimeMs: number, size: number, scannedAt: number, data: RawQuota | null }>()
const launcherUrl = new URL("./claude-launch.mjs", import.meta.url)
let launcherSource: Buffer | undefined
const launcherCache = new Map<string, { ino: number, mtimeMs: number, ctimeMs: number, size: number, scannedAt: number }>()

function readLauncherSource() {
  launcherSource ??= readFileSync(launcherUrl)
  return launcherSource
}

function readCachedQuota(home: string, now: number) {
  const file = snapshot(home)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile()) {
    quotaCache.delete(file)
    return {}
  }
  let cached = quotaCache.get(file)
  if (!cached || !isFreshMs(stat, cached)) {
    const scannedAt = Date.now()
    let data: RawQuota | null = null
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      if (parsed && typeof parsed === "object") data = parsed as RawQuota
    } catch {
      data = null
    }
    if (quotaCache.size > 256) quotaCache.clear()
    cached = { ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, scannedAt, data }
    quotaCache.set(file, cached)
  }
  const raw = cached.data
  const checked = raw?.checked
  if (!raw || !Number.isSafeInteger(checked) || checked! <= 0 || checked! > now) return {}
  // Older snapshots only recorded the account check time.
  const observation = (at = checked!) => Number.isSafeInteger(at) && at <= checked! ? at : 0
  const models = new Map<string, Window>()
  const modelChecked: Record<string, number> = {}
  for (const [name, value] of Object.entries(raw.models ?? {})) {
    const current = activeQuotaWindow(value?.left, value?.renews, now)
    if (!current) continue
    models.set(name, current)
    modelChecked[name] = observation(raw.modelChecked?.[name])
  }
  const plan: ClaudeProfile["plan"] = raw.plan === "pro" || raw.plan === "team" || raw.plan === "max5" || raw.plan === "max20"
    ? raw.plan
    : undefined
  return {
    session: activeQuotaWindow(raw.session?.left, raw.session?.renews, now),
    week: activeQuotaWindow(raw.week?.left, raw.week?.renews, now),
    sessionChecked: observation(raw.sessionChecked),
    weekChecked: observation(raw.weekChecked),
    models,
    modelChecked,
    checked,
    plan,
  }
}

export interface ClaudeProfile {
  name: string
  home: string
  executable: string
  registration: string
  session?: Window
  week?: Window
  models?: Map<string, Window>
  sessionChecked?: number
  weekChecked?: number
  modelChecked?: Record<string, number>
  plan?: "pro" | "team" | "max5" | "max20"
  checked?: number
  endsAt?: number
}

function readOnlyPrivateDirectory(dir: string) {
  if (!isAbsolute(dir)) throw new Error("Use an absolute pool directory")
  if (isPrivateDirectory(dir)) return dir
  return privateDirectory(dir)
}

export function hasClaudeRegistration(dir: string, registration: string): boolean {
  if (!isAbsolute(dir)) throw new Error("Use an absolute pool directory")
  if (!isPrivateDirectory(dir)) {
    privateDirectory(dir)
    return false
  }
  const root = join(dir, "claude")
  if (!isPrivateDirectory(root)) {
    rootCache.delete(root)
    return false
  }
  const indexed = registrationIndex.get(registration)
  if (indexed && indexed.root === root) {
    if (isPrivateDirectory(indexed.home)) {
      const file = lstatSync(indexed.executable, { throwIfNoEntry: false })
      if (file?.isFile() && file.ino === indexed.ino && file.birthtimeMs === indexed.birthtimeMs) {
        return true
      }
      if (!file?.isFile()) registrationCache.delete(indexed.executable)
    }
    registrationIndex.delete(registration)
  }
  return claudeProfiles(dir).some(p => p.registration === registration)
}

export function claudeProfiles(dir: string): ClaudeProfile[] {
  const root = join(readOnlyPrivateDirectory(dir), "claude")
  const rootStat = lstatSync(root, { throwIfNoEntry: false })
  if (!rootStat?.isDirectory() || rootStat.uid !== process.getuid?.() || (rootStat.mode & 0o077)) {
    rootCache.delete(root)
    return []
  }
  const now = Date.now()
  let cachedRoot = rootCache.get(root)
  if (!cachedRoot || !isFreshMs(rootStat, cachedRoot)) {
    const names = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && label.test(entry.name))
      .map(entry => entry.name)
    if (rootCache.size > 256) rootCache.clear()
    cachedRoot = { ino: rootStat.ino, mtimeMs: rootStat.mtimeMs, ctimeMs: rootStat.ctimeMs, scannedAt: now, names }
    rootCache.set(root, cachedRoot)
  }
  const ends = subscriptionEnds(dir, now)
  const ranked: Array<{ profile: ClaudeProfile, empty: number, deadline: number }> = []
  for (const name of cachedRoot.names) {
    const home = join(root, name)
    const executable = join(home, "launch.mjs")
    if (!isPrivateDirectory(home)) {
      const prevReg = registrationCache.get(executable)
      if (prevReg) {
        registrationCache.delete(executable)
        registrationIndex.delete(prevReg.registration)
      }
      continue
    }
    const file = lstatSync(executable, { throwIfNoEntry: false })
    if (!file?.isFile()) {
      const prevReg = registrationCache.get(executable)
      if (prevReg) {
        registrationCache.delete(executable)
        registrationIndex.delete(prevReg.registration)
      }
      continue
    }
    let cachedReg = registrationCache.get(executable)
    if (!cachedReg || cachedReg.ino !== file.ino || cachedReg.birthtimeMs !== file.birthtimeMs) {
      if (cachedReg) registrationIndex.delete(cachedReg.registration)
      if (registrationCache.size > 256) {
        registrationCache.clear()
        registrationIndex.clear()
      }
      cachedReg = {
        ino: file.ino,
        birthtimeMs: file.birthtimeMs,
        registration: createHash("sha256").update(JSON.stringify([name, file.ino, file.birthtimeMs])).digest("hex"),
      }
      registrationCache.set(executable, cachedReg)
    }
    if (registrationIndex.size > 256) registrationIndex.clear()
    registrationIndex.set(cachedReg.registration, {
      root,
      home,
      executable,
      ino: cachedReg.ino,
      birthtimeMs: cachedReg.birthtimeMs,
    })
    const { models, ...limits } = readCachedQuota(home, now)
    const profile: ClaudeProfile = {
      name,
      home,
      executable,
      registration: cachedReg.registration,
      endsAt: ends.size ? ends.get("claude:" + name) : undefined,
      ...limits,
      models: models ?? new Map<string, Window>(),
    }
    const { left, deadline } = remaining(profile, now)
    ranked.push({ profile, empty: Number(!left), deadline })
  }
  ranked.sort((a, b) => a.empty - b.empty || a.deadline - b.deadline || a.profile.name.localeCompare(b.profile.name))
  return ranked.map(entry => entry.profile)
}

// T3 runs a standalone copy. Keep it current even when the selection itself has not changed.
export function ensureClaudeLauncher(dir: string) {
  const root = privateDirectory(join(privateDirectory(dir), "claude"))
  const source = readLauncherSource()
  const path = join(root, "auto.mjs")
  const stat = lstatSync(path, { throwIfNoEntry: false })
  const cached = launcherCache.get(path)
  if (stat?.isFile() && (stat.mode & 0o777) === 0o700 && stat.size === source.length && cached && isFreshMs(stat, cached)) {
    return
  }
  if (stat?.isFile() && (stat.mode & 0o777) === 0o700 && stat.size === source.length) {
    const scannedAt = Date.now()
    if (readFileSync(path).equals(source)) {
      if (launcherCache.size > 256) launcherCache.clear()
      launcherCache.set(path, { ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, scannedAt })
      return
    }
  }
  autoLauncher(root)
  const created = lstatSync(path, { throwIfNoEntry: false })
  if (created?.isFile() && (created.mode & 0o777) === 0o700 && created.size === source.length) {
    if (launcherCache.size > 256) launcherCache.clear()
    launcherCache.set(path, { ino: created.ino, mtimeMs: created.mtimeMs, ctimeMs: created.ctimeMs, size: created.size, scannedAt: Date.now() })
  } else {
    launcherCache.delete(path)
  }
}

function autoLauncher(root: string) {
  const path = join(root, "auto.mjs")
  const tmp = path + "." + randomUUID()
  writeFileSync(tmp, readLauncherSource(), { flag: "wx", mode: 0o700 })
  chmodSync(tmp, 0o700)
  renameSync(tmp, path)
  launcherCache.delete(path)
  return path
}

// Puts one file from an account's transcripts in the shared folder. Returns whether the shared folder now has its contents.
function shareFile(source: string, target: string) {
  const existing = lstatSync(target, { throwIfNoEntry: false })
  if (!existing) {
    linkSync(source, target)
    return true
  }
  if (existing.ino === lstatSync(source).ino) return true
  if (!existing.isFile()) return false
  // A copy made before the session moved to this account is the start of the transcript here.
  const old = readFileSync(target), current = readFileSync(source)
  if (old.length > current.length || !current.subarray(0, old.length).equals(old)) return false
  const tmp = target + "." + randomUUID()
  linkSync(source, tmp)
  renameSync(tmp, target)
  return true
}

// Returns whether the shared folder has everything in `from`. With `prune`, removes from `from` what it has.
function shareFolder(from: string, to: string, prune: boolean) {
  let complete = true
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name), target = join(to, entry.name)
    if (entry.isDirectory()) {
      mkdirSync(target, { recursive: true, mode: 0o700 })
      if (!shareFolder(source, target, prune)) complete = false
      else if (prune) rmdirSync(source)
    } else if (entry.isFile() && shareFile(source, target)) {
      if (prune) unlinkSync(source)
    } else complete = false
  }
  return complete
}

function sharedTranscripts(env: NodeJS.ProcessEnv) {
  const store = env.TELEPROXY_CLAUDE_PROJECTS ?? join(env.HOME ?? homedir(), ".claude", "projects")
  if (!isAbsolute(store)) throw new Error("Use an absolute folder in TELEPROXY_CLAUDE_PROJECTS")
  return store
}

// Claude Code keeps transcripts and project memory in `projects`. Agent SDK clients such as T3 Code read and
// fork them in ~/.claude without the launcher, so every account links its folder to that one.
function shareTranscripts(home: string, store: string) {
  const projects = join(home, "projects")
  if (lstatSync(projects, { throwIfNoEntry: false })?.isSymbolicLink()) return
  mkdirSync(store, { recursive: true, mode: 0o700 })
  // Hard links keep both paths valid for sessions that are writing while the folder is replaced.
  if (existsSync(projects)) shareFolder(projects, store, false)
  const replaced: string[] = []
  for (;;) {
    if (existsSync(projects)) {
      replaced.push(projects + "." + randomUUID())
      renameSync(projects, replaced.at(-1)!)
    }
    try {
      symlinkSync(store, projects)
      break
    } catch (error) {
      // A running session created the folder again between the two calls.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  }
  for (const folder of replaced) {
    if (shareFolder(folder, store, true)) rmdirSync(folder)
    else console.error(`Kept ${folder}: its files differ from the shared ones in ${store}`)
  }
}

export function claudeCommand(args: string[], dir: string, env: NodeJS.ProcessEnv) {
  const [action, second, third] = args
  if (action === "status" && args.length === 2) {
    console.log(JSON.stringify(claudeProfiles(dir)))
    return 0
  }
  const run = action === "claude"
  if (run && second === "--launcher" && args.length === 2) {
    const launcher = autoLauncher(privateDirectory(join(privateDirectory(dir), "claude")))
    if (env.TELEPROXY_POOL_READ_ONLY !== "1") {
      for (const { home } of claudeProfiles(dir)) {
        refreshStatusLine(home)
        shareTranscripts(home, sharedTranscripts(env))
      }
    }
    console.log(launcher)
    return 0
  }
  if (run && (!second || second.startsWith("-")))
    return runPoolClaude(privateDirectory(dir), args.slice(second === "--auto" ? 2 : 1), env)
  const name = run ? second : third
  if (!name || !label.test(name) || (!run && (args.length !== 3 || !["login", "logout"].includes(action))))
    throw new Error("Use login claude <name>, logout claude <name>, status claude or claude [--auto | name] [args]")
  if (!run && (!process.stdin.isTTY || !process.stdout.isTTY))
    throw new Error("Use a private terminal for Claude sign-in or sign-out")
  const root = privateDirectory(join(privateDirectory(dir), "claude"))
  const home = privateDirectory(join(root, name))
  const executable = join(home, "launch.mjs")
  const registered = lstatSync(executable, { throwIfNoEntry: false })
  if (action === "login" && registered) throw new Error("Use an unused Claude account name or sign out first")
  if (action !== "login" && !registered?.isFile()) throw new Error("Sign in to this Claude account first")
  if (run) return runClaude(home, args.slice(2), env)
  const settings = join(home, "settings.json")
  if (action === "login" && !existsSync(settings)) {
    const statusLine = { type: "command", command: quote(executable) + " --teleproxy-status-line" }
    const config = { forceLoginMethod: "claudeai", autoContinueAtUsageLimit: true, statusLine,
      promptCacheTtl: "1h", subagentPromptCacheTtl: "1h" }
    const tmp = settings + "." + randomUUID()
    try {
      writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" })
      linkSync(tmp, settings)
    } finally {
      rmSync(tmp, { force: true })
    }
  }
  const auth = action === "login" ? ["auth", "login", "--claudeai"] : ["auth", "logout"]
  const result = spawnSync("claude", auth, { stdio: "inherit", env: claudeEnvironment(home, env), cwd: home })
  if (result.error) throw result.error
  if (result.status !== 0) return result.status ?? 1
  rmSync(snapshot(home), { force: true })
  if (action === "logout") unlinkSync(executable)
  else {
    copyFileSync(new URL("./claude-launch.mjs", import.meta.url), executable, constants.COPYFILE_EXCL)
    chmodSync(executable, 0o700)
    shareTranscripts(home, sharedTranscripts(env))
    console.log(`Everyplace Claude launcher: ${autoLauncher(root)}\nThis Claude account: ${executable}`)
  }
  return 0
}
