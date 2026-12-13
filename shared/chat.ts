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
  if (!contents.length) return [
    "Help me use Everyplace here. If Everyplace is connected, list my enabled workspaces and ask which one to use. Then show me its skills and saved app names.",
    `Otherwise guide me through connecting ${origin}/mcp using the instructions at ${origin}/docs#connect-an-agent. Let me sign in and approve access myself. If connectors are unavailable, ask me to paste a skill instead.`,
  ].join("\n\n")
  return [
    "Use the following Everyplace selection for this conversation. Tell me what you can use and ask what I want to do. Ask before changing settings, saving anything or taking an external action. Do not claim anything is installed or synced unless verified.",
    ...contents,
  ].join("\n\n")
}
