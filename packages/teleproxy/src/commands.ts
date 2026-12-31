import { createInterface } from "node:readline/promises"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { login, privateDirectory } from "./accounts.ts"
import { claudeCommand } from "./claude.ts"
import { recoverClaude } from "./claude-rotation.ts"
import { setSubscriptionEnd, validSubscriptionEnd } from "./subscriptions.ts"
import { client } from "./control.ts"

function savedName(path: string) {
  try {
    return JSON.parse(readFileSync(path, "utf8")).localName
  } catch {
    console.error(`Skipped the Codex account in ${path}: Unreadable subscription record. Remove that file and sign in again.`)
  }
}

function accountEnds(dir: string, name: string, date: string) {
  const claude = existsSync(join(dir, "claude", name, "launch.mjs"))
  const codex = readdirSync(dir).some(file => /^codex-.+\.json$/.test(file) && savedName(join(dir, file)) === name)
  if (claude === codex) throw new Error(claude ? "Name matches a Claude and a Codex account" : "No account with that name")
  let endsAt: number | null = null
  if (date !== "none") {
    endsAt = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date + "T23:59:59.999Z") : NaN
    if (!validSubscriptionEnd(endsAt, Date.now()) || new Date(endsAt).toISOString().slice(0, 10) !== date) throw new Error("Use a future date less than 3650 days away as YYYY-MM-DD, or none")
  }
  setSubscriptionEnd(dir, (claude ? "claude:" : "codex:") + name, endsAt)
  console.log(endsAt === null ? name + " has no manual end date" : name + " ends on " + date)
  return 0
}

export async function poolCommand(args: string[], env: NodeJS.ProcessEnv) {
  const [action, provider] = args
  const dir = env.TELEPROXY_POOL_DIR
  if (!dir) throw new Error("Set TELEPROXY_POOL_DIR for pool commands")
  if (env.TELEPROXY_POOL_READ_ONLY === "1" && action !== "status") throw new Error("Read-only pool")
  if (action === "login" && args.length === 2 && (provider === "claude" || provider === "codex")) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Use a private terminal for sign-in")
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      args = [...args, (await rl.question("Account alias for quota reports (e.g. studio) > ")).trim()]
    } finally {
      rl.close()
    }
  }
  if (action === "account" && args.length === 4 && args[2] === "ends") return accountEnds(privateDirectory(dir), args[1], args[3])
  if (action === "claude" || provider === "claude") return claudeCommand(args, dir, env)
  privateDirectory(dir)
  if ((action === "recover-codex" || action === "recover-claude") && args.length === 1) {
    const lines = createInterface({ input: process.stdin })
    for await (const line of lines) {
      const input = JSON.parse(line)
      console.log(action === "recover-codex" ? await client(dir, "/recover-codex", input)
        : JSON.stringify({ ready: await recoverClaude(input, async selection => JSON.parse(await client(dir, "/claude", selection))) }))
      return 0
    }
    throw new Error("Provide a recovery request on stdin")
  }
  if (action === "login" && provider === "codex" && args.length === 3) {
    login(dir, provider, args[2])
    console.log(await client(dir, "/reload"))
  } else if (action === "status" && args.length === 1) console.log(await client(dir, "/status"))
  else if (action === "logout" && args.length === 2) console.log(await client(dir, "/logout", provider))
  else throw new Error("Use login <claude|codex> <name>, logout <id>, logout claude <name> status or account <name> ends <YYYY-MM-DD|none>")
  return 0
}
