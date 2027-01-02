import { execFile } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync, renameSync, unlinkSync } from "node:fs"
import { availableParallelism, freemem, homedir, hostname, totalmem } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { parseArgs, promisify } from "node:util"
import { HOSTED_ORIGIN, npxCli, pairingOrigin } from "./origin.mjs"
import { toolFailure, unreached, UnreadableAnswer } from "./usage/failure.mjs"

const HELP = `everyplace: your Everyplace skills, scripts, instructions and connections on this computer

  everyplace antigravity add --name <name> [--dry-run] -- /path/to/command [args...]  register one local MCP server
  everyplace antigravity remove --name <name> [--dry-run]       remove an unchanged server registered here
  everyplace accounts [use <claude|codex> <name|auto>]  show or set the account new sessions use on this computer
  everyplace accounts login codex <name>                sign in a manual Codex shadow-home account
  everyplace accounts logout codex <name>               sign out a manual Codex shadow-home account
  everyplace accounts codex --launcher                  install and print the Codex launcher path
  everyplace accounts login|logout claude <name>        sign a Claude account in or out on this computer
  everyplace pair [--name <computer>] [--server <url>]          connect this computer: open the page it prints and approve it
  everyplace pair --watch                                      connect this computer and keep it in sync, as sync --watch does
  everyplace pair --skills-only                                pair without profile connections, instructions, scripts or model settings
  everyplace pair --private-from <user@host>                   fetch missing skill files from this trusted SSH account on future syncs
  everyplace pair --tailscale [--peer <id>]                    choose an online computer you trust over SSH
  everyplace sync [--watch] [--interval <seconds>] [--jobs] [--tailscale] sync now, and keep polling with --watch
  everyplace sync --skills-only                                limit this pairing to skills until changed in computer settings
  everyplace sync --adopt-links-from <dir>...                  replace another manager's skill links into <dir> with Everyplace's
  everyplace sidecars protect|check|export <directory>         keep a local recovery copy or transfer required files
  everyplace settings enable <profile>|check|apply|disable       follow a settings profile from agent-settings.json
  everyplace service install|uninstall|status [--name <name>] [--label <label>] [--data <dir>] [--home <dir>] [--interval <seconds>] [--adopt-links-from <dir>]... [--dry-run]
                                                               keep sync --watch running in the background (systemd or launchd)
  everyplace context <snapshot.json> [--prepare | --apply <prepared.json>]  budget or prepare a local conversation excerpt
  everyplace context --watch                                  prepare context from JSON snapshots on stdin
  everyplace handoff [--environment <id> [--project <id>]] [--prompt-file <path>]  propose moving this T3 thread for your approval
  everyplace link on|off                                       serve sessions to paired devices from sync --watch on every computer of the account (on by default)
  everyplace link serve [--port <port>] [--tailscale-port <port>] [--no-tailscale] [--tunnel quick|managed] [--origin <origin>]...
                                                               let paired devices list, watch and message this computer's agent sessions
  everyplace link pair [--send] [--label <name>] [--ttl <seconds>] [--page <url>]  print a one-time pairing link
  everyplace link list|revoke <id>                             show paired devices and pending links, or revoke one
  everyplace link tunnel release                               delete the managed Cloudflare tunnel and its DNS record
  everyplace recovery ward [--json]                            show dead threads in observation, intensive care and review
  everyplace recovery send on|off|status                       let the supervisor message dead threads (off: it only records decisions)
  everyplace webhooks enable [--reuse-pr <webhook-id>]|disable|status  let this computer start sessions for webhooks while sync --watch runs
  everyplace ask "<question>" --choice "<option>" --choice "<option>" [--timeout <seconds>]  wait for a profile answer
  everyplace usage [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json] [--page N] [--sample-skills]  review local history in UTC
  everyplace decisions [--profile <id> --server <url>]           count deferred decisions locally in the paired profile
  everyplace limitations [--days 1|7|30] [--limitation-server <name>] [--page N] [--include-details] [--profile <id> --server <url>]  review local reports
  everyplace limitations fleet [--days 1|7|30] [--machine-id <id>] [--server <name>] [--tool <name>] [--min-reports N] [--impact blocked|completed|unknown] [--page N] [--profile <id> --pairing-server <url>]
  everyplace limitations sharing sync [--limitation-tool <server.tool>]... [--profile <id> --server <url>]  enable automatic counts for this pairing and replace the list of approved names
  everyplace limitations sharing status                        show automatic sharing and approved names
  everyplace limitations sharing pause                         stop automatic sharing and keep shared counts
  everyplace limitations sharing withdraw                      stop sharing and retract counts, keeping local history
  everyplace sessions search --project <dir> "search phrase"  search local human prompts in one project
  everyplace mcp --session-project <dir>                       grant search_local_sessions for that project
  everyplace workflows [--page N]                             show local workflows for the last seven UTC days
  everyplace workflows --workflow-project <dir> --workflow-source <t3|claude|codex> --workflow-tool <server.tool> [--share-workflows]
  everyplace workflows --clear-workflows [--share-workflows]   clear local history and optionally retract shared days
  everyplace workflows --share-limitations [--limitation-tool <server.tool>]   share limitation counts and selected tool names
  everyplace workflows --clear-limitations [--share-limitations]   clear private reports and optionally retract shared counts
  everyplace actions [--kind <kind>] [--subject <id>] [--after <ms>] [--before <cursor>] [--limit N] [--json]  list what Everyplace did automatically on this computer
  everyplace mcp [--share-usage] [--workflows] [--decisions] [--actions] [--report-limitations] [--fleet-limitations]   serve local usage over stdio (read only by default)
  everyplace github --login <login> --repo <owner/name|owner/*>... [--file <path>]... serve read-only GitHub tools for these repos over MCP stdio, using gh
  everyplace gateway --codex-home <dir> --netlify-team <alias>:<slug>  list Netlify teams and projects for one team
  everyplace gateway launcher                                  install one gateway launcher in the data folder for every profile
  everyplace gateway prepare --codex-home <dir> --allow <server.tool>...  prepare a private search index for public docs and local Node servers
  everyplace gateway --codex-home <dir> [--allow <server.tool> | --prompt <server.tool>]... [--writes-from <file>] [--grants-from <file> [--access-requests]] [--skills-from <manifest> [--skill-files]] serve selected tools over stdio
  everyplace unpair                                             disconnect and keep a local backup
  everyplace status                                            show the profile, this computer's id and where files go
  everyplace bundles --help                                    manage private skill folders on this computer
  everyplace org --help                                        create organizations and manage membership
  everyplace skills --help                                     publish, share and install skills with Everyplace
  everyplace triage [--json | --guide]                         check local migration settings or read the guide
  everyplace migrate [--json] [--skill <name>... | --all] [--out <file>] list local skills and MCP servers, bundle ready skills
  everyplace connections check [--probe] [--json]              compare synced connections with the current Codex home
  everyplace connections add <name> [--as <key>] [--client-id <id> [--client-secret-file <file>] | --client-from <key>]
                                                               register a saved connection in this Codex home, secret asked privately
  everyplace connections login <key> [--access metadata|read] [--write <tool>]... [--scopes <a,b>]
                                                               sign in without a browser here; asks Google for offline access
  everyplace connections grant <key> (<tool>... | --reads | '*')  let gateways read these tools, kept in a private grants file; '*' includes read-only tools the server adds later
  everyplace connections grant <key>.<tool> --write --match ('<json>' | any) [--destructive]  let gateways make this write when its input matches
  everyplace connections revoke <key> (<tool>... | --reads | '*') | <key>.<tool> --write  take a grant back
  everyplace connections grants [import -- <gateway flags>]   list grants, or copy them from a gateway command line
  everyplace connections requests [--clear]                    list the access agents asked for with request_access, or clear them
  everyplace posthog-events <server> <project-id> <project-name>  read bounded PostHog counts from a JSON query on stdin
  everyplace posthog-events --check <server> <project-id> <project-name>  check the active PostHog project without querying events
  everyplace stripe-access <bindings.json>  check local Stripe registration settings without connecting

Link serve answers pages on the Everyplace site it is paired with. Each --origin also lets pages served from
that exact origin, http://localhost:<port> or https://<host>[:<port>] with no path, pair with this computer and, once
a person opens a pairing link there, read its agent sessions and send what the link allows.

Gateway --skill-files shares eligible synced files with this local MCP client, including files installed
via --sidecars-from or private SSH transfers (--private-from). Use it only with a client you trust.

Gateway --collect-workflows records selected reads locally. Use --workflows with gateway or mcp to grant
get_workflows and get_tool_friction access to the current pairing's totals. Add --report-limitations
to let agents report problems locally. Use everyplace limitations to review reports on this computer.
Use --fleet-limitations on mcp or gateway to grant get_my_limitations access to paired fleet counts.
On a fully paired primary, --claude-fallback lets mcp or gateway read the ordered Claude fallback rules.
Use --manage-claude-fallback to allow confirmed edits when the owner has enabled them.
Use workflows --share-limitations once or limitations sharing sync to send counts when reporting and on each sync.
Repeat --limitation-tool for each name to include. Report text stays on this computer.
Repeat --workflow-project, --workflow-source and --workflow-tool on workflows or sync to select history.
Only --share-workflows uploads daily workflow counts and names to the paired profile.

Use migrate with --profiles <file.json> --profile <name> to select skills for one Executor profile.
Add --project <trusted directory> to sync to link Claude Code and Codex instructions and MCP settings there.
Add --share-usage to sync to share 30 days of tool, MCP and skill names, counts, errors and timings
from all projects on this computer with the paired profile. Add --usage-days 90 for 90 days.
Sessions are never uploaded: sync --watch serves session status, project names and 30 days of history
to paired devices live over link. Turn that off for every computer on the account with link off and back on with link on.
Questions from ask expire after 300 seconds by default.
Use --profile <id> and --server <url> together to require a specific pairing for sync.
Add --jobs to share running fleetjobs project names with your profile.
The fleetjobs queue and automatic actions are read the same way over link and never uploaded.
Add --tailscale to sync to share peer names and availability when enabled in Computers.
Sync writes your profile instructions into each agent's global instruction file, such as ~/.claude/CLAUDE.md,
inside a marked block, and shares which instruction and memory files each agent has, with sizes only.
Models in the profile configure a local Codex catalog. Sync reports the selected model IDs and limits.
Add --share-agent-files to also share their text and each memory index; files that look like they hold
a secret are withheld. Omit the flag to stop sharing the text.
Add --private-from <user@host> to sync to fetch missing private files over SSH for this run.
Add --sidecars-from <trusted directory> to sync once to keep the full skill folders there on this computer,
beside each published SKILL.md that matches. They are never uploaded.
Scripts are saved as plain files and never run. Existing files and skills are never overwritten.`

