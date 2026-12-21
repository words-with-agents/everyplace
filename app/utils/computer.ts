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

/**
 * A color per computer that no other computer shares. It starts from the picture's color.
 * Pass every computer of the workspace, oldest first, so adding one keeps the colors people already know.
 */
export function computerColors(machines: readonly { id: string; icon: ComputerIcon | null }[]) {
  const used: number[] = []
  const gap = (hue: number) => Math.min(360, ...used.map(other => Math.abs((hue - other + 540) % 360 - 180)))
  return new Map(machines.map(({ id, icon }) => {
    let hue = hues[icon ?? ""] ?? 35
    if (gap(hue) < 30) hue = Array.from({ length: 72 }, (_, i) => i * 5).reduce((best, next) => gap(next) > gap(best) ? next : best)
    used.push(hue)
    return [id, `light-dark(oklch(0.55 0.13 ${hue}), oklch(0.74 0.12 ${hue}))`]
  }))
}

/** One color per key, for charts whose parts have no color of their own. */
export const distinctColors = (keys: readonly string[]) => computerColors(keys.map(id => ({ id, icon: null })))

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
