export const releases = [
  {
    version: "0.1.0",
    date: "2026-12-12",
    title: "One library for all your computers",
    changes: [
      "Create a skill or import one from GitHub, npm or a skill index. Every paired computer gets the latest version when it syncs.",
      "Browse apps in Connections and review each MCP address before saving it.",
      "Use Copy prompt to ask your agent for help with the current workspace.",
      "Pair a computer with a one-time code. If you already use Tailscale and SSH, you can pair it remotely.",
    ],
  },
] as const

export const latestRelease = releases[0]

export function hasNewRelease(seen: string, version: string) {
  return version.localeCompare(seen, "en", { numeric: true }) > 0
}
