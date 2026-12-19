import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { is } from "valibot"
import { AccountSelection, accountAlias } from "./shared.mjs"
import { writeFile } from "./files.mjs"
import { linkSharedHome, sharedCodexHome } from "./codex-launch.mjs"
import { poolAccounts, poolCodexAccounts } from "./setup.mjs"

const selectionFile = pool => join(pool, "selection.json")

/** The accounts this computer is fixed to. A provider that is missing rotates (Auto). */
export function readSelection(pool) {
  try {
    const selection = JSON.parse(readFileSync(selectionFile(pool), "utf8"))
    return is(AccountSelection, selection) ? selection : {}
  } catch {
    return {}
  }
}

/** Keeps the launchers' file the same as the pick Everyplace holds. A computer that never made a pick gets no file. */
export function saveSelection(pool, selection) {
  if (!is(AccountSelection, selection)) return
  const text = JSON.stringify(selection)
  const file = selectionFile(pool)
  const current = existsSync(file) ? readFileSync(file, "utf8") : undefined
  if (current === text || (current === undefined && text === "{}")) return
  writeFile(file, text)
}

/** Copies the Codex launcher into the pool, so the path Codex is started from stays the same across CLI upgrades. */
export function installCodexLauncher(pool) {
  const launcher = join(pool, "codex", "launch.mjs")
  const source = readFileSync(new URL("./codex-launch.mjs", import.meta.url), "utf8")
  mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 })
  if (!existsSync(launcher) || readFileSync(launcher, "utf8") !== source) writeFileSync(launcher, source, { mode: 0o700 })
  chmodSync(launcher, 0o700)
  return launcher
}

const runCodex = (args, env) => spawnSync("codex", args, { env, stdio: "inherit" }).status ?? 1

function codexSignIn(action, alias, pool, { env, run, log }) {
  const home = join(pool, "codex", alias)
  if (action === "logout") return existsSync(home) ? run(["logout"], { ...env, CODEX_HOME: home }) : 0
  // Teleproxy's own Codex accounts renew their sign-in in the service. One sign-in can't live in both places.
  if (existsSync(join(pool, `codex-${alias}.json`))) throw new Error(`Teleproxy already has a Codex account named ${alias}. Choose another name.`)
  linkSharedHome(sharedCodexHome(env), home)
  const code = run(["login", "--device-auth", "-c", 'cli_auth_credentials_store="file"'], { ...env, CODEX_HOME: home })
  if (code === 0) log(`Point the Codex executable at ${installCodexLauncher(pool)} to use the account picked for this computer.`)
  return code
}

const providers = { claude: "Claude", codex: "Codex" }
const usage = "Use everyplace accounts, everyplace accounts use claude|codex <name|auto>, or everyplace accounts login|logout claude|codex <name>."

/** `everyplace accounts` shows the pick. `accounts use <provider> <name|auto>` changes it. `login` and `logout` add or remove an account without the Teleproxy service. */
export async function accounts(argv, { pool, config, post, log, runPool, env = process.env, run = runCodex }) {
  const signedIn = { claude: poolAccounts(pool) ?? [], codex: poolCodexAccounts(pool) ?? [] }
  const current = readSelection(pool)
  if (!argv.length) {
    for (const provider of Object.keys(providers))
      log(`${provider}: ${current[provider] ?? "auto"}${signedIn[provider].length ? `  (signed in: ${signedIn[provider].join(", ")})` : ""}`)
    return 0
  }
  const [action, provider, choice] = argv
  if (argv.length !== 3 || !Object.hasOwn(providers, provider)) throw new Error(usage)
  const name = providers[provider]
  if (action === "login" || action === "logout") {
    if (!is(accountAlias, choice)) throw new Error("Use an account name such as max-1.")
    return provider === "claude" ? runPool([action, "claude", choice], pool) : codexSignIn(action, choice, pool, { env, run, log })
  }
  if (action !== "use") throw new Error(usage)
  if (choice !== "auto") {
    if (!is(accountAlias, choice)) throw new Error("Use auto or an account name such as max-1.")
    if (!signedIn[provider].includes(choice)) throw new Error(`No ${name} account named ${choice} is signed in on this computer.`)
  }
  const { [provider]: _, ...others } = current
  const next = choice === "auto" ? others : { ...others, [provider]: choice }
  // The server keeps the pick, so the Everyplace page and this terminal show the same account.
  if (config) await post(config.server, "/api/device/account-selection", next, config.token, "error", AbortSignal.timeout(10_000))
  saveSelection(pool, next)
  const auto = provider === "claude" ? "Claude rotates on this computer again." : "Codex uses its usual sign-in on this computer again."
  log(choice === "auto" ? auto : `${name} uses ${choice} on new sessions.`)
  if (provider === "codex" && choice !== "auto") log(`Codex uses it when started from ${installCodexLauncher(pool)}.`)
  return 0
}
