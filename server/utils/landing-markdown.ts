import { connectCommand, objects, page, questions, repeats, skills, ways } from "../../app/components/landing/copy.ts"

export function landingMarkdown(origin: string) {
  return [
    `# Everyplace — ${page.heading.join(" ")}`,
    page.hero,
    `[${page.cta}](${origin}/dashboard) · ${page.signup}`,
    `## ${page.setupHeading}`,
    page.setupIntro,
    page.setupConnection,
    `[Sign in](${origin}/dashboard) · [Connections](${origin}/connections) · [${page.setupLink}](${origin}/index.md)`,
    `## Help someone set up their Everyplace account

For “Set up my Everyplace”, start with the account. If Everyplace is already connected, call \`list_workspaces\` to check which profiles you can see. An empty list means no profile is available to this agent. It does not prove the person needs a new account.

If you cannot see their profile or this chat has no connector, give them the [sign-in link](${origin}/dashboard) straight away. They can open it on a phone and sign in themselves. Never ask for passwords, tokens or pairing codes in chat. Ask them to confirm they see **Personal** or their intended profile. On “How do you use AI?” they can choose **Skip for now** to go straight to their profile.

Ask what they want to do first, for example “Which app would you like your assistant to use, or is there a task you want it to remember?” Guide them one step at a time. Check the result before saying setup is complete.

### Use an app through MCP

If Everyplace offers \`search_services\` and the person wants to use a service here, search for it by name. Explain that Everyplace stores hosted service credentials encrypted on its servers so the assistant can use the service while their computer is off. Give them the returned sign-in or approval link. Once they confirm, use \`read_service\` to check a permitted read.

To set up an app directly in another client, open [Connections](${origin}/connections) and choose **Search apps** or, if you already have connections, **Add connection** (+). Choose **Add custom connection** for a trusted HTTPS address. For example, check Linear’s address (https://mcp.linear.app/mcp) and choose **Add connection**. Open the saved connection, choose **Copy MCP configuration**, add it to the target client and sign in to that service there. Verify the account with a read-only request such as looking up a known issue. A saved name alone grants no access.

### Connect an assistant to Everyplace

If the client supports remote MCP with OAuth, add \`${origin}/mcp\` as Everyplace. Follow [Connect an agent](${origin}/docs#connect-an-agent). Choose **Set up Personal** if prompted. If you have no profile and see no setup button, create a profile in the [dashboard](${origin}/dashboard) first, then restart sign-in. With hosted services enabled, expand the library section if collapsed. Select **Read only** for the intended profile before choosing **Connect** or **Allow access**. This choice applies to all authorised agents. **Read and publish** also allows changes that can reach paired computers.

Verify with \`list_workspaces\`, then \`list_connections\` for saved app names or \`search_skills\` for skills and instructions. Pass the chosen profile id. If a profile is missing, check **Library settings → Agent access** and refresh the client’s tools. If this chat lacks connectors, continue in the dashboard. The person can save connections now and use them later in a compatible client.

### Remember a task

Open [Add skill](${origin}/skills/new), pick an example or **Write or import**, and review it before saving. For a chat without MCP, paste only the instructions you want to share. Try a new input and check the reply against the steps. A pasted copy stays as it was.

### Sync a computer

Open [Computers](${origin}/computers) → **Add computer**. With Node.js 22.20 or newer, run the displayed manual pairing command on that computer. Compare the codes on the device and in the browser before approving the profile. **Skills only** excludes connections and instructions. Leave the command running and check the computer appears online. For project connections, follow the [project setup guide](${origin}/docs#project-configuration) in a trusted checkout and authorise each app separately.`,
    `## ${page.repeatHeading}`,
    page.repeat,
    ...objects.map(item => `- **${item.name}** — ${item.line}`),
    ...repeats.map(item => `**${item.when}** — ${item.text}`),
    `## ${page.demoHeading}`,
    page.demo,
    ...skills.flatMap(skill => [
      `### ${skill.tab}\n\n${skill.task}\n\n${skill.when}`,
      skill.steps.map((line, i) => `${i + 1}. ${line}`).join("\n"),
      `> ${skill.ask}`,
      page.example,
      ...skill.reply.map(part => part.lines ? [`**${part.title}**`, ...part.lines.map(line => "- " + line)].join("\n") : part.text),
    ]),
    `## ${page.drawersHeading}`,
    page.drawers,
    `## ${page.waysTitle}`,
    page.waysIntro,
    ...ways.map(way => `### ${way.name}\n\n${way.line}\n\n${way.best}`),
    `## ${page.developersHeading}`,
    `${page.developers} \`~/.claude/skills\` and \`~/.agents/skills\` ${page.developersEnd}`,
    `[Read the docs](${origin}/docs) · [View on GitHub](https://github.com/words-with-agents/everyplace) · [Browse plugin catalogue](${origin}/catalog)`,
    `### ${page.commandHeading}`,
    `    ${connectCommand(origin)}`,
    "In Claude Code, open `/mcp`, choose Everyplace and authenticate. For Codex, run the following commands and complete sign-in in the browser.",
    `    codex mcp add everyplace --url ${origin}/mcp\n    codex mcp login everyplace`,
    `Restart the client and [check the connection](${origin}/docs#check-the-connection).`,
    `## ${page.faqHeading}`,
    ...questions.map(([question, answer]) => `### ${question}\n\n${answer}`),
    `## ${page.closeTitle}`,
    page.closeLine,
    `[${page.cta}](${origin}/dashboard)`,
    page.footer,
    `[Privacy](${origin}/privacy) · [Terms](${origin}/terms)`,
  ].join("\n\n") + "\n"
}