export function paths(env = process.env) {
  const testHome = env.EVERYPLACE_TEST_HOME
  const home = testHome || homedir()
  const base = env.XDG_DATA_HOME || join(home, ".local", "share")
  const data = env.EVERYPLACE_HOME || join(base, "everyplace")
  // A test home keeps every agent's folder inside it, whatever moves them on this computer.
  return { home, agentEnv: testHome ? {} : env, data, skillAuditor: env.EVERYPLACE_SKILL_AUDITOR,
    config: join(data, "config.json"), adopted: join(data, "adopted-links.json"), store: join(data, "workspace"), sidecars: join(data, "sidecars"), teleproxyUsage: join(data, "usage", "teleproxy.db") }
}

const readConfig = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null)

/** The file is there whole or not at all, because no command works with half of it. Fails if there is one already. */
async function writeConfig({ config: file, data }, config) {
  mkdirSync(data, { recursive: true, mode: 0o700 })
  const { withStoreLock } = await import("./sync-revision.mjs")
  await withStoreLock(data, () => {
    if (existsSync(file)) throw new Error("Another command paired this computer first. Remove the computer you just approved from Computers.")
    const whole = `${file}.new`
    // Left by a pair that was cut short.
    rmSync(whole, { force: true })
    try {
      writeFileSync(whole, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" })
      renameSync(whole, file)
    } catch (error) {
      rmSync(whole, { force: true })
      throw error
    }
  })
}

function checkDestination(config, { workspace, server }) {
  if (workspace === undefined && server === undefined) return
  if (!workspace || !server) throw new Error("Use both --profile and --server to check the pairing.")
  if (config?.workspaceId !== workspace || pairingOrigin(config.server) !== pairingOrigin(server))
    throw new Error("The saved pairing does not match this profile and server. Check everyplace status and copy the command from the paired profile.")
}

function makePairingChecks(where, skillsOnly, { manifestFile, pairingKey }) {
  let manifestStamp
  let manifestSkillsOnlyValue = false
  const isSkillsOnly = () => {
    if (skillsOnly) return true
    const file = manifestFile(where.store)
    const stamp = watchFileStamp(file)
    if (stamp === "missing") return false
    if (stamp !== manifestStamp) {
      manifestStamp = stamp
      manifestSkillsOnlyValue = Boolean(readConfig(file)?.skillsOnly)
    }
    return manifestSkillsOnlyValue
  }
  const checkPairing = (config, full = false) => {
    const current = readConfig(where.config)
    if ((current && pairingKey(current)) !== (config && pairingKey(config))) throw new ApiError(401, "Pairing changed. Restart Everyplace.")
    if (full && (!config || isSkillsOnly())) throw new Error("This operation requires a full pairing.")
  }
  return { isSkillsOnly, checkPairing }
}

// What the operations in operations.mjs run against: this computer's data, the pairing and the grants the person gave this process.
async function operationApp(where, { grants = new Set(), upload, skillsOnly = false } = {}) {
  const files = await import("./files.mjs")
  const checks = makePairingChecks(where, skillsOnly, files)
  const config = readConfig(where.config)
  let workflowsMod
  const send = (pairing, body) => {
    checks.checkPairing(config, true)
    return post(pairing.server, body.limitations ? "/api/device/limitations" : "/api/device/workflows", body, pairing.token, "error",
      body.limitations ? AbortSignal.timeout(10_000) : undefined)
  }
  return {
    where, config, grants, upload, usage: { collectedAt: 0 }, isSkillsOnly: checks.isSkillsOnly,
    checkPairing: full => checks.checkPairing(config, full),
    fallback: input => post(config.server, "/api/device/claude-fallback", input, config.token, "error", AbortSignal.timeout(10_000)),
    checkDestination: values => checkDestination(config, values),
    client: async values => (await (workflowsMod ??= import("./usage/workflows.mjs"))).workflowClient(where, config, values, full => checks.checkPairing(config, full), send),
  }
}

// The limitations controls became one command per operation.
const movedLimitations = {
  "--fleet": "limitations fleet, with --machine-id and --server in place of --machine and --limitation-server",
  "--sync": "limitations sharing sync",
  "--status": "limitations sharing status",
  "--pause": "limitations sharing pause",
  "--withdraw": "limitations sharing withdraw",
}

async function readStdinLine(input) {
  const rl = createInterface({ input })
  try {
    for await (const line of rl) return line.trim()
  } finally {
    rl.close()
  }
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const readJson = res => res.json().catch(error => { throw error instanceof SyntaxError ? new UnreadableAnswer() : error })

function validSyncItem(item, holdsItems) {
  if (item?.kind === "skill" && item.source != null && typeof item.source !== "string") return false
  if (item?.disabledAgents !== undefined && (!Array.isArray(item.disabledAgents) || !item.disabledAgents.every(agent => typeof agent === "string"))) return false
  if (item?.original !== undefined && typeof item.original !== "string") return false
  if (item?.held !== undefined) return holdsItems && item.held === true && typeof item.id === "string" && item.id.length > 0
  return ["skill", "connection", "script", "instruction"].includes(item?.kind)
    && typeof item.name === "string" && item.name.length > 0 && typeof item.body === "string"
}

// `answerWithin` limits the wait for the response to start, so a slow download that keeps arriving is never cut off.
async function post(server, path, body, token, redirect, signal, answerWithin) {
  const control = answerWithin ? new AbortController() : undefined
  const timer = control && setTimeout(() => control.abort(new DOMException("The server did not answer", "TimeoutError")), answerWithin)
  let res
  try {
    res = await fetch(new URL(path, server), {
      method: "POST",
      redirect, signal: control?.signal ?? signal,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
  } finally {
    clearTimeout(timer)
  }
  const data = await readJson(res).catch(error => {
    if (res.ok && path === "/api/device/services") throw new UnreadableAnswer()
    if (res.ok) throw error
    return {}
  })
  if (!res.ok) throw new ApiError(res.status, data?.message || data?.statusText || `${res.status} ${res.statusText}`)
  // Only a valid sync can grant session sharing by omitting shareSessions.
  if (path === "/api/device/sync" && (
    !Number.isSafeInteger(data?.revision) || data.revision < 0
    || ((data.revision !== body.since || data.items != null) && !Array.isArray(data.items))
    || (data.items != null && !data.items.every(item => validSyncItem(item, body.holdsItems)))
    || (data.shareSessions !== undefined && typeof data.shareSessions !== "boolean")
    || (data.agentMemory !== undefined && typeof data.agentMemory !== "boolean")
  )) throw new UnreadableAnswer()
  if (path === "/api/device/sync" && data.items?.some(item => item.kind === "skill" && item.files != null)) {
    const { releaseFiles } = await import("./skill-files.mjs")
    for (const item of data.items) {
      if (item.kind !== "skill" || item.files == null) continue
      if (typeof item.files !== "object" || Array.isArray(item.files)) throw new UnreadableAnswer()
      try {
        releaseFiles(item)
      } catch {
        throw new UnreadableAnswer()
      }
    }
  }
  return data
}

async function fleetJobs(env) {
  try {
    const { fleetStatus } = await import("./fleetjobs.mjs")
    const running = (await fleetStatus(env)).filter(job => job.state === "running")
    return [...new Set(running.map(job => basename(job.cwd).slice(0, 120)))].slice(0, 50)
  } catch {
    return []
  }
}

// macOS uses spare RAM for caches, so few free pages alone don't mean pressure.
function macMemoryPressure() {
  return new Promise(resolve => {
    execFile("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { timeout: 1000 }, (error, stdout) => {
      resolve(error ? undefined : ({ 1: "normal", 2: "warning", 4: "critical" })[stdout.trim()])
    })
  })
}

async function diskCheck(home, env) {
  const script = fileURLToPath(new URL("./doctor-disk.mjs", import.meta.url))
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [script], { cwd: home, env: { ...env, HOME: home }, timeout: 10_000 })
    return JSON.parse(stdout)
  } catch {
    // A missing disk report must not prevent the rest of Doctor from reaching the profile.
    return undefined
  }
}

function watchFileStamp(file) {
  const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  return entry ? `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}` : "missing"
}

// An upload is at most about 260 KB, so this is generous for a slow link and still far under Node's 300 s.
const SYNC_ANSWER_MS = 90_000
const CONFLICT_RETRY_MS = 15 * 60_000
const AGENT_FILES_MEMORY_TTL = 300_000
const MAX_CONFLICT_WATCH_PATHS = 256

function isConflictUnchanged(cached, res, fileStamp, realNow) {
  if (!cached) return false
  if (cached.revision !== res.revision || cached.skillsOnly !== Boolean(res.skillsOnly)) return false
  if (realNow() - cached.checkedAt >= CONFLICT_RETRY_MS) return false
  for (let i = 0; i < cached.paths.length; i++) {
    if (fileStamp(cached.paths[i]).stamp !== cached.stamps[i]) return false
  }
  return true
}

function stampConflictPaths(paths, fileStamp) {
  const stamps = []
  let settled = true
  for (const path of paths) {
    const entry = fileStamp(path)
    stamps.push(entry.stamp)
    if (!entry.settled) settled = false
  }
  return { stamps, settled }
}

function collectConflictPaths({ where, config, applyReport, settings, pairingKey, manifestFile, sidecarWatch, settingsConflictPaths }) {
  const watched = new Set([manifestFile(where.store)])
  if (applyReport) {
    for (const path of applyReport.kept) {
      watched.add(path)
      watched.add(dirname(path))
    }
    for (const file of applyReport.waiting.flatMap(({ path, settings }) => [path, ...settings])) watched.add(file).add(existsSync(file) ? realpathSync(file) : file)
    if (applyReport.conflicts.length) {
      if (where.sidecars) watched.add(where.sidecars)
      watched.add(join(where.data, "private", "skill-recovery", pairingKey(config)))
      for (const path of sidecarWatch.paths) watched.add(path)
    }
  }
  if (settings === "conflict") {
    for (const path of settingsConflictPaths(where)) watched.add(path)
  }
  return watched.size <= MAX_CONFLICT_WATCH_PATHS ? [...watched] : null
}

function mtimeStamp(file, emptyWhenZero = false) {
  const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!entry || (emptyWhenZero && entry.size === 0n)) return "empty"
  return `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}`
}

