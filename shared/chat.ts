export const chats = {
  Claude: { icon: "i-simple-icons-claude", url: "https://claude.ai/new" },
  ChatGPT: { icon: "i-simple-icons-openai", url: "https://chatgpt.com/" },
}

export function claudeConnector(name: string, url: string) {
  const params = new URLSearchParams({ modal: "add-custom-connector", connectorName: name, connectorUrl: url })
  return "https://claude.ai/customize/connectors?" + params
}

type Entry = { kind: string; name: string; body: string; version: number }

export function chatPrompt(items: Entry[], origin: string) {
  const contents = items.flatMap(item => {
    if (item.kind === "connection") return [`App to check: ${item.name}. Tell me if I need to connect it separately.`]
    if (item.kind !== "skill" && item.kind !== "instruction") return []
    return [`## ${item.name} (${item.kind}, v${item.version})\n${item.body}`]
  })
  if (!contents.length) return `Show me my Everyplace workspaces, skills and apps. If needed, help me connect ${origin}/mcp and let me sign in.`
  return [
    "Use this Everyplace selection in this chat. Ask before saving, changing settings or taking external actions.",
    ...contents,
  ].join("\n\n")
}
