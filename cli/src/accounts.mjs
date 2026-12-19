import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { is } from "valibot"
import { AccountSelection, accountAlias } from "./shared.mjs"
import { writeFile } from "./files.mjs"
import { poolAccounts } from "./setup.mjs"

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

/** `everyplace accounts` shows the pick. `accounts use claude <name|auto>` changes it. `login` and `logout` add or remove an account without the Teleproxy service. */
export async function accounts(argv, { pool, config, post, log, runPool }) {
  const signedIn = poolAccounts(pool) ?? []
  if (!argv.length) {
    log(`claude: ${readSelection(pool).claude ?? "auto"}${signedIn.length ? `  (signed in: ${signedIn.join(", ")})` : ""}`)
    return 0
  }
  const [action, provider, choice] = argv
  if (argv.length === 3 && provider === "claude" && (action === "login" || action === "logout")) {
    if (!is(accountAlias, choice)) throw new Error("Use an account name such as max-1.")
    return runPool([action, "claude", choice], pool)
  }
  if (argv.length !== 3 || action !== "use" || provider !== "claude") throw new Error("Use everyplace accounts, everyplace accounts use claude <name|auto>, or everyplace accounts login|logout claude <name>.")
  if (choice !== "auto") {
    if (!is(accountAlias, choice)) throw new Error("Use auto or an account name such as max-1.")
    if (!signedIn.includes(choice)) throw new Error(`No Claude account named ${choice} is signed in on this computer.`)
  }
  const next = choice === "auto" ? {} : { claude: choice }
  // The server keeps the pick, so the Everyplace page and this terminal show the same account.
  if (config) await post(config.server, "/api/device/account-selection", next, config.token, "error", AbortSignal.timeout(10_000))
  saveSelection(pool, next)
  log(choice === "auto" ? "Claude rotates on this computer again." : `Claude uses ${choice} on new sessions.`)
  return 0
}
