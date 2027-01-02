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
const SLOT_COUNT = 72
const SLOT_STEP = 5
const EXTRA_HUES = [...new Set(Object.values(hues).filter(h => h % SLOT_STEP !== 0))]
const EXTRA_INDEX = new Map(EXTRA_HUES.map((h, i) => [h, i]))

function hueDistance(a: number, b: number) {
  return Math.abs((a - b + 540) % 360 - 180)
}

/**
 * A color per computer that no other computer shares. It starts from the picture's color.
 * Pass every computer of the workspace, oldest first, so adding one keeps the colors people already know.
 */
export function computerColors(machines: readonly { id: string; icon: ComputerIcon | null }[]) {
  const result = new Map<string, string>()
  if (!machines.length) return result
  const slotMin = new Float64Array(SLOT_COUNT).fill(360)
  const extraMin = new Float64Array(EXTRA_HUES.length).fill(360)
  for (let m = 0; m < machines.length; m++) {
    const { id, icon } = machines[m]!
    let hue = hues[icon ?? ""] ?? 35
    const currentGap = hue % SLOT_STEP === 0 ? slotMin[hue / SLOT_STEP]! : extraMin[EXTRA_INDEX.get(hue)!]!
    if (currentGap < 30) {
      let bestIdx = 0
      let bestGap = slotMin[0]!
      for (let i = 1; i < SLOT_COUNT; i++) {
        const candidateGap = slotMin[i]!
        if (candidateGap > bestGap) {
          bestGap = candidateGap
          bestIdx = i
        }
      }
      hue = bestIdx * SLOT_STEP
    }
    for (let i = 0; i < SLOT_COUNT; i++) {
      const d = hueDistance(i * SLOT_STEP, hue)
      if (d < slotMin[i]!) slotMin[i] = d
    }
    for (let i = 0; i < EXTRA_HUES.length; i++) {
      const d = hueDistance(EXTRA_HUES[i]!, hue)
      if (d < extraMin[i]!) extraMin[i] = d
    }
    result.set(id, `light-dark(oklch(0.55 0.13 ${hue}), oklch(0.74 0.12 ${hue}))`)
  }
  return result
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
