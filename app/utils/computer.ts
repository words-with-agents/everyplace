import type { ComputerIcon } from "../../shared/computer-activity"
import type { Machine } from "../components/Workspace.vue"

export function bytes(value: number | null) {
  if (value == null) return "–"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let n = value
  let unit = 0
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024
    unit++
  }
  return `${n >= 10 || unit === 0 ? Math.round(n) : n.toFixed(1)} ${units[unit]}`
}

export function online(machine: Machine, now: Date) {
  return now.getTime() - machine.lastSeen < 120_000
}

const hues: Record<string, number> = { tide: 238, forest: 172, dusk: 310, server: 292, mini: 238, tower: 172 }

/** The color that stands for a computer in a chart, close to its picture. */
export function computerColor(icon: ComputerIcon | null) {
  const hue = hues[icon ?? ""] ?? 35
  return `light-dark(oklch(0.55 0.13 ${hue}), oklch(0.74 0.12 ${hue}))`
}

export function syncStatus(machine: Machine, revision: number, now: Date) {
  if (machine.conflict) return { label: "Local changes kept", color: "warning" as const }
  if (machine.revision < 0) return { label: "Waiting for first sync", color: "neutral" as const }
  if (machine.revision >= revision) return { label: "Up to date", color: "success" as const }
  return {
    label: online(machine, now) ? `Updating to r${revision}` : `Catches up on reconnect`,
    color: "warning" as const,
  }
}

export function initialComputerId(workspace: { primaryMachineId?: string | null; machines: readonly { id: string }[] }, linkedId?: string | null) {
  return linkedId === undefined
    ? workspace.primaryMachineId ?? workspace.machines[0]?.id ?? null
    : workspace.machines.find(machine => machine.id === linkedId)?.id ?? null
}