function usageDbStamp(data) {
  const db = join(data, "usage", "usage.db")
  return `${mtimeStamp(db)}|${mtimeStamp(db + "-wal", true)}`
}

function checkSyncPairing(file, config) {
  if (readConfig(file)?.token !== config.token) throw new ApiError(401, "Pairing changed. Sync stopped.")
}

/** One poll. Returns the profile revision now on disk. */
export async function syncOnce({ config, where, since, applied, log, requireSkillsOnly = false, jobs = false, tailscale = false, shareAgentFiles = false, reportAgentFiles = true, adopt = [], env = process.env, watchCache, hooks, terminal, diskCheck: checkDisk = diskCheck }) {
  const { config: file, store, home } = where
  checkSyncPairing(file, config)
  const [
    { fileStamp, hash, manifestFile, pairingKey, realNow, writeFile },
    { agentFiles, managedBlocks },
    { claudePool, machineSetup, runningBuilds, skillRootsStamp, teleproxyService },
    { computerLoad },
  ] = await Promise.all([
    import("./files.mjs"),
    import("./agent-files.mjs"),
    import("./setup.mjs"),
    import("./load.mjs"),
  ])
  // A watcher asks every ten minutes: each Teleproxy logs the request.
  const cachedBuilds = watchCache?.builds && Date.now() - watchCache.builds.at < 600_000 ? watchCache.builds.value : undefined
  const buildsPromise = cachedBuilds ? undefined : runningBuilds(home, env)
  const jobsPromise = jobs ? fleetJobs(env) : undefined
  const pressurePromise = process.platform === "darwin" ? macMemoryPressure() : undefined
  let cachedSkills
  let rootStamp
  if (watchCache) {
    rootStamp = skillRootsStamp(store, home, env)
    if (watchCache.skills && watchCache.skills.stamp === rootStamp.stamp && Date.now() - watchCache.skills.at < 300_000) {
      cachedSkills = watchCache.skills.value
    }
  }
  const hardware = { cores: availableParallelism(), memoryTotal: totalmem() }
  const base = { ...machineSetup(store, home, env, cachedSkills), ...hardware }
  const pool = claudePool(home, env)
  const hasPoolAccounts = Boolean(base.claudeAccounts || base.codexAccounts)
  const servicePromise = cachedBuilds && hasPoolAccounts ? teleproxyService(pool) : undefined
  // The agents' files go up when they change, and on the first poll of a run.
  const sentFile = join(where.data, "agent-files-sent")
  const changedAgentFiles = (first, reuseMemory = false) => {
    if (!reportAgentFiles) return {}
    const memoryTtlMs = watchCache || reuseMemory ? AGENT_FILES_MEMORY_TTL : 0
    const files = agentFiles({ home, env: where.agentEnv, share: shareAgentFiles, managed: managedBlocks(store), memoryTtlMs })
    const digest = hash(JSON.stringify(files))
    const lastSent = where.lastAgentFilesDigest ?? (existsSync(sentFile) ? readFileSync(sentFile, "utf8") : undefined)
    if (!first && lastSent === digest) return {}
    return {
      agentFiles: files,
      sent: () => {
        writeFile(sentFile, digest)
        where.lastAgentFilesDigest = digest
      },
    }
  }
  // One discovery marker per profile for each tool that the gateway reads live from the server.
  function saveMarkers(response) {
    for (const feature of ["cua", "services"]) {
      const file = join(where.data, `${feature}-enabled`)
      const enabled = response[feature] && !response.skillsOnly ? pairingKey(config) : ""
      if (enabled !== (existsSync(file) ? readFileSync(file, "utf8") : "")) writeFile(file, enabled)
    }
  }
  // A watcher keeps the last full list, so a poll asks only what changed since it.
  const before = changedAgentFiles(watchCache ? !watchCache.held : since === -1)
  let diskFree = null
  try {
    const stats = statfsSync(home)
    diskFree = stats.bavail * stats.bsize
  } catch {}
  const memoryFree = freemem()
  const load = computerLoad(where.data, memoryFree)
  const [probedBuilds, runningJobs, memoryPressure, probedService, runs] = await Promise.all([
    buildsPromise,
    jobsPromise,
    pressurePromise,
    servicePromise,
    import("./webhooks.mjs").then(({ runsReport }) => runsReport(where, config, env)),
  ])
  const builds = cachedBuilds ?? probedBuilds
  if (watchCache && !cachedBuilds) watchCache.builds = { value: builds, at: Date.now() }
  const setup = {
    ...base,
    builds,
    ...(hasPoolAccounts && { teleproxyService: cachedBuilds ? probedService : builds.pool !== undefined }),
  }
  if (watchCache && !cachedSkills && rootStamp?.settled) {
    watchCache.skills = { stamp: rootStamp.stamp, value: setup.skills, at: Date.now() }
  }
  const state = {
    diskFree, memoryFree, load, memoryPressure, runs, jobs: runningJobs ?? [],
    modelSettings: true, ...(setup.claudeAccounts && { claudeFallback: true }), accountSelection: true, cua: true, setup, skillTargets: true, connectionTargets: true, skillFiles: true,
  }
  // Nothing was applied if this fails, so the caller may keep `since`.
  const ask = (held) => post(config.server, "/api/device/sync", { applied, since: held?.revision ?? since, ...(held && { holdsItems: true }), ...state, agentFiles: before.agentFiles }, config.token, undefined, undefined, SYNC_ANSWER_MS)
    .catch(error => { throw Object.assign(error, { unapplied: true }) })
  let res = await ask(watchCache?.held)
  if (watchCache?.held && res.items?.some(entry => entry.held)) {
    const stored = new Map(watchCache.held.items.map(entry => [entry.id, entry]))
    if (res.items.every(entry => !entry.held || stored.has(entry.id))) {
      res.items = res.items.map(({ held, ...entry }) => held ? { ...stored.get(entry.id), disabledAgents: entry.disabledAgents } : entry)
    } else {
      watchCache.held = undefined
      res = await ask()
    }
  }
  function checkScope(reply) {
    if (reply.skillsOnly !== undefined && typeof reply.skillsOnly !== "boolean") throw new UnreadableAnswer()
    if (requireSkillsOnly && !reply.skillsOnly) throw new UnreadableAnswer()
    if (reply.skillsOnly && (reply.accountSelection !== undefined || reply.claudeFallback !== undefined)) throw new UnreadableAnswer()
    if (reply.skillsOnly && reply.modelRules && Object.keys(reply.modelRules).length) throw new UnreadableAnswer()
    if (reply.skillsOnly && (reply.items ?? watchCache?.held?.items)?.some(item => item.kind !== "skill")) throw new UnreadableAnswer()
  }
  checkScope(res)
  let conflictUnchanged = false
  if (watchCache && res.items) {
    watchCache.held = { revision: res.revision, items: res.items }
    watchCache.conflict = undefined
  }
  // The caller wants the list applied again (a conflict, an interrupted apply) and none was sent.
  else if (watchCache?.held && since === -1 && !res.items) {
    if (!res.doctorId && isConflictUnchanged(watchCache.conflict, res, fileStamp, realNow)) {
      conflictUnchanged = true
    } else {
      watchCache.conflict = undefined
      res.items = watchCache.held.items
    }
  }
  const { saveSessionPolicy } = await import("./link-policy.mjs")
  checkSyncPairing(file, config)
  const diskPromise = res.doctorId && !res.skillsOnly ? checkDisk(home, env) : undefined
  let prefetchedPromise = res.items && res.modelRules
    ? import("./models.mjs").then(({ refreshProviderModels }) => refreshProviderModels(where, res.modelRules))
    : undefined
  let result
  try {
    saveSessionPolicy(where, config, res)
    await followMemory(where, config, res.agentMemory ?? true, log)
    saveMarkers(res)
    before.sent?.()
    if (setup.claudeAccounts) (await import("./teleproxy.mjs")).saveFallback(pool, res.claudeFallback)
    if (res.accountSelection) await (await import("./accounts.mjs")).saveSelection(pool, res.accountSelection)
    if (res.hooks && hooks) await hooks(runs.agents)
    if (tailscale && res.discoveryId) {
      try {
        const { discoverPeers } = await import("./tailscale.mjs")
        const peers = await discoverPeers(config.token)
        await post(config.server, "/api/device/tailscale", { discoveryId: res.discoveryId, peers }, config.token, undefined, AbortSignal.timeout(10_000))
        if (!peers) log("Start Tailscale and sign in to share computers.")
      } catch {
        log("Couldn't update the Tailscale list. Library sync will continue.")
      }
    }
    if (!res.items && !res.skillsOnly) {
      checkSyncPairing(file, config)
      if (existsSync(join(where.data, "agent-settings-local.json")) && (await import("./settings.mjs")).syncSettings(where, config, "enforce") === "conflict")
        log("Review the enrolled Codex MCP policy and local configuration.")
    }
    if (!res.items && !res.doctorId) {
      const modelReport = res.modelRules
        ? (await import("./models.mjs")).cachedModelReport(where, res.modelRules)
        : res.modelRules
      if ((!res.modelRules || modelReport !== undefined) && JSON.stringify(modelReport) === where.lastModelReport) {
        checkSyncPairing(file, config)
        return conflictUnchanged ? -1 : res.revision
      }
    }
    if (conflictUnchanged) {
      watchCache.conflict = undefined
      res.items = watchCache.held.items
    }
    if (!prefetchedPromise && res.modelRules) {
      prefetchedPromise = import("./models.mjs").then(({ refreshProviderModels }) => refreshProviderModels(where, res.modelRules))
    }
    const prefetched = await prefetchedPromise
    checkSyncPairing(file, config)
    const { applySyncRevision } = await import("./sync-revision.mjs")
    const { noteWrites, unfinishedWrites } = await import("./files.mjs")
    const applyAnswer = accept => applySyncRevision(where.data, config, res.revision,
      () => noteWrites(unfinishedWrites(where.data), () => applySyncResponse({ config, where, res, log, adopt, accept, prefetched, pairingKey, manifestFile, sidecarWatch: watchCache ? { paths: [] } : undefined })))
    result = await applyAnswer()
    const waiting = Map.groupBy(result?.waiting ?? [], entry => entry.item)
    if (waiting.size && !terminal) log("To take what the profile has, run everyplace sync in a terminal and answer yes.")
    else if (waiting.size) {
      // The store is unlocked while the person reads, and a closed input is a no. The page shows the profile's newest
      // version, so a yes takes the answer fetched above only while the profile is still at that revision.
      const accept = []
      for (const [item, entries] of waiting) {
        const { removed, approval } = entries[0]
        const [section, name] = item.split("/")
        const page = new URL(`/${section}?` + new URLSearchParams({ workspace: config.workspaceId }), config.server)
        if (section === "skills") {
          const changes = entries.map(({ path, source, deleted }) => removed || deleted
            ? `Remove ${path}`
            : `Replace ${path} with the version at ${source ?? page}`)
          terminal.output.write(`${changes.join("\n")}\nApply these changes to ${name}? [y/N] `)
        } else terminal.output.write(removed ? `Remove ${name} here too? [y/N] ` : `Read the new version of ${name} at ${page}. Take it? [y/N] `)
        const answer = await readStdinLine(terminal.input)
        if (answer === undefined) {
          terminal.output.write("\n")
          break
        }
        if (/^y(es)?$/i.test(answer)) accept.push(approval)
      }
      if (accept.length) {
        const first = result
        result = (await ask({ revision: res.revision })).revision === res.revision ? await applyAnswer(accept) : undefined
        // The first pass may have stopped tracking a locally edited file removed by the profile.
        if (result && first.otherConflict) {
          result.conflict = true
          result.revision = -1
          result.conflictPaths = undefined
        }
      }
      if (!result) log("The profile changed while you were reading, so nothing was taken. Run everyplace sync again.")
    }
  } finally {
    if (prefetchedPromise) await prefetchedPromise
  }
  if (!result) {
    if (watchCache) watchCache.conflict = undefined
    return -1
  }
  const { revision, conflict, conflictPaths, settings, historyDays, modelReport, digest, quiet, applyMutated, settingsMutated } = result
  // Installing skills can create the Claude home. Enforce memory before confirmation can fail.
  if (res.items && res.agentMemory === false) await followMemory(where, config, false, log)
  if (quiet) return revision
  if (watchCache) {
    if (conflict && conflictPaths) {
      const { stamps, settled } = stampConflictPaths(conflictPaths, fileStamp)
      watchCache.conflict = settled
        ? { revision: res.revision, skillsOnly: Boolean(res.skillsOnly), paths: conflictPaths, stamps, checkedAt: realNow() }
        : undefined
    } else if (res.items || !conflict) {
      watchCache.conflict = undefined
    }
    if (applyMutated || (cachedSkills && (res.items || res.doctorId))) watchCache.skills = undefined
  }
  const doctor = res.doctorId ? { id: res.doctorId, changed: (await import("./apply.mjs")).checkInstallation(store) } : undefined
  const doctorMcp = doctor ? (await import("./doctor-mcp.mjs")).doctorMcp(home, env) : undefined
  const doctorFiles = doctor ? { settings, historyDays, skills: (await import("./sidecars.mjs")).localSkills(where, config, "check") } : undefined
  const doctorDisk = diskPromise ? await diskPromise : undefined
  const after = res.items ? changedAgentFiles(false, true) : {}
  const needSkillRefresh = applyMutated || Boolean(cachedSkills && (res.items || res.doctorId))
  const needSetupRefresh = needSkillRefresh || settingsMutated
  const afterSkillsBefore = watchCache && needSkillRefresh ? skillRootsStamp(store, home, env) : undefined
  const nextSetup = needSetupRefresh
    ? { ...machineSetup(store, home, env, needSkillRefresh ? undefined : setup.skills), ...hardware, builds: setup.builds, teleproxyService: setup.teleproxyService }
    : state.setup
  if (afterSkillsBefore) {
    const afterSkills = skillRootsStamp(store, home, env)
    if (afterSkills.settled && afterSkills.stamp === afterSkillsBefore.stamp) {
      watchCache.skills = { stamp: afterSkills.stamp, value: nextSetup.skills, at: Date.now() }
    }
  }
  const confirmed = await post(config.server, "/api/device/sync", { applied: revision, since: res.revision, conflict, doctor, doctorMcp, doctorFiles, doctorDisk, ...state, modelReport, setup: nextSetup, agentFiles: after.agentFiles }, config.token, undefined, undefined, SYNC_ANSWER_MS)
  checkSyncPairing(file, config)
  checkScope(confirmed)
  saveSessionPolicy(where, config, confirmed)
  if (confirmed.agentMemory !== res.agentMemory)
    await followMemory(where, config, confirmed.agentMemory ?? true, log)
  saveMarkers(confirmed)
  where.lastModelReport = digest
  after.sent?.()
  return revision
}

