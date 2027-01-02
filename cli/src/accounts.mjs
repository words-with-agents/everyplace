import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { is } from "valibot"
import { AccountSelection, accountAlias, linkSharedHome } from "./shared.mjs"
import { UnreadableAnswer } from "./usage/failure.mjs"
import { writeFile } from "./files.mjs"
import { codexPoolAccounts, poolAccounts } from "./setup.mjs"

const selectionFile = pool => join(pool, "selection.json")
const codexSource = new URL("./codex-launch.mjs", import.meta.url)

function codexLauncherScript() {
  const text = readFileSync(codexSource, "utf8")
  // In a packed CLI, esbuild bundles codex-shadow into codex-launch.mjs.
  // In a source checkout, resolve both imports so the copied launcher runs from any pool folder.
  return text.replace(
    /from\s+"(\.\.\/[^"]+|smol-toml)"/g,
    (_, spec) => `from ${JSON.stringify(import.meta.resolve(spec))}`,
  )
}

/** Installs or updates `<pool>/codex/launch.mjs` as a standalone executable script. */
export function installCodexLauncher(pool) {
  mkdirSync(pool, { recursive: true, mode: 0o700 })
  const dir = join(pool, "codex")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, "launch.mjs")
  writeFile(target, codexLauncherScript(), 0o700)
  return target
}

/** The accounts this computer is fixed to. A provider that is missing uses Auto. */
export function readSelection(pool) {
  try {
    const selection = JSON.parse(readFileSync(selectionFile(pool), "utf8"))
    return is(AccountSelection, selection) ? selection : {}
  } catch (error) {
    if (error.code && error.code !== "ENOENT") throw new Error(`Could not read the account choice in ${selectionFile(pool)}. Check the file's permissions, then retry.`)
    return {}
  }
}

/** Keeps the launchers' file the same as the pick Everyplace holds. A computer that never made a pick gets no file. */
export async function saveSelection(pool, selection) {
  if (!is(AccountSelection, selection)) return
  if (selection.claude) (await import("./ensure-claude-launcher.mjs")).ensureClaudeLauncher(pool)
  const text = JSON.stringify(selection)
  const file = selectionFile(pool)
  const current = existsSync(file) ? readFileSync(file, "utf8") : undefined
  if (current === text || (current === undefined && text === "{}")) return
  writeFile(file, text)
}

function defaultCodexLogin(shadow, env) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("Use a private terminal for Codex sign-in.")
  const clean = { ...env }
  for (const key of Object.keys(clean)) {
    if (/^(OPENAI_BASE_URL|TELEPROXY_|EVERYPLACE_(POOL|TELEPROXY)_)/.test(key)) delete clean[key]
  }
  const result = spawnSync("codex", ["login", "--device-auth", "-c", 'cli_auth_credentials_store="file"'], {
    stdio: "inherit",
    env: { ...clean, CODEX_HOME: shadow },
    cwd: shadow,
  })
  if (result.error) throw result.error
  return result.status ?? 1
}

const USAGE = "Use everyplace accounts, everyplace accounts use <claude|codex> <name|auto>, everyplace accounts login|logout <claude|codex> <name>, or everyplace accounts codex --launcher."

