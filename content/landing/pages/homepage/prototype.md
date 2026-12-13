# Everyplace homepage

**Status: draft**
**Lead:** product-led
**Added:** Problems, after Hero. Team sharing, after Problems.
**Left out:** Trust line, promise strip, showcase, numbers, comparison, testimonials, pricing and footer.

## 01. Nav
<!-- Layout: nav -->
<!-- Left: Everyplace. Right: Docs and Dashboard. -->

Everyplace

- [Docs](https://everyplace.dev/docs)
- [Dashboard](https://everyplace.dev/dashboard)

## 02. Hero
<!-- Layout: split -->
<!-- Headline break after the first sentence. -->

# One setup. Any agent.

Keep your skills, instructions and app connections in one place. Take them with you when you switch agents, AI providers or computers.

**CTA:** [See how it works](https://everyplace.dev/docs)

> **Visual:** Work and Personal show different computers and connections.

<!-- Hero diagram detail: centered jade Rutas hub, with no checkmarks or checkboxes on any item and no client sublabels. Keep the access explanation below the diagram.
Switch between Work and Personal. Show the selected workspace’s computers and apps.
Left (3 groups):
- Skills: GitHub, npm, SKILL.md, Web
- Computers: MacBook Pro and Mac Studio, or MacBook Air and iMac
- Connections: 300+ in the Executor catalog. Show grayscale app icons in color on hover, focus or selection.
Right (5 clients, names only, no sublabels):
- Claude Code
- Codex
- ChatGPT
- Microsoft Copilot
- MCP clients
Notes: No checkmarks on left or right items, and no sublabels under or beside the five clients. Microsoft Copilot is manual copy and paste only (no native connection implied); each agent still requires its own sign-in for connected apps. -->

## 17. Problems
<!-- Layout: problem · cards -->

## What breaks when every agent has its own setup

### Copying skills and rules between tools

You symlink one folder of skills into Claude Code and Codex, then paste the same rules into chat apps. Switch tools and the setup starts over.

> **Visual:** Same skills symlinked and copied across separate AI tools.

### Skills fall out of sync

Edit a skill on your laptop and your desktop still runs the old version. To update the other machine, you copy the file by hand.

> **Visual:** Different versions of one skill on laptop and desktop.

### Buried configs and too many MCPs

When you set up a second AI client, you dig through scattered config files to see your settings, then register individual MCP servers all over again.

> **Visual:** Scattered config files and multiple MCPs across clients.

## 18. Team sharing
<!-- Layout: hero · split -->

**Planned**

## Share skills with your team

One coworker improves the checkout review skill, while colleagues across the company use different agents or work from old copies in Slack. Direct sharing is planned so teammates can reuse that skill in their own agents.

> **Visual:** Same Checkout review skill branching to coworkers with different agents.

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

## 08. Features
<!-- Layout: bento -->

## Control what each agent and machine gets

### Bring in existing skills

Write a skill in Markdown or import a `SKILL.md` from GitHub, npm, a local file or a website. Edit it later in your library.

> **Visual:** Import SKILL.md from GitHub, npm, files or web.

### Personal and Work workspaces

Switch between Work and Personal in the sidebar. Keep separate libraries, agent permissions and paired computers on one account.

> **Visual:** Sidebar switching between Work and Personal workspaces.

### See which revision each computer has

Paired computers running the watcher fetch published updates into local agent folders. Open Computers to see which machines are up to date.

> **Visual:** Paired computers showing watcher sync and current revision.

### Project instructions and MCP addresses

Use the optional project flag to link `AGENTS.md`, `CLAUDE.md` and MCP server addresses into a trusted repo. Existing project settings take precedence.

> **Visual:** Trusted project linking AGENTS.md, CLAUDE.md and MCP addresses.

## 14. FAQ
<!-- Layout: accordion -->

## Questions before you start

### What syncs automatically between computers?

Run `everyplace sync` on a paired computer to fetch published updates now, or `everyplace sync --watch` for automatic polling. A paired computer can catch up when it reconnects. Web chats never refresh on their own.

### What can Claude, ChatGPT and Microsoft Copilot see?

Only what you paste or authorize. Microsoft Copilot is manual copy and paste only, so it sees a one-time text snapshot. Claude, ChatGPT and other compatible MCP clients can read your current library live only after you authorize the Everyplace connector. Each authorized connector gets access to every workspace where you turn agent access on, including workspaces you enable later. Connections share app names only.

### Can an authorized agent edit my skills?

Not by default. Workspace agent access starts off. Use Read only when an agent just needs to read your library, and turn on Read and publish only when you want it to create or replace skills. Changes published that way can reach paired computers running the watcher.

### Do I still sign in to each app separately?

Yes. Everyplace stores each app’s MCP server address so it travels with your workspace. Each agent still needs its own sign-in and permissions for that service. Keep credentials and API tokens out of your skills, instructions and URLs.

### Can I share skills or a workspace with teammates?

Not yet. Today, each workspace belongs to one account for your own agents and computers. Direct skill sharing with coworkers is still planned.

## 15. Final CTA
<!-- Layout: banner -->

**CTA:** [Read the setup guide](https://everyplace.dev/docs)