// The server sends agentMemory only while the profile has memory off.
async function followMemory(where, config, on, log) {
  if (on && !existsSync(join(where.data, "agent-memory.json"))) return
  const [{ syncMemory }, { withStoreLock }, { noteWrites, unfinishedWrites }] = await Promise.all([import("./memory.mjs"), import("./sync-revision.mjs"), import("./files.mjs")])
  const problems = await withStoreLock(where.data, () => {
    checkSyncPairing(where.config, config)
    return noteWrites(unfinishedWrites(where.data), () => syncMemory(where, on).join("\n"))
  })
  if (problems && problems !== where.lastMemoryProblems) log(`Couldn't change agent memory. The next sync tries again.\n${problems}`)
  where.lastMemoryProblems = problems
}

async function applySyncResponse({ config, where, res, log, adopt, accept, prefetched, pairingKey, manifestFile, sidecarWatch }) {
  const { config: file, store, home } = where
  checkSyncPairing(file, config)
  let conflict
  let applyReport
  if (res.items) {
    const [{ localSkills }, { apply, describe }] = await Promise.all([
      import("./sidecars.mjs"),
      import("./apply.mjs"),
    ])
    localSkills(where, config, "repair")
    if (config.privateFrom) {
      const { fetchPrivateFiles } = await import("./private-files.mjs")
      await fetchPrivateFiles(where, config, res.items, log, adopt)
      checkSyncPairing(file, config)
    }
    if (res.skillsOnly) log("Syncing skills only.")
    applyReport = apply({ items: res.items, skillsOnly: res.skillsOnly, store, home, env: where.agentEnv, project: where.project, sidecars: where.sidecars, sidecarWatch, adopt, adoptedFile: where.adopted, accept })
    for (const line of describe(applyReport, store, home)) log(line)
    conflict = applyReport.kept.length > 0 || applyReport.skipped.length > 0 || applyReport.conflicts.length > 0
  }
  const models = res.modelRules && await import("./models.mjs")
  checkSyncPairing(file, config)
  const modelReport = models && models.syncModels(where, res.modelRules, prefetched)
  const digest = JSON.stringify(modelReport)
  if (!res.items && !res.doctorId && digest === where.lastModelReport) return { revision: res.revision, quiet: true }
  if (modelReport && !["off", "applied"].includes(modelReport.status)) log(`Codex model settings: ${modelReport.status}`)
  if (modelReport?.unmatchedTargets?.length) log(`Not in this Codex catalog: ${modelReport.unmatchedTargets.join(", ")}`)
  if (modelReport?.incompatibleModels?.length) log(`Selected settings not supported by: ${modelReport.incompatibleModels.join(", ")}`)
  const report = {}
  const settingsMod = !res.skillsOnly && existsSync(join(where.data, "agent-settings-local.json")) ? await import("./settings.mjs") : undefined
  const settings = settingsMod ? settingsMod.syncSettings(where, config, res.items ? "sync" : "check", undefined, report) : "off"
  if (settings === "conflict") {
    log("Agent settings differ. Review agent-settings.json and the enrolled preferences on this computer.")
    if (res.items) conflict = true
  }
  const otherConflict = conflict
  if (applyReport?.waiting.length) conflict = true
  const applyMutated = Boolean(applyReport && (applyReport.written.length || applyReport.removed.length || applyReport.linked.length || applyReport.adopted.length))
  const settingsMutated = Boolean(report.changed)
  const conflictPaths = conflict && sidecarWatch && !sidecarWatch.unsafe
    ? collectConflictPaths({ where, config, applyReport, settings, pairingKey, manifestFile, sidecarWatch, settingsConflictPaths: settingsMod?.settingsConflictPaths })
    : undefined
  return { revision: conflict ? -1 : res.revision, waiting: applyReport?.waiting, otherConflict, conflict, conflictPaths, settings, historyDays: report.historyDays, modelReport, digest, applyMutated, settingsMutated }
}

export async function uploadUsage(where, config, usageDays, cache, now = Date.now()) {
  const { collect, sharedSummary } = await import("./usage/index.mjs")
  const stats = await collect(where)
  checkSyncPairing(where.config, config)
  const utcDay = new Date(now).toISOString().slice(0, 10)
  const dbStamp = cache ? usageDbStamp(where.data) : undefined
  const receipt = join(where.data, "usage-shared.json")
  if (
    cache
    && stats.records === 0
    && cache.utcDay === utcDay
    && cache.usageDays === usageDays
    && cache.machineId === config.machineId
    && cache.dbStamp === dbStamp
    && cache.receiptStamp === mtimeStamp(receipt)
  ) return false
  if (cache) cache.utcDay = undefined
  const { shareUsage } = await import("./share-usage.mjs")
  await shareUsage(where.data, config.machineId, sharedSummary(where.data, now, usageDays), body =>
    post(config.server, "/api/device/usage", body, config.token, "error"), now)
  // Another collector may have committed records while the upload was in flight.
  if (cache && dbStamp === usageDbStamp(where.data)) {
    cache.utcDay = utcDay
    cache.usageDays = usageDays
    cache.machineId = config.machineId
    cache.dbStamp = dbStamp
    cache.receiptStamp = mtimeStamp(receipt)
  }
  return true
}

