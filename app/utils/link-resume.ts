const quote = (text: string) => /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`

/** The terminal command that resumes a Claude Code or Codex session in its folder, or null for an id another app runs. */
export function resumeCommand(id: string, folder: string | null) {
  const [, tool, native] = /^(claude|codex):(.+)$/.exec(id) ?? []
  if (!tool || !native) return null
  const command = tool === "claude" ? `claude --resume ${quote(native)}` : `codex resume ${quote(native)}`
  return folder ? `cd ${quote(folder)} && ${command}` : command
}
