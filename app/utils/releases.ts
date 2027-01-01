export const releases = [
  {
    version: "0.1.10",
    date: "2027-01-01",
    title: "Add a computer with one command",
    changes: [
      "Open Computers and choose Add computer. Select Manual if you see tabs. Run the command on the new computer, then open the page it prints and approve pairing in your browser. The computer stays in sync while the command runs. Run the same command again to resume. It needs Node.js 22.20 or newer. Pairing over Tailscale still takes two commands.",
      "Plugins is now called Library and Workflows is now called Templates. Links, saved items and commands stay the same.",
      "Share Claude Code and Codex hooks with every enrolled computer by adding _shared to agent-settings.json. Hooks run commands, so review each change to _shared before running everyplace settings enable <profile> again on each computer. Use the settings profile name for that computer. You can also set a minimum number of days of agent history to keep.",
      "Repeat --repo in everyplace github to let agents read several repositories. They can also read issues, why a check failed and how long each Actions job took. Access stays read-only.",
    ],
  },
  {
    version: "0.1.9",
    date: "2026-12-25",
    title: "See what needs your attention on Home",
    changes: [
      "Open Home to find sessions waiting for an answer and problems with computers, skills and apps in one list. Select a row to open the place to fix it. Sessions appear for computers paired with this browser. Install the current Everyplace version on each computer so Home can tell you when one runs an old build.",
      "Open Plugins to see skills, connections and instructions together and add apps from a picker. Setting up Claude or ChatGPT chats moved there, under Use in a chat.",
      "Logs now records every change to the profile and who made it: you, an agent or a computer. In Usage, split the daily chart by model, provider, computer or type.",
      "Add computer now asks you to approve the computer in the browser instead of typing a code. In Computers, Capacity shows CPU use and the peaks of the last 24 hours once a computer runs the current version.",
    ],
  },
  {
    version: "0.1.8",
    date: "2026-12-18",
    title: "Run a prompt on a schedule",
    example: "task",
    changes: [
      "Open Tasks and create a task to start an agent session every hour, day or week. Run everyplace webhooks enable on each computer that should run tasks and keep sync running. Sessions start with that computer's own agent permissions, so check them first.",
      "Press ⌘K, or Ctrl+K on Windows and Linux, to find a page, computer, skill or connection.",
      "Open Logs to follow shared sessions, skill changes and each computer's sync state. In Computers, Storage shows disk space by category.",
      "Personal and Work are now called profiles. CLI commands accept --profile.",
    ],
  },
  {
    version: "0.1.7",
    date: "2026-12-13",
    title: "Explore Everyplace before signing in",
    changes: ["Switch between day and night on the homepage. Open Dashboard to sign in to your own profile."],
  },
  {
    version: "0.1.6",
    date: "2026-12-13",
    title: "Run the Everyplace CLI",
    changes: [
      "Use everyplace skills --help to share a skill or everyplace sync to update this computer.",
      "Existing pairings and CLI scripts keep working. Use pnpm vitehub everyplace for profile operations.",
    ],
  },
  {
    version: "0.1.5",
    date: "2026-12-13",
    title: "Welcome to Everyplace",
    changes: [
      "Your profiles and paired computers are now at everyplace.dev. Existing sync commands keep working.",
      "Open Computers to copy the new everyplace command. You can keep using your existing pairing.",
    ],
  },
  {
    version: "0.1.4",
    date: "2026-12-12",
    title: "See how your agents use tools and skills",
    example: "usage",
    changes: [
      "Open Usage to compare computers, review failed calls and see how long calls to each server reported by your agents take. Your history stays local unless you opt in.",
      "Review full local history with everyplace usage or everyplace mcp. Add --share-usage to sync to share 30 days of totals with this profile.",
    ],
  },
  {
    version: "0.1.3",
    date: "2026-12-12",
    title: "Import from Executor",
    changes: [
      "Use your agent to bring connections, skills and instructions into Everyplace. Review the file in Connections and choose what to sync.",
      "Keep scoped Executor connections while you try direct servers. Open the same file later to see what’s left.",
    ],
  },
  {
    version: "0.1.2",
    date: "2026-12-12",
    title: "Use your library in web chats",
    changes: [
      "Choose Claude or ChatGPT on Home to share selected text or connect your profile. Manage authorized agents in Settings.",
      "Request a fresh sync on paired computers. The optional --project flag links instructions and MCP settings inside a trusted project.",
      "Open Documentation for a walkthrough of chat access, approvals and sync.",
    ],
  },
  {
    version: "0.1.1",
    date: "2026-12-12",
    title: "Check your computers from Everyplace",
    changes: [
      "Choose Run checks in Doctor to check disk space, memory and synced files. Offline computers respond when they reconnect. If you already have sync running, restart it with the latest CLI.",
      "Switch between light and dark beside your avatar, or follow your system in Settings → Appearance.",
      "Empty pages now put the first action in the center, with a prompt you can copy for your agent.",
    ],
  },
  {
    version: "0.1.0",
    date: "2026-12-12",
    title: "One library for all your computers",
    changes: [
      "Create a skill or import one from GitHub, npm or a skill index. Every paired computer gets the latest version when it syncs.",
      "Browse apps in Connections and review each MCP address before saving it.",
      "Use Copy prompt to ask your agent for help with the current profile.",
      "Pair a computer with a one-time code. If you already use Tailscale and SSH, you can pair it remotely.",
    ],
  },
] as const

export const latestRelease = releases[0]

export function hasNewRelease(seen: string, version: string) {
  return version.localeCompare(seen, "en", { numeric: true }) > 0
}