export async function main(argv, { env = process.env, log = console.log, input = process.stdin, output = process.stdout, service: serviceDeps = {}, minIntervalMs = 5000, diskCheck: checkDisk = diskCheck, startupWaitMs } = {}) {
  if (argv[0] === "triage") {
    const { triage } = await import("./triage.mjs")
    return triage(argv.slice(1), paths(env), env, log)
  }
  if (argv[0] === "stripe-access") {
    const { stripeAccess } = await import("./stripe-access.mjs")
    return stripeAccess(argv.slice(1), { log })
  }
  if (argv[0] === "posthog-events") {
    const { posthogEvents } = await import("./posthog-events.mjs")
    return posthogEvents(argv.slice(1), { env, input, log })
  }
  if (argv[0] === "bundles") {
    const { bundles } = await import("./bundles.mjs")
    return bundles(argv.slice(1), paths(env), { log, input, output, post })
  }
  if (argv[0] === "skills" || argv[0] === "org") {
    const { skills } = await import("./skills.mjs")
    return skills(argv.slice(1), { command: argv[0], env, log, post })
  }
  if (argv[0] === "antigravity") {
    const { antigravity } = await import("./antigravity.mjs")
    return antigravity(argv.slice(1), paths(env), log)
  }
  if (argv[0] === "accounts") {
    const where = paths(env)
    const [{ accounts }, { claudePool }] = await Promise.all([import("./accounts.mjs"), import("./setup.mjs")])
    const pool = claudePool(where.home, env)
    const config = readConfig(where.config)
    const refresh = () => syncOnce({ config, where, since: -1, applied: -1, log, env, reportAgentFiles: false, diskCheck: checkDisk })
    return accounts(argv.slice(1), { pool, config, post, log, home: where.home, env, refresh, runPool: async (args, dir) => (await import("./teleproxy-commands.mjs")).poolCommand(args, { ...env, TELEPROXY_POOL_DIR: dir }) })
  }
  if (argv[0] === "recovery") {
    const { recovery } = await import("./recovery.mjs")
    return recovery(argv.slice(1), paths(env), { log })
  }
  if (argv[0] === "gateway" && argv[1] === "launcher") {
    if (argv.length !== 2) throw new Error("Run everyplace gateway launcher.")
    if (env.EVERYPLACE_GATEWAY) throw new Error("Install the launcher outside the gateway, in your own terminal.")
    const { installLauncher } = await import("./gateway-launcher.mjs")
    return installLauncher(paths(env).data, log)
  }
  if (argv[0] === "connections" && argv[1] !== "check") {
    const { connectionCommand } = await import("./connection-commands.mjs")
    return connectionCommand(argv.slice(1), { where: paths(env), env, log, input, output })
  }
  if (argv[0] === "context" || argv[0] === "handoff") {
    const { context, handoff } = await import("./continuity.mjs")
    return argv[0] === "context" ? context(argv.slice(1), { input, log }) : handoff(argv.slice(1), { env, log })
  }
  if (argv[0] === "link") {
    const { link } = await import("./link.mjs")
    const where = paths(env)
    const config = readConfig(where.config)
    const siteOrigin = pairingOrigin(env.EVERYPLACE_SERVER || config?.server || HOSTED_ORIGIN)
    const share = async (enabled) => {
      if (!config) throw new Error("This computer isn't paired, so it can't change session sharing for the account. Run everyplace pair first.")
      const answer = await post(config.server, "/api/device/share-sessions", { enabled }, config.token)
      if (answer?.enabled !== enabled) throw new UnreadableAnswer()
      const { saveSessionPolicy } = await import("./link-policy.mjs")
      saveSessionPolicy(where, config, { shareSessions: enabled }, true)
    }
    return link(argv.slice(1), { where, env, siteOrigin, log, share })
  }
  if (argv[0] === "drop") {
    throw new Error("everyplace drop was removed, because Drop now wakes sessions itself. Set it up at https://drop.vitehub.dev/docs/mentions.")
  }
  if (argv[0] === "service") {
    const { service } = await import("./service.mjs")
    const { values, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        name: { type: "string" }, data: { type: "string" }, home: { type: "string" }, label: { type: "string" }, interval: { type: "string" },
        "adopt-links-from": { type: "string", multiple: true }, "dry-run": { type: "boolean" },
      },
    })
    return service(positionals[0], values, { where: paths(env), env, log, ...serviceDeps })
  }
  if (argv[0] === "limitations") {
    const old = argv.find(arg => Object.hasOwn(movedLimitations, arg))
    if (old) throw new Error(`everyplace limitations ${old} is now everyplace ${movedLimitations[old]}.`)
  }
  const runOperation = async args => {
    // The dashboard and the docs write --profile; the operations take the id as workspace.
    const flagged = name => args.filter(arg => arg === name || arg.startsWith(`${name}=`)).length
    if (flagged("--profile") > 1 || (flagged("--profile") && flagged("--workspace"))) throw new Error("Use --profile <id> once, without --workspace.")
    const named = args.map(arg => arg === "--profile" ? "--workspace" : arg.startsWith("--profile=") ? `--workspace=${arg.slice(10)}` : arg)
    const [{ createCli }, { cliRegistry }] = await Promise.all([import("whocalls/cli"), import("./operations-cli.mjs")])
    let appPromise
    return createCli(cliRegistry, {
      context: async () => ({ app: await (appPromise ??= operationApp(paths(env))) }),
      io: { env, stdin: input, stdout: { write: chunk => log(chunk.replace(/\n$/, "")), isTTY: output.isTTY } },
    }).run(named)
  }
  if (argv[0] === "usage" || argv[0] === "decisions" || (argv[0] === "limitations" && ["fleet", "sharing"].includes(argv[1]))) return runOperation(argv)
  const poolDir = env.TELEPROXY_POOL_DIR
  const native = argv[0] === "teleproxy" && poolDir
  const runPool = async (args, poolEnv = env) => (await import("./teleproxy-commands.mjs")).poolCommand(args, poolEnv)
  if (native && argv[1] === "claude") return runPool(argv.slice(1))
  if (native && argv.length === 2 && argv[1] === "serve") {
    await (await import("./teleproxy-commands.mjs")).serve()
    // The listener keeps the process alive until a signal stops it.
    return new Promise(() => {})
  }
  if (native && argv.length === 2 && argv[1] === "t3-recover") {
    // A computer without T3 has no threads to resume.
    if (!existsSync(join(env.T3CODE_HOME || join(paths(env).home, ".t3"), "userdata", "statev2.sqlite"))) return 0
    await (await import("./teleproxy-commands.mjs")).recoverT3()
    return 0
  }
  if (argv[0] === "teleproxy" && argv[1] === "service") {
    const { values, positionals } = parseArgs({ args: argv.slice(2), allowPositionals: true, options: { "dry-run": { type: "boolean" } } })
    const [{ servicePoolDir, teleproxyService }, { claudePool }] = await Promise.all([import("./teleproxy-service.mjs"), import("./setup.mjs")])
    const where = paths(env)
    const dir = servicePoolDir({ action: positionals[0], home: where.home, xdgConfig: env.XDG_CONFIG_HOME, requested: poolDir, fallback: claudePool(where.home, env) })
    const code = teleproxyService(positionals[0], { poolDir: dir, dryRun: values["dry-run"] }, { where, env, log, ...serviceDeps })
    // Sessions pick the pool's accounts through the launcher, so it moves with the CLI that runs the pool.
    if (positionals[0] === "install" && !values["dry-run"]) await runPool(["claude", "--launcher"], { ...env, TELEPROXY_POOL_DIR: dir })
    return code
  }
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      project: { type: "string" },
      peer: { type: "string" },
      machine: { type: "string" },
      name: { type: "string" },
      login: { type: "string" },
      repo: { type: "string", multiple: true },
      file: { type: "string", multiple: true },
      allow: { type: "string", multiple: true },
      "writes-from": { type: "string" },
      "grants-from": { type: "string" },
      "access-requests": { type: "boolean" },
      prompt: { type: "string", multiple: true },
      "codex-home": { type: "string" },
      "netlify-team": { type: "string" },
      "skills-from": { type: "string" },
      "skill-files": { type: "boolean" },
      "skills-only": { type: "boolean" },
      "device-code-stdin": { type: "boolean" },
      "adopt-links-from": { type: "string", multiple: true },
      server: { type: "string" },
      workspace: { type: "string" },
      tailscale: { type: "boolean" },
      jobs: { type: "boolean" },
      actions: { type: "boolean" },
      kind: { type: "string" },
      subject: { type: "string" },
      after: { type: "string" },
      before: { type: "string" },
      limit: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      page: { type: "string" },
      choice: { type: "string", multiple: true },
      timeout: { type: "string" },
      "sample-skills": { type: "boolean" },
      "share-usage": { type: "boolean" },
      decisions: { type: "boolean" },
      workflows: { type: "boolean" },
      "session-project": { type: "string" },
      "report-limitations": { type: "boolean" },
      "fleet-limitations": { type: "boolean" },
      days: { type: "string" },
      "limitation-server": { type: "string" },
      "include-details": { type: "boolean" },
      "share-limitations": { type: "boolean" },
      "clear-limitations": { type: "boolean" },
      "limitation-tool": { type: "string", multiple: true },
      "collect-workflows": { type: "boolean" },
      "clear-workflows": { type: "boolean" },
      "share-workflows": { type: "boolean" },
      "workflow-source": { type: "string", multiple: true },
      "workflow-project": { type: "string", multiple: true },
      "workflow-tool": { type: "string", multiple: true },
      "usage-days": { type: "string" },
      "share-agent-files": { type: "boolean" },
      "reuse-pr": { type: "string", multiple: true },
      "allow-resets": { type: "boolean" },
      "teleproxy-usage": { type: "boolean" },
      "claude-fallback": { type: "boolean" },
      "manage-claude-fallback": { type: "boolean" },
      watch: { type: "boolean" },
      interval: { type: "string" },
      skill: { type: "string", multiple: true },
      profile: { type: "string", multiple: true },
      profiles: { type: "string", multiple: true },
      all: { type: "boolean" },
      out: { type: "string" },
      json: { type: "boolean" },
      probe: { type: "boolean" },
      "with-sidecars": { type: "boolean" },
      "refresh-sidecars": { type: "boolean" },
      "private-from": { type: "string" },
      "sidecars-from": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  })
  const [command, arg] = positionals
  if (values["reuse-pr"] && (command !== "webhooks" || arg !== "enable" || values["reuse-pr"].some(id => !/^wh_[a-z0-9]{1,40}$/.test(id))))
    throw new Error("Use webhooks enable --reuse-pr <webhook-id>.")
  const skillsOnly = values["skills-only"]
  if (skillsOnly && command !== "pair" && command !== "sync") throw new Error("Use --skills-only with pair or sync.")
  if (values["usage-days"] !== undefined && (command !== "sync" || !values["share-usage"] || !["30", "90"].includes(values["usage-days"])))
    throw new Error("Use --usage-days 30 or 90 with sync --share-usage.")
  const where = paths(env)

  const poolKey = env.EVERYPLACE_POOL_KEY_FILE
  const keyFile = env.EVERYPLACE_TELEPROXY_KEY_FILE || poolKey
  if (!command || values.help) {
    log(HELP)
    if (poolKey) log("  everyplace pool login <claude|codex>                         add an account on this computer")
    if (existsSync(where.teleproxyUsage)) {
      log("  everyplace usage teleproxy [--prompt-signals]                 read local Teleproxy request totals")
      log("  everyplace mcp --teleproxy-usage                           read local Teleproxy request totals")
    }
    if (keyFile || poolDir) {
      log("  everyplace teleproxy share [--watch] [--allow-resets]      share account quotas and recent request counts")
      log("  everyplace teleproxy service install|uninstall|status      run the Claude pool and T3 recovery in the background")
      if (poolDir) {
        log("  everyplace teleproxy login <claude|codex> [name] | status [claude]")
        log("  everyplace teleproxy logout <id> | logout claude <name>")
        log("  everyplace teleproxy claude [--auto | name] [args...]      rotate on quota limits or pin an account")
        log("  everyplace teleproxy claude --launcher                     install and print the Everyplace Claude launcher path")
      } else log("  everyplace teleproxy login <claude|codex>                   add an account on the primary server")
    }
    return 0
  }

  const sessionProject = values["session-project"]
  if (sessionProject !== undefined && (command !== "mcp" || !sessionProject))
    throw new Error("Use --session-project <dir> with mcp.")
  const localSearch = async project => (await import("./usage/workflow-sources.mjs")).sessionSearch({
    project, home: where.home, env: where.agentEnv, cache: join(where.data, "session-index"),
  })
  if (command === "sessions") {
    if (arg !== "search" || !values.project || positionals.length !== 3 || Object.keys(values).some(key => key !== "project"))
      throw new Error('Use everyplace sessions search --project <dir> "search phrase".')
    const search = await localSearch(values.project)
    log(JSON.stringify(search({ query: positionals[2] })))
    return 0
  }

  if (command !== "ask" && (values.choice || values.timeout !== undefined))
    throw new Error("--choice and --timeout apply only to everyplace ask.")

  if (command === "migrate") {
    if ((values.profile || values.profiles) && (values.profile?.length !== 1 || values.profiles?.length !== 1 || !values.profile[0].trim() || !values.profiles[0])) {
      throw new Error("Specify --profile <name> and --profiles <file.json> together, once each.")
    }
  } else {
    if (values.profiles) throw new Error("--profiles applies only to everyplace migrate.")
    if (values.profile) {
      if (values.profile.length !== 1 || values.workspace !== undefined) throw new Error("Use --profile <id> once, without --workspace.")
      values.workspace = values.profile[0]
      delete values.profile
    }
  }

  if (command === "teleproxy" || (command === "pool" && poolKey)) {
    const sharing = command === "teleproxy" && arg === "share" && positionals.length === 2
    if (native && !sharing && !Object.keys(values).length) return runPool(positionals.slice(1))
    if (!sharing && (arg !== "login" || positionals.length !== 3)) throw new Error(`Run everyplace ${command} login <claude|codex>.`)
    if (command === "teleproxy") {
      const config = readConfig(where.config)
      if (!config) throw new Error("Pair this server in Computers first.")
      const response = await fetch(new URL("/api/device/teleproxy", config.server), {
        headers: { authorization: `Bearer ${config.token}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok && response.status !== 403) throw new Error(toolFailure("Checking the primary server", response))
      const primary = response.ok ? (await readJson(response))?.machineId : undefined
      if (response.ok && (typeof primary !== "string" || !primary.trim())) throw new UnreadableAnswer()
      if (!response.ok || primary !== (values.machine ?? config.machineId))
        throw new Error("Check the selected primary server in Library → Teleproxy and copy a fresh command.")
      if (sharing) {
        const { shareQuotas } = await import("./teleproxy.mjs")
        return shareQuotas({ poolDir, keyFile, data: where.data, config, watch: values.watch, allowResets: values["allow-resets"],
          claudePlans: env.EVERYPLACE_CLAUDE_PLANS, antigravityFile: env.EVERYPLACE_ANTIGRAVITY_QUOTAS, post, log })
      }
      if (poolDir) return runPool(positionals.slice(1))
    }
    const { login } = await import("./pool.mjs")
    return login(positionals[2], command === "pool" ? poolKey : keyFile, output, command)
  }

  if (command !== "gateway" && (values.allow || values.prompt || values["writes-from"] !== undefined || values["grants-from"] !== undefined || values["access-requests"] !== undefined || values["netlify-team"] !== undefined || values["codex-home"] !== undefined || values["skills-from"] !== undefined || values["skill-files"] !== undefined)) {
    throw new Error("--allow, --prompt, --writes-from, --grants-from, --access-requests, --netlify-team, --codex-home, --skills-from and --skill-files apply only to everyplace gateway.")
  }
  if (command === "limitations") {
    if (positionals.length !== 1 || Object.keys(values).some(key => !["days", "limitation-server", "include-details", "page", "workspace", "server", "json"].includes(key)))
      throw new Error("Check the limitation filters and destination.")
    const { localLimitations } = await import("./usage/workflows.mjs")
    const config = readConfig(where.config)
    checkDestination(config, values)
    log(JSON.stringify(localLimitations(where, config, {
      days: Number(values.days ?? 7), page: Number(values.page ?? 1),
      server: values["limitation-server"], includeDetails: values["include-details"],
    })))
    return 0
  }
  if (values.days !== undefined || values["limitation-server"] !== undefined || values["include-details"])
    throw new Error("Use --days, --limitation-server and --include-details with limitations.")
  if (command === "usage" || command === "decisions") {
    // whocalls reads the command first, so flags typed before it move behind it.
    const at = argv.indexOf(command)
    return runOperation([...argv.slice(at), ...argv.slice(0, at)])
  }
  if (command === "actions") {
    const allowed = ["kind", "subject", "after", "before", "limit", "json"]
    if (positionals.length !== 1 || Object.keys(values).some(key => !allowed.includes(key)))
      throw new Error("Run everyplace actions [--kind <kind>] [--subject <id>] [--after <ms>] [--before <cursor>] [--limit N] [--json].")
    const { describeAction, localActions } = await import("./actions-local.mjs")
    const result = localActions(where.data, { kind: values.kind, subject: values.subject, before: values.before,
      after: values.after === undefined ? undefined : Number(values.after), limit: values.limit === undefined ? undefined : Number(values.limit) })
    if (values.json) log(JSON.stringify(result))
    else {
      if (!result.actions.length) log("No automatic actions recorded on this computer.")
      for (const row of result.actions) log(describeAction(row))
      if (result.nextCursor) log(`Older actions: --before ${result.nextCursor}`)
    }
    return 0
  }
  if ((values["claude-fallback"] || values["manage-claude-fallback"]) && command !== "mcp" && command !== "gateway")
    throw new Error("Use --claude-fallback or --manage-claude-fallback with mcp or gateway.")
  if (values.actions && command !== "mcp") throw new Error("Use --actions with mcp.")
  if (values.decisions && command !== "mcp" && command !== "gateway") throw new Error("Use --decisions with mcp or gateway.")
  if ((values.workflows || values["report-limitations"] || values["fleet-limitations"]) && command !== "mcp" && command !== "gateway")
    throw new Error("Use --workflows, --report-limitations or --fleet-limitations with mcp or gateway.")
  if ((values["share-limitations"] || values["clear-limitations"]) && command !== "workflows")
    throw new Error("Use --share-limitations or --clear-limitations with workflows.")
  if (values["limitation-tool"] && !values["share-limitations"]) throw new Error("Use --limitation-tool with --share-limitations.")
  if (values["collect-workflows"] && command !== "gateway") throw new Error("Use --collect-workflows with gateway.")
  const history = values["workflow-source"] || values["workflow-project"] || values["workflow-tool"]
  if (values["clear-workflows"] && (command !== "workflows" || history)) throw new Error("Use --clear-workflows with workflows and no history selectors.")
  const scan = history || values["share-workflows"]
  if (scan && command !== "workflows" && command !== "sync") throw new Error("Select or share workflow history with workflows or sync.")
  if (command === "workflows" && (positionals.length !== 1 || Object.keys(values).some(key =>
    !["workflow-project", "workflow-source", "workflow-tool", "share-workflows", "clear-workflows", "share-limitations", "clear-limitations", "limitation-tool", "workspace", "server", "page", "json"].includes(key))))
    throw new Error("Check the workflow selectors and destination.")
  let workflows
  let isSkillsOnly
  const loadWorkflows = async () => {
    if (workflows) return workflows
    const app = await operationApp(where, { skillsOnly })
    isSkillsOnly = app.isSkillsOnly
    workflows = await app.client(values)
    return workflows
  }
  if (command === "workflows" || values["collect-workflows"] || (command === "sync" && scan)) {
    if (command !== "sync") checkDestination(readConfig(where.config), values)
    await loadWorkflows()
    if (command === "workflows") {
      log(JSON.stringify(await workflows.refresh()))
      return 0
    }
  }
  let operations
  if (command === "mcp" || command === "gateway") {
    const grants = new Set(["workflows", "decisions", "report-limitations", "fleet-limitations", "teleproxy-usage", "claude-fallback", "manage-claude-fallback"].filter(grant => values[grant]))
    if (command === "mcp") grants.add("local-usage")
    const config = readConfig(where.config)
    checkDestination(config, values)
    if (command === "mcp" && values["share-usage"] && !config) throw new Error("Pair this computer before enabling sharing.")
    if (grants.size) {
      const app = await operationApp(where, { grants, skillsOnly, upload: command === "mcp" && values["share-usage"] ? () => uploadUsage(where, config, 30) : undefined })
      if (grants.has("manage-claude-fallback")) grants.add("claude-fallback")
      if (grants.has("fleet-limitations") || grants.has("claude-fallback")) app.checkPairing(true)
      operations = (await import("./operations.mjs")).operationsServer(app)
    }
  }
  if (command === "gateway") {
    const prepare = positionals.length === 2 && positionals[1] === "prepare"
    if ((!prepare && positionals.length !== 1) || Object.keys(values).some(key => !["allow", "prompt", "writes-from", "grants-from", "access-requests", "netlify-team", "codex-home", "skills-from", "skill-files", "decisions", "workflows", "collect-workflows", "report-limitations", "fleet-limitations", "claude-fallback", "manage-claude-fallback"].includes(key))) {
      throw new Error("Run everyplace gateway --codex-home <dir> with --allow <server.tool> or --prompt <server.tool>.")
    }
    const { serveGateway } = await import("./gateway.mjs")
    let cua, services
    const enabled = ["cua", "services"].filter(feature => existsSync(join(where.data, `${feature}-enabled`)))
    if (!prepare && values["netlify-team"] === undefined && enabled.length) {
      const files = await import("./files.mjs")
      const config = readConfig(where.config)
      const checks = makePairingChecks(where, false, files)
      const on = feature => config && enabled.includes(feature) && !checks.isSkillsOnly()
        && readFileSync(join(where.data, `${feature}-enabled`), "utf8") === files.pairingKey(config)
      if (on("services")) {
        const invoke = async (tool, args) => {
          checks.checkPairing(config, true)
          // One use can list the tools of a service first, so it gets as long as a local connection. It is not repeated.
          return post(config.server, "/api/device/services", { tool, input: args }, config.token, "error", AbortSignal.timeout(45_000)).finally(() => {
            try {
              checks.checkPairing(config, true)
            } catch (error) {
              // The service may have run the tool, but this pairing can no longer see its answer.
              if (tool === "read_service") throw new UnreadableAnswer()
              throw error
            }
          })
        }
        services = { invoke, origin: new URL(config.server).origin }
      }
      if (on("cua")) {
        cua = async () => {
          checks.checkPairing(config, true)
          const read = () => post(config.server, "/api/device/cua", {}, config.token, "error", AbortSignal.timeout(8000))
          // Only an answer from the server says anything about the pairing. A busy computer can miss one, so it is asked twice.
          const computers = await read().catch(error => {
            if (error instanceof ApiError) throw error
            return read().catch(again => {
              if (unreached(error) && unreached(again)) again.unanswered = true
              throw again
            })
          })
          checks.checkPairing(config, true)
          return computers
        }
      }
    }
    return serveGateway({ env, cua, services, workflows, operations, prepare, data: where.data, store: where.store, netlifyTeam: values["netlify-team"], home: values["codex-home"], allowed: values.allow, writesFrom: values["writes-from"], grantsFrom: values["grants-from"], accessRequests: values["access-requests"], promptGrants: values.prompt, manifest: values["skills-from"], skillFiles: values["skill-files"], input, output })
  }

  if (command === "github") {
    if (positionals.length !== 1 || Object.keys(values).some(key => key !== "login" && key !== "repo" && key !== "file")) {
      throw new Error("Run everyplace github --login <github login> --repo <owner/name>.")
    }
    const { serveGithub } = await import("./github.mjs")
    return serveGithub({ login: values.login, repo: values.repo, files: values.file, input, output })
  }

  if (values.peer !== undefined && (command !== "pair" || !values.tailscale || !/^[a-f0-9]{32}$/.test(values.peer))) {
    throw new Error("Copy the pair command from Computers in Everyplace.")
  }
  if (command === "private-files") {
    const { sendPrivateFiles } = await import("./private-files.mjs")
    return sendPrivateFiles(where, readConfig(where.config), values.workspace, input, output)
  }
  const privateFrom = values["private-from"]
  if (privateFrom !== undefined && (!(command === "sync" || command === "pair" && !values.tailscale) || (await import("fleethosts")).hostProblem(privateFrom)))
    throw new Error("Use pair or sync --private-from <trusted SSH host>.")

  let requireSkillsOnly = command === "sync" && skillsOnly
  if (command === "pair") {
    if (values.tailscale) {
      if (arg || values.name || values.server) throw new Error("Run everyplace pair --tailscale and choose the computer when asked.")
      const { pairPeer } = await import("./tailscale.mjs")
      return pairPeer({ input, output, log, post, skillsOnly, viaNpx: env.npm_command === "exec", server: HOSTED_ORIGIN, selected: values.peer, token: values.peer && readConfig(where.config)?.token })
    }
    const current = readConfig(where.config)
    const server = values.server || env.EVERYPLACE_SERVER || HOSTED_ORIGIN
    // Under npx there is no `everyplace` on the PATH, so a bare command would send the reader to "command not found".
    const cli = env.npm_command === "exec" ? npxCli(current?.server ?? server) : "everyplace"
    if (current) {
      // The Manual command run again, such as from the shell history, starts the watcher again and pairs nothing.
      if (!values.watch || current.server !== server || (values.workspace && current.workspaceId !== values.workspace)) throw new Error(`Already paired. Keep it in sync with: ${cli} sync --watch\nRun ${cli} unpair before switching profiles.`)
      log(`Already paired with ${current.workspaceName}, so its settings in Computers stay as they are. To switch profiles, run ${cli} unpair first.`)
    } else {
      const name = (values.name?.trim() || hostname()).slice(0, 80)
      if (arg) throw new Error("everyplace pair takes no code. Run it, open the page it prints and approve this computer.")
      const { devicePair, waitForApproval } = await import("./device-pair.mjs")
      // `pair --tailscale` on another computer started the request and sends its device code over SSH on stdin, so it
      // never shows in a process list.
      const paired = values["device-code-stdin"]
        ? await waitForApproval({ server, deviceCode: await readStdinLine(input), name, skillsOnly, post })
        : await devicePair({ server, name, skillsOnly, post, log })
      if (values.workspace && paired.workspaceId !== values.workspace) throw new Error(`Approved for a different profile (${paired.workspaceName}). No files synced. Remove this computer from Computers in that profile, then run the command again and approve the requested profile.`)
      if (skillsOnly && paired.skillsOnly !== true) throw new Error("Server did not confirm skills-only pairing. No files synced. Remove this computer and update the server.")
      if (paired.skillsOnly !== undefined && typeof paired.skillsOnly !== "boolean") throw new UnreadableAnswer()
      requireSkillsOnly = paired.skillsOnly === true
      const config = { server, token: paired.token, machineId: paired.machineId, workspaceId: paired.workspaceId, workspaceName: paired.workspaceName, privateFrom }
      await writeConfig(where, config)
      log(`Paired ${name} with ${paired.workspaceName}.`)
      if (!values.watch) {
        const revision = await syncOnce({ config, where, requireSkillsOnly, since: -1, applied: -1, log, env, diskCheck: checkDisk })
        if (revision < 0) return 2
        log(`Keep it in sync with: ${cli} sync --watch`)
        return 0
      }
    }
    log("Keeping it in sync. Leave this running, or press Ctrl+C to stop.")
  }

  if (command === "mcp") {
    await (await import("./usage/mcp.mjs")).serveUsage(input, output, operations, values.actions ? where.data : undefined, sessionProject && await localSearch(sessionProject))
    return 0
  }

  if (command === "unpair") {
    const config = readConfig(where.config)
    if (!config) return 0
    try {
      const answer = await post(config.server, "/api/device/unpair", {}, config.token)
      if (answer?.ok !== true) throw new UnreadableAnswer()
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) throw error
    }
    const [{ forgetLimitations }, { pairingKey }, { detach, restoreAdopted }, { syncSettings }, { preserveUnpairedPolicy }] = await Promise.all([
      import("./usage/workflows.mjs"),
      import("./files.mjs"),
      import("./apply.mjs"),
      import("./settings.mjs"),
      import("./link-policy.mjs"),
    ])
    const { noteWrites, unfinishedWrites } = await import("./files.mjs")
    const { withStoreLock } = await import("./sync-revision.mjs")
    await withStoreLock(where.data, () => noteWrites(unfinishedWrites(where.data), async () => {
      const current = readConfig(where.config)
      if (!current || pairingKey(current) !== pairingKey(config)) throw new Error("Pairing changed. Disconnect stopped.")
      if (existsSync(where.store)) {
        const backup = join(where.data, "backup-" + crypto.randomUUID())
        if ((await import("./models.mjs")).syncModels(where, {}).status !== "off") log("Check the local Codex model catalog before removing it.")
        detach(where.store)
        renameSync(where.store, backup)
        log(`Files kept in ${backup}`)
      }
      if (existsSync(where.sidecars)) {
        const backup = join(where.data, "backup-sidecars-" + crypto.randomUUID())
        renameSync(where.sidecars, backup)
        log(`Local skill files kept in ${backup}`)
      }
      restoreAdopted(where.adopted, log)
      syncSettings(where, config, "disable")
      // Without the pairing no later sync could give memory back, so a file that refuses keeps it.
      const stillOff = (await import("./memory.mjs")).syncMemory(where, true)
      if (stillOff.length) throw new Error(`Couldn't give agent memory back. Fix this, then run unpair again.\n${stillOff.join("\n")}`)
      forgetLimitations(where, config, () => {
        preserveUnpairedPolicy(where)
        unlinkSync(where.config)
      })
    }))
    log(`Disconnected from ${config.workspaceName}.`)
    return 0
  }

  if (command === "connections") {
    if (arg !== "check" || positionals.length !== 2 || Object.keys(values).some(key => !["json", "probe"].includes(key))) {
      throw new Error("Run everyplace connections check [--probe] [--json].")
    }
    const { checkConnections } = await import("./connections.mjs")
    return checkConnections(where.store, env, log, values.json, values.probe, { startupWaitMs })
  }

  if (command === "sidecars") {
    const exporting = arg === "export" && positionals.length === 3 && positionals[2]
    if (Object.keys(values).length || !(exporting || ["protect", "check"].includes(arg) && positionals.length === 2))
      throw new Error("Use sidecars protect, check or export <new directory>.")
    const config = readConfig(where.config)
    if (!config) throw new Error("Pair this computer first.")
    const { localSkills } = await import("./sidecars.mjs")
    const report = localSkills(where, config, arg, exporting ? resolve(positionals[2]) : undefined, log)
    if (!report) throw new Error("Run sync before checking local skill files.")
    log(JSON.stringify(report))
    return report.issues ? 2 : 0
  }

  if (command === "webhooks") {
    if (Object.keys(values).some(key => key !== "reuse-pr") || !["enable", "disable", "status"].includes(arg) || positionals.length !== 2)
      throw new Error("Use webhooks enable, disable or status.")
    const config = readConfig(where.config)
    if (!config) throw new Error("Pair this computer first.")
    const { installedRunners, setWebhooks, webhookSettings } = await import("./webhooks.mjs")
    if (arg !== "status") setWebhooks(where, config, arg === "enable", values["reuse-pr"])
    const found = installedRunners(env)
    const names = Object.keys(found).filter(name => found[name])
    const settings = webhookSettings(where, config)
    log(`Webhooks on this computer: ${settings ? "on" : "off"}`)
    if (settings) {
      if (settings.reuse?.length) log(`Reuse pull request sessions for: ${settings.reuse.join(", ")}`)
      log(names.length ? `Can run: ${names.join(", ")}` : "Nothing to run them with. Install T3, Claude Code or Codex.")
      log("They start while everyplace sync --watch runs, such as the installed service.")
    }
    return 0
  }

  if (command === "settings") {
    if (Object.keys(values).length || !(arg === "enable" && positionals.length === 3 && positionals[2]
      || ["check", "apply", "disable"].includes(arg) && positionals.length === 2))
      throw new Error("Use settings enable <profile>, check, apply or disable.")
    const config = readConfig(where.config)
    if (!config) throw new Error("Pair this computer first.")
    const { syncSettings } = await import("./settings.mjs")
    const status = syncSettings(where, config, arg, positionals[2])
    log("Agent settings: " + status)
    return status === "synced" || arg === "disable" && status === "off" ? 0 : 2
  }

  if (command === "status") {
    const config = readConfig(where.config)
    if (!config) {
      log("Not paired. Run: everyplace pair")
      return 1
    }
    const [files, { skillCounts }] = await Promise.all([import("./files.mjs"), import("./skill-counts.mjs")])
    log(`Profile ${config.workspaceName} on ${config.server}`)
    if (config.machineId) log(`Computer ${config.machineId}`)
    const manifest = readConfig(files.manifestFile(where.store))
    if (manifest) log(`Last sync: ${manifest.skillsOnly ? "skills only" : "full profile"}`)
    log(`Files in ${where.store}`)
    if (config.privateFrom) log(`Private skill files from ${config.privateFrom} over SSH`)
    for (const { agent, dir, mine, elsewhere, skipped, unreadable } of skillCounts(where.store, where.home)) {
      const counts = unreadable ? "unknown, no permission to open the folder" : `${mine} from Everyplace, ${elsewhere} from elsewhere${skipped ? `, ${skipped} skipped without permission to open` : ""}`
      log(`${agent[0].toUpperCase() + agent.slice(1)} skills: ${counts} (${dir})`)
    }
    const sessions = await post(config.server, "/api/device/share-sessions", {}, config.token, "error", AbortSignal.timeout(5000))
      .then(answer => {
        if (typeof answer?.enabled !== "boolean") throw new UnreadableAnswer()
        return `${answer.enabled ? "on" : "off"} for this account`
      })
      .catch(error => `unknown. ${toolFailure("Reading it", error)}`)
    log(`Session link: ${sessions}`)
    return 0
  }

  if (command === "migrate") {
    if (values["with-sidecars"] && !values.skill) throw new Error("Name each skill with --skill when including local files.")
    if (values.all && values.skill) throw new Error("Choose either --all or --skill.")
    const { describeInventory, inventory, writeBundle } = await import("./migrate.mjs")
    const report = inventory({
      home: where.home, store: where.store, env, withSidecars: values["with-sidecars"],
      profile: values.profile?.[0], profiles: values.profiles?.[0],
    })
    const selected = values.all ? report.skills.filter((skill) => !skill.problems.length).map((skill) => skill.name) : values.skill ?? []
    if (values.out && !values.skill && !values.all) throw new Error("Choose skills with --skill <name> or --all.")
    if (selected.length && !values.out) throw new Error("Choose where to write the bundle with --out <file>.")
    if (values.out) {
      const out = resolve(values.out)
      const next = report.profile
        ? "Choose the destination profile in Everyplace, then open the file in Import from Executor."
        : "Open it in your private library under Import from Executor."
      log(`Wrote ${writeBundle(report, selected, out)} skill(s) to ${out}. ${next}`)
      return 0
    }
    for (const line of values.json ? [JSON.stringify(report, null, 2)] : describeInventory(report)) log(line)
    return 0
  }

  if (command === "ask") {
    if (positionals.length !== 2 || Object.keys(values).some(key => !["choice", "timeout"].includes(key)))
      throw new Error("Run everyplace ask <question> --choice <option> --choice <option> [--timeout <seconds>].")
    const { ask } = await import("./link-activity.mjs")
    return ask(arg, values, where, log)
  }

  // `pair --watch` arrives here paired, and from here on it is `sync --watch`.
  if (command === "sync" || command === "pair") {
    const usageDays = values["share-usage"] ? Number(values["usage-days"] ?? 30) : 0
    const config = readConfig(where.config)
    if (command === "sync") checkDestination(config, values)
    if (!config) {
      log("Not paired. Run: everyplace pair")
      return 1
    }
    if (skillsOnly && command === "sync") {
      const result = await post(config.server, "/api/device/skills-only", {}, config.token)
      if (result?.skillsOnly !== true) throw new Error("Server did not confirm skills-only sync.")
    }
    if (privateFrom) config.privateFrom = privateFrom
    if (values.project) where.project = resolve(values.project)
    const adopt = (values["adopt-links-from"] ?? []).map(dir => resolve(dir))
    if (values["refresh-sidecars"] && !values["sidecars-from"]) throw new Error("Choose a trusted folder with --sidecars-from.")
    if (values["sidecars-from"]) {
      const { describeImport, importSidecars } = await import("./sidecars.mjs")
      const report = importSidecars({ from: resolve(values["sidecars-from"]), dir: where.sidecars, home: where.home, store: where.store, refresh: values["refresh-sidecars"], adopt })
      for (const line of describeImport(report, where.sidecars)) log(line)
    }
    const interval = Math.max(minIntervalMs, Number(values.interval ?? 30) * 1000)
    if (!Number.isFinite(interval)) throw new Error("Specify an interval in seconds.")
    const files = await import("./files.mjs")
    isSkillsOnly ??= makePairingChecks(where, skillsOnly, files).isSkillsOnly
    const takeHooks = async (agents) => {
      try {
        await (await import("./webhooks.mjs")).takeWebhooks({ post, config, where, env, log, agents })
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) throw error
        log("Couldn't pick up webhook deliveries. Trying again on the next poll.")
      }
    }
    let since = -1
    let applied = -1
    let failures = 0
    let restoringBundles
    const restoreController = new AbortController()
    const watchCache = values.watch ? {} : undefined
    const usageCache = values.watch ? {} : undefined
    const bundleBackoff = values.watch ? new Map() : undefined
    let lastLimitationsKey
    const folder = files.workflowFolder(where, config)
    const workflowsDbPath = join(folder, "workflows.db")
    const sharedLimitationsDbPath = join(folder, "limitations-shared.db")
    let nextRecovery = Date.now() + 30 * 60_000
    const supervisor = values.watch ? (await import("./recovery.mjs")).watcher({ where, env, log }) : undefined
    const sessionLink = values.watch
      ? (await import("./link.mjs")).linkHost({ where, env, log, siteOrigin: pairingOrigin(env.EVERYPLACE_SERVER || config.server || HOSTED_ORIGIN) })
      : undefined
    while (true) {
      if (Date.now() >= nextRecovery) {
        if (config.privateFrom || existsSync(join(where.data, "private", "skill-recovery", files.pairingKey(config)))) {
          since = -1
          if (watchCache) watchCache.conflict = undefined
        }
        nextRecovery = Date.now() + 30 * 60_000
      }
      try {
        applied = since = await syncOnce({ config, where, requireSkillsOnly, since, applied, log, env, jobs: values.jobs, tailscale: values.tailscale, shareAgentFiles: values["share-agent-files"], adopt, watchCache, hooks: values.watch ? takeHooks : undefined, terminal: !values.watch && input.isTTY && output.isTTY ? { input, output } : undefined, diskCheck: checkDisk })
        // Later polls follow changes the owner makes in Computers.
        requireSkillsOnly = false
        if (!restoringBundles && existsSync(join(where.data, "private/bundle-requests"))) {
          restoringBundles = import("./bundle-transfer.mjs")
            .then(({ retryBundles }) => retryBundles(where, config, { log, post }, restoreController.signal, bundleBackoff))
            .catch(() => log("Could not retry private bundle restores."))
            .finally(() => { restoringBundles = undefined })
          if (!values.watch) await restoringBundles
        }
        failures = 0
        let reportFailed = false
        try {
          if (usageDays) await uploadUsage(where, config, usageDays, usageCache)
        } catch (error) {
          if (error instanceof ApiError && error.status === 401) throw error
          log(toolFailure("Sharing usage", error))
          reportFailed = true
        }
        if (!isSkillsOnly() && existsSync(workflowsDbPath)) {
          const utcDay = new Date().toISOString().slice(0, 10)
          const limKey = `${watchFileStamp(workflowsDbPath)}|${watchFileStamp(workflowsDbPath + "-wal")}|${watchFileStamp(sharedLimitationsDbPath)}|${utcDay}`
          if (!values.watch || limKey !== lastLimitationsKey) {
            try {
              const client = await loadWorkflows()
              await client.syncLimitations()
              // Changes during the upload must trigger another poll.
              lastLimitationsKey = limKey
            } catch (error) {
              if (error instanceof ApiError && error.status === 401) throw new ApiError(401, "Pairing changed. Sync stopped.")
              log(toolFailure("Sharing limitation counts", error))
              reportFailed = true
            }
          }
        }
        if (scan) {
          try {
            const client = await loadWorkflows()
            await client.refresh()
          } catch (error) {
            if (error instanceof ApiError && error.status === 401) throw error
            log(toolFailure("Updating workflows", error))
            reportFailed = true
          }
        }
        if (!values.watch && reportFailed) return 1
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          restoreController.abort()
          await restoringBundles
          await sessionLink?.close()
          log(`${error.message}`)
          return 1
        }
        if (!values.watch) throw error
        // A request that failed before any answer changed nothing here. Otherwise an apply may have been cut short: fetch everything again.
        if (!error.unapplied) since = -1
        failures++
        log(`${unreached(error) ? `Could not reach ${config.server}` : "Sync failed"}, retrying (${error.message})`)
      }
      if (!values.watch) return applied < 0 ? 2 : 0
      await supervisor?.tick()
      // Not awaited: a start can take 40 seconds, and the next sync must not wait for it.
      sessionLink?.tick().catch(error => log(`Session link could not follow the last sync: ${error.message}`))
      await sleep(Math.min(interval * 2 ** failures, 5 * 60 * 1000))
    }
  }

  log(HELP)
  return 1
}
