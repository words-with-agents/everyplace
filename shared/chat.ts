import { chatUrls, claudeConnector } from "@everyplace/ai-plugins"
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

// eslint-disable-next-line glosslint/avoid -- the person looks for the words that ChatGPT has on its button
const CHATGPT_BUTTON = "Add custom MCP server"

/**
 * The one text that a person pastes in any assistant to use their online services from it. It is the same for everybody
 * and holds no key: the assistant finds out by itself which of these steps fit it.
 */
export function assistantPrompt(origin: string) {
  const address = `${origin}/mcp`
  return `Help me use my online services from here with Everyplace: ${address}

1. Add that address as "everyplace".
   - If you are Claude Code: run \`claude mcp add --transport http --scope user everyplace ${address}\`. Then I close you, open you again, type /mcp, choose everyplace and choose Authenticate. I sign in on the page that opens.
   - If you are Codex: run \`codex mcp add everyplace --url ${address}\`. It opens a page where I sign in. You get the tools only after I close you and open you again, so tell me that too.
   - If you can't run commands, I add it myself, choose Connect if I see it and sign in on the page that opens. In Claude, this link does it: ${claudeConnector("Everyplace", address)} .
   - In ChatGPT, a free account can't do this and not every paid plan can, so tell me that before anything else. In the browser I open https://chatgpt.com/plugins, choose the plus button and ${CHATGPT_BUTTON}. The name is Everyplace and the address is ${address} and no other. I accept the warning, choose Create as a plugin and then Install.
2. Then I open ${origin}/services?connect=NAME and sign in if the service is listed with an address. Then I choose Allow. If the page asks for an address, ask me for the service’s published MCP address. Put the name of the service there instead of NAME, or its address if I gave you one. URL-encode the name or address as one query value. Never guess an address, and don't connect the service anywhere else.
3. Tell me all that I have to do for 1 and 2, in that order, in one short message with every button, link and text. Start it with "You do this once, so that I can look into your services." In Claude Code or Codex, end it with "After you restart, resume this conversation and write ok. In a new conversation, ask Everyplace your original question again." In Claude, end it with "When you finish, write just ok." In ChatGPT, end it with "When you finish, start a new chat, type @, choose Everyplace and say what you want."
4. Then use the Everyplace tools to do what I want. If they give you a link, show it to me: I decide there, come back and write "ok".

Never ask me for passwords, keys or codes in this chat. Use short sentences and everyday words.

What I want: `
}
