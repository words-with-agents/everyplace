const skillAgents = [
  { id: "codex", name: "Codex", icon: "i-simple-icons-openai", hint: "Uses ~/.agents/skills, shared with other compatible agents." },
  { id: "claude", name: "Claude Code", icon: "i-simple-icons-claudecode", hint: "Uses ~/.claude/skills." },
] as const

/**
 * The agents Everyplace reaches on a computer. Skills and connections reach `skillAgents`; workspace
 * instructions reach each one's global instruction file. The CLI keeps the same ids in
 * cli/src/agent-files.mjs, with the loadsheet id of each.
 */
export const agents = [
  ...skillAgents,
  { id: "gemini", name: "Gemini CLI", icon: "i-simple-icons-googlegemini" },
  { id: "antigravity", name: "Antigravity", icon: "i-simple-icons-google" },
] as const

export { skillAgents }
export type Agent = typeof agents[number]["id"]
export type SkillAgent = typeof skillAgents[number]["id"]
export const agentIds = agents.map(agent => agent.id) as [Agent, ...Agent[]]
