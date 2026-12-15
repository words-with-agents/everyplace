import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isPrivateDirectory, privateDirectory } from "./accounts.ts"
import { claudeEnvironment, quota, quote, refreshStatusLine, runClaude, runPoolClaude, snapshot } from "./claude-launch.mjs"
import { remaining, type Window } from "./routing.ts"

const label = /^[a-z0-9][a-z0-9_-]{0,47}$/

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
}

export function claudeProfiles(dir: string): ClaudeProfile[] {
  const root = join(privateDirectory(dir), "claude")
  if (!isPrivateDirectory(root)) return []
  const now = Date.now()
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isDirectory() || !label.test(entry.name)) return []
    const home = join(root, entry.name)
    if (!isPrivateDirectory(home)) return []
    const executable = join(home, "launch.mjs")
    const file = lstatSync(executable, { throwIfNoEntry: false })
    if (!file?.isFile()) return []
    const registration = createHash("sha256").update(JSON.stringify([entry.name, file.ino, file.birthtimeMs])).digest("hex")
    const { models, ...limits } = quota(home, now)
    return [{ name: entry.name, home, executable, registration, ...limits, models: new Map<string, Window>(Object.entries(models ?? {})) }]
  }).sort((a, b) => {
    const x = remaining(a, now), y = remaining(b, now)
    return Number(!x.left) - Number(!y.left) || x.reset - y.reset || a.name.localeCompare(b.name)
  })
}

function autoLauncher(root: string) {
  const path = join(root, "auto.mjs")
  const tmp = path + "." + randomUUID()
  copyFileSync(new URL("./claude-launch.mjs", import.meta.url), tmp, constants.COPYFILE_EXCL)
  chmodSync(tmp, 0o700)
  renameSync(tmp, path)
  return path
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
      for (const { home } of claudeProfiles(dir)) refreshStatusLine(home)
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
  if (action === "login" && registered) throw new Error("Use an unused profile name or sign out first")
  if (action !== "login" && !registered?.isFile()) throw new Error("Sign in to this Claude profile first")
  if (run) return runClaude(home, args.slice(2), env)
  const settings = join(home, "settings.json")
  if (action === "login" && !existsSync(settings)) {
    const statusLine = { type: "command", command: quote(executable) + " --teleproxy-status-line" }
    const config = { forceLoginMethod: "claudeai", autoContinueAtUsageLimit: true, statusLine,
      promptCacheTtl: "1h", subagentPromptCacheTtl: "1h" }
    writeFileSync(settings, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" })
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
    console.log(`Automatic rotation: ${autoLauncher(root)}\nThis profile: ${executable}`)
  }
  return 0
}
