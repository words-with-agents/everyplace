import { createInterface } from "node:readline/promises"
import { login, privateDirectory } from "./accounts.ts"
import { claudeCommand } from "./claude.ts"
import { client } from "./control.ts"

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
  if (action === "claude" || provider === "claude") return claudeCommand(args, dir, env)
  privateDirectory(dir)
  if (action === "recover-codex" && args.length === 1) {
    const lines = createInterface({ input: process.stdin })
    for await (const line of lines) {
      console.log(await client(dir, "/recover-codex", JSON.parse(line)))
      return 0
    }
    throw new Error("Provide a Codex recovery request on stdin")
  }
  if (action === "login" && provider === "codex" && args.length === 3) {
    login(dir, provider, args[2])
    console.log(await client(dir, "/reload"))
  } else if (action === "status" && args.length === 1) console.log(await client(dir, "/status"))
  else if (action === "logout" && args.length === 2) console.log(await client(dir, "/logout", provider))
  else throw new Error("Use login <claude|codex> <name>, logout <id>, logout claude <name> or status")
  return 0
}
