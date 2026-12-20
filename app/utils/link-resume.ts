import { parseThread } from "@everyplace/t3-threads/links"
import type { SessionItem } from "../composables/useLinkMachines"

const quote = (text: string) => /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`

/** The terminal command that resumes a Claude Code or Codex session in its folder, or null for an id another app runs. */
export function resumeCommand(id: string, folder: string | null) {
  const [, tool, native] = /^(claude|codex):(.+)$/.exec(id) ?? []
  if (!tool || !native) return null
  const command = tool === "claude" ? `claude --resume ${quote(native)}` : `codex resume ${quote(native)}`
  return folder ? `cd ${quote(folder)} && ${command}` : command
}

/** Whether the machine can look an id up by itself: a Claude Code, Codex or Antigravity id. A T3 thread names a session only through the list, and a frame may name none or an id the machine would refuse. */
export const asksById = (id: string) => /^(claude|codex|antigravity):./.test(id)

/** The listed session an id from another app names. A T3 thread is the Claude Code or Codex session its latest run uses. */
export function findSession(sessions: SessionItem[], id: string) {
  const ref = parseThread(id)
  if (!ref) return sessions.find(item => item.id === id) ?? null
  return sessions.find(({ t3 }) => t3?.current && t3.threadId === ref.threadId
    && (!ref.environmentId || ref.environmentId === t3.environmentId)) ?? null
}
