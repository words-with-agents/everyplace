# Everyplace homepage

**Status: draft**
**Lead:** product-led
**Added:** Problems, after Hero.
**Left out:** Trust line, promise strip, features, showcase, numbers, comparison, testimonials, pricing, FAQ and footer.

## 01. Nav
<!-- Layout: nav -->

Everyplace

## 02. Hero
<!-- Layout: split -->
<!-- Headline break after the first sentence. -->

# One setup. Any agent.

Keep your skills, instructions and app connections in one place. Take them with you when you switch agents, AI providers or computers.

**CTA:** [See how it works](https://everyplace.dev/docs)

> **Visual:** Everyplace routing skills, instructions and connections to five clients.

<!-- Hero diagram detail: centered jade Rutas hub, with no bottom caption or status bar.
Left (3 inputs):
- Skills: GitHub, npm, SKILL.md, Web
- Instructions: pnpm test, pnpm lint
- Connections: GitHub, Linear, Notion, Slack, Figma, Google Drive
Right (5 clients):
- Claude Code: Auto-sync
- Codex: Auto-sync
- ChatGPT: MCP or paste
- Microsoft Copilot: Copy & paste
- MCP clients: Everyplace MCP
Notes: Microsoft Copilot is copy & paste only (no native connection implied); each agent still requires its own sign-in for connected apps. -->

## 17. Problems
<!-- Layout: problem · cards -->

## What breaks when every agent has its own setup

### Skills fall out of sync

Edit a skill on your laptop and your desktop still runs the old version. To update the other machine, you copy the file by hand.

> **Visual:** Different versions of one skill on laptop and desktop.

### Buried configs and too many MCPs

When you set up a second AI client, you dig through scattered config files to see your settings, then register individual MCP servers all over again.

> **Visual:** Scattered config files and multiple MCPs across clients.

### Every teammate starts from scratch

You paste a review skill into Slack so the team can copy it. When a teammate needs a new MCP, you configure permissions again.

> **Visual:** Manual skill sharing between teammates and separate app sign-ins.

## 06. How it works
<!-- Layout: cards -->

## From ChatGPT to Claude Code

ChatGPT helped you spot a checkout bug. Clicking twice could place two orders. Take that lesson into your next code review.

### Start in ChatGPT

Ask ChatGPT to turn the review into a checklist. Keep the checks for double clicks and retries. Leave out customer details.

> **Visual:** A ChatGPT conversation with the request to make a checklist and two checks for double clicks and retries. (file: visuals/chatgpt.svg)

### Save it in Everyplace

Paste the checklist into a new skill. Add your project’s test command to Instructions and save Linear under Connections.

> **Visual:** The Work workspace with a Checkout review skill, the pnpm test instruction and a Linear connection. (file: visuals/everyplace.svg)

### Review in Claude Code

Pair your computer, link the project and sign in to Linear. Ask Claude Code to check the next change against the issue, use your checklist and run the tests.

> **Visual:** An example Claude Code session reading the Linear issue, applying Checkout review and running pnpm test. (file: visuals/claude-code.svg)

## 15. Final CTA
<!-- Layout: banner -->

**CTA:** [Read the setup guide](https://everyplace.dev/docs)
