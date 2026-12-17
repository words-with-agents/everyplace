import { t3ThreadId } from "../../shared/link-embed.ts"
import type { SessionItem } from "../composables/useLinkMachines"

const quote = (text: string) => /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`

/** The terminal command that resumes a Claude Code or Codex session in its folder, or null for an id another app runs. */
export function resumeCommand(id: string, folder: string | null) {
  const [, tool, native] = /^(claude|codex):(.+)$/.exec(id) ?? []
  if (!tool || !native) return null
  const command = tool === "claude" ? `claude --resume ${quote(native)}` : `codex resume ${quote(native)}`
  return folder ? `cd ${quote(folder)} && ${command}` : command
}

/** The listed session an id from another app names. A T3 thread is the Claude Code or Codex session its latest run uses. */
export function findSession(sessions: SessionItem[], id: string) {
  const thread = t3ThreadId(id)
  if (thread === null) return null
  return sessions.find(item => thread ? item.t3?.current && item.t3.threadId === thread : item.id === id) ?? null
}
