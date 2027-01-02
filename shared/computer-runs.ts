import type { Machine } from "./workspace"

/** The family decides which agent CLI runs a provider when T3 is not installed, and which Teleproxy accounts count. */
export function providerFamily(provider: string): "claude" | "codex" | null {
  const name = provider.toLowerCase()
  return name.includes("claude") ? "claude" : name.includes("codex") ? "codex" : null
}

/** What a run of a task or webhook uses, in a line. An empty value is the computer's to fill in. */
export const runSettings = ({ provider, model, project }: { provider: string; model: string; project: string }) =>
  `${[provider, model].filter(Boolean).join(" · ") || "Default agent"} · ${project || "No project"}`

/**
 * What someone must do before a run can start on `machineId`, or on any of the computers when it is empty.
 * Of several computers it names the one closest to ready. `open` is a run that leaves its agent or project to the computer.
 */
export function runBlocker(machines: Pick<Machine, "id" | "name" | "skillsOnly" | "setup">[], machineId: string, open: boolean, provider = "", needsT3 = false): { text: string; command?: string } | undefined {
  if (!machines.length) return { text: "Pair a computer first to run tasks and webhooks." }
  const check = ({ name, setup }: Pick<Machine, "name" | "setup">) => {
    const runs = setup?.runs
    // An older CLI doesn't say, and can only run what names everything.
    if (!runs) return open ? { rank: 3, text: `${name} needs the latest Everyplace CLI with runs turned on. Update it there, then run`, command: "everyplace webhooks enable" } : undefined
    if (!runs.on) return { rank: 2, text: `Runs are off on ${name}. To turn them on, open a terminal there and run`, command: "everyplace webhooks enable" }
    if (needsT3 && !runs.agents.t3) return { rank: 1, text: `Worktrees and model options need T3. Install it on ${name} or choose another computer.` }
    if (provider && !runs.agents.t3) {
      const family = providerFamily(provider)
      if (!family || runs.agents[family] === undefined) return { rank: 1, text: `${name} needs ${family || "T3"} installed to run ${provider}. Install it there or choose another provider.` }
      if (!runs.agents[family]) return { rank: 0, text: `Sign in to ${family} on ${name} first.` }
    }
    const agents = Object.values(runs.agents)
    if (!agents.length) return { rank: 1, text: `${name} has no agent to run this. Install Claude Code or Codex there and sign in to it.` }
    if (!agents.includes(true)) return { rank: 0, text: `The agent on ${name} is signed out. Sign in to Claude Code or Codex there first.` }
  }
  let closest: ReturnType<typeof check>
  for (const machine of machines) {
    if (machine.skillsOnly || (machineId && machine.id !== machineId)) continue
    const blocker = check(machine)
    if (!blocker) return
    if (!closest || blocker.rank < closest.rank) closest = blocker
  }
  return closest ?? (machineId ? undefined : { text: "Your computers only sync skills, so nothing can run on them. Pair another computer first." })
}
