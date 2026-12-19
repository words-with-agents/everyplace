import { execFileSync } from "node:child_process"

/** `owner/repo` for a folder's `origin` remote, or undefined when it has none or is not on a host with that shape. */
export function remoteSlug(dir) {
  let url
  try {
    url = execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim()
  } catch {
    return
  }
  return /[/:]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/.exec(url)?.[1].toLowerCase()
}

/** Where a project keeps skills for each agent. Antigravity has no project folder. */
export const projectSkillDirs = { claude: ".claude/skills", codex: ".agents/skills" }
