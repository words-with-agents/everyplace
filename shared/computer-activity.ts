export const computerIcons = ["ridge", "server", "tide", "dusk", "forest", "desktop", "mini", "tower"] as const
export type ComputerIconUrl = `/api/workspaces/${string}/machines/${string}/icon${string}`
export type ComputerIcon =
  | typeof computerIcons[number]
  | `data:image/png;base64,${string}`
  | ComputerIconUrl

export function isComputerIconUrl(icon: ComputerIcon | null | undefined): icon is ComputerIconUrl {
  return Boolean(icon?.startsWith("/"))
}

export interface ComputerSession {
  id: string
  machineId: string
  agent: string
  project?: string
  title?: string
  branch?: string
  startedAt: number
  updatedAt: number
  status: "running" | "waiting" | "done" | "failed" | "idle"
  question?: { text: string; choices: string[]; expiresAt: number }
}
