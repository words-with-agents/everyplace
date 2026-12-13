import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { HOSTED_ORIGIN } from "../shared/origin.ts"

// Zips the Claude and OpenAI plugins with this deployment's MCP and docs address. Usage: node scripts/pack-plugins.mjs [out dir]
if (existsSync(".env")) process.loadEnvFile(".env")
const configured = process.env.LOADOUT_HOST === "cloudflare" ? HOSTED_ORIGIN : process.env.VITEHUB_PUBLIC_URL || HOSTED_ORIGIN
const origin = new URL(configured).origin
if (configured.replace(/\/$/, "") !== origin) throw new Error(`VITEHUB_PUBLIC_URL must be an origin without a path, such as https://loadout.example.com, not ${configured}`)

const out = resolve(process.argv[2] ?? "public")
const stage = mkdtempSync(join(tmpdir(), "loadout-plugins-"))
try {
  cpSync("plugins/loadout", stage, { recursive: true })
  for (const file of [".mcp.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "skills/loadout/SKILL.md"]) {
    const path = join(stage, file)
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(HOSTED_ORIGIN, origin))
  }
  const zip = (name, ...paths) => execFileSync("zip", ["-q", "-FS", "-r", join(out, name), ...paths], { cwd: stage })
  zip("loadout-claude.zip", ".claude-plugin", ".mcp.json", "skills")
  zip("loadout-openai.zip", ".codex-plugin", ".mcp.json", "skills")
} finally {
  rmSync(stage, { recursive: true, force: true })
}
