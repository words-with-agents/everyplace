export const agents = [
  { id: "codex", name: "Codex", icon: "i-simple-icons-openai", hint: "Uses ~/.agents/skills, shared with other compatible agents." },
  { id: "claude", name: "Claude Code", icon: "i-simple-icons-claudecode", hint: "Uses ~/.claude/skills." },
] as const

export type Agent = typeof agents[number]["id"]
