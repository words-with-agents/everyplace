import { chatUrls } from "@everyplace/ai-plugins"
export { claudeConnector } from "@everyplace/ai-plugins"

export const chats = {
  Claude: { icon: "i-simple-icons-claude", url: chatUrls.Claude },
  ChatGPT: { icon: "i-simple-icons-openai", url: chatUrls.ChatGPT },
}

type Entry = { kind: string; name: string; body: string; version: number }

export function chatPrompt(items: Entry[], origin: string) {
  const contents = items.flatMap(item => {
    if (item.kind === "connection") return [`App to check: ${item.name}. Tell me if I need to connect it separately.`]
    if (item.kind !== "skill" && item.kind !== "instruction") return []
    return [`## ${item.name} (${item.kind}, v${item.version})\n${item.body}`]
  })
  if (!contents.length) return `Show me my Everyplace profiles, skills and apps. If needed, help me connect ${origin}/mcp and let me sign in.`
  return [
    "Use this Everyplace selection in this chat. Ask before saving, changing settings or taking external actions.",
    ...contents,
  ].join("\n\n")
}
