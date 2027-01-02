import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { HOSTED_ORIGIN } from "../shared/origin.ts"

// Zips the Claude and OpenAI plugins with this deployment's MCP and docs address. Usage: node scripts/pack-plugins.mjs [out dir]
if (existsSync(".env")) process.loadEnvFile(".env")
const configured = process.env.EVERYPLACE_HOST === "cloudflare" ? HOSTED_ORIGIN : process.env.VITEHUB_PUBLIC_URL || HOSTED_ORIGIN
const origin = new URL(configured).origin
if (configured.replace(/\/$/, "") !== origin) throw new Error(`VITEHUB_PUBLIC_URL must be an origin without a path, such as https://everyplace.example.com, not ${configured}`)

const out = resolve(process.argv[2] ?? "public")
// Beside the archives, because a rename cannot cross filesystems.
const fresh = mkdtempSync(join(out, ".plugins-"))
const stage = mkdtempSync(join(tmpdir(), "everyplace-plugins-"))
try {
  cpSync("plugins/everyplace", stage, { recursive: true })
  for (const file of [".mcp.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "skills/everyplace/SKILL.md"]) {
    const path = join(stage, file)
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(HOSTED_ORIGIN, origin))
  }
  // Updating an old archive keeps files whose size and time in seconds match, even when their text changed.
  const zip = (name, ...paths) => {
    execFileSync("zip", ["-q", "-r", join(fresh, name), ...paths], { cwd: stage })
    renameSync(join(fresh, name), join(out, name))
  }
  zip("everyplace-claude.zip", ".claude-plugin", ".mcp.json", "skills")
  zip("everyplace-openai.zip", ".codex-plugin", ".mcp.json", "skills")
} finally {
  rmSync(stage, { recursive: true, force: true })
  rmSync(fresh, { recursive: true, force: true })
}