/** Manages per-computer account picks and manual Codex shadow-home accounts. */
export async function accounts(argv, { pool, config, post, log, runPool, refresh, home = homedir(), env = process.env, codexLogin = defaultCodexLogin }) {
  if (!argv.length) {
    const claudeSignedIn = poolAccounts(pool) ?? []
    const codexSignedIn = codexPoolAccounts(pool) ?? []
    const current = readSelection(pool)
    if (!claudeSignedIn.length && !codexSignedIn.length && !current.claude && !current.codex) {
      log("No accounts signed in on this computer. To sign in, run one of:\n  everyplace accounts login claude work\n  everyplace accounts login codex work")
      return 0
    }
    log(`claude: ${current.claude ?? "auto"}${claudeSignedIn.length ? `  (signed in: ${claudeSignedIn.join(", ")})` : ""}`)
    if (codexSignedIn.length || current.codex) {
      log(`codex: ${current.codex ?? "auto"}${codexSignedIn.length ? `  (signed in: ${codexSignedIn.join(", ")})` : ""}`)
    }
    return 0
  }
  const [action, provider, choice] = argv
  if (argv.length === 3 && provider === "claude" && (action === "login" || action === "logout")) {
    if (!is(accountAlias, choice)) throw new Error("Use an account name such as max-1.")
    return runPool([action, "claude", choice], pool)
  }
  if (action === "codex" && provider === "--launcher" && argv.length === 2) {
    log(installCodexLauncher(pool))
    return 0
  }
  if (action === "login" && provider === "codex" && argv.length === 3) {
    if (!is(accountAlias, choice)) throw new Error("Use an account name such as work or personal.")
    if (existsSync(join(pool, `codex-${choice}.json`)))
      throw new Error(`Teleproxy already has a Codex account named ${choice}. Choose another name.`)
    mkdirSync(pool, { recursive: true, mode: 0o700 })
    const shadow = join(pool, "codex", choice)
    const authFile = join(shadow, "auth.json")
    if (lstatSync(authFile, { throwIfNoEntry: false }))
      throw new Error("Use an unused Codex account name or sign out first.")
    const shared = env.CODEX_HOME && dirname(resolve(env.CODEX_HOME)) !== resolve(pool, "codex")
      ? resolve(env.CODEX_HOME)
      : join(home, ".codex")
    await linkSharedHome(shared, shadow)
    const status = await codexLogin(shadow, env)
    if (status !== 0) return status
    const auth = lstatSync(authFile, { throwIfNoEntry: false })
    if (!auth?.isFile() || auth.nlink > 1)
      throw new Error("Codex sign-in did not create a private auth.json in the shadow home.")
    const launcher = installCodexLauncher(pool)
    log(`Everyplace Codex launcher: ${launcher}\nThis Codex account: ${choice}`)
    return 0
  }
  if (action === "logout" && provider === "codex" && argv.length === 3) {
    if (!is(accountAlias, choice)) throw new Error("Use an account name such as work or personal.")
    const authFile = join(pool, "codex", choice, "auth.json")
    const auth = lstatSync(authFile, { throwIfNoEntry: false })
    if (!auth?.isFile()) throw new Error("Sign in to this Codex account first.")
    unlinkSync(authFile)
    log(`Signed out Codex account ${choice}.`)
    return 0
  }
  if (argv.length !== 3 || action !== "use" || (provider !== "claude" && provider !== "codex"))
    throw new Error(USAGE)
  const label = provider === "claude" ? "Claude" : "Codex"
  if (choice !== "auto") {
    if (!is(accountAlias, choice)) throw new Error("Use auto or an account name such as max-1.")
    const signedIn = provider === "claude" ? poolAccounts(pool) : codexPoolAccounts(pool)
    if (!signedIn?.includes(choice))
      throw new Error(`No ${label} account named ${choice} is signed in on this computer. Run everyplace accounts login ${provider} ${choice}`)
  }
  const { [provider]: _, ...others } = readSelection(pool)
  let next = choice === "auto" ? others : { ...others, [provider]: choice }
  // The server keeps the pick, so the Everyplace page and this terminal show the same account.
  if (config) {
    const select = () => post(config.server, "/api/device/account-selection", { provider, choice }, config.token, "error", AbortSignal.timeout(10_000))
    try {
      next = (await select())?.accountSelection
    } catch (error) {
      // Without a watcher the server may still have the pool from before login.
      if (choice === "auto" || error.status !== 422) throw error
      await refresh()
      next = (await select())?.accountSelection
    }
    if (!is(AccountSelection, next) || next[provider] !== (choice === "auto" ? undefined : choice)) throw new UnreadableAnswer()
  }
  await saveSelection(pool, next)
  log(choice === "auto"
    ? (provider === "claude" ? "Claude rotates on this computer again." : "Codex uses default routing on this computer again.")
    : `${label} uses ${choice} on new sessions.`)
  return 0
}
