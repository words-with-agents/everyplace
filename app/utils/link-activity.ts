import type { ComputerSession } from "../../shared/computer-activity"
import type { MachineView, useLinkMachines } from "../composables/useLinkMachines"

type Request = ReturnType<typeof useLinkMachines>["request"]
type Activity = { computers: string[], sessions: Omit<ComputerSession, "machineId">[] }
export type LinkedSession = ComputerSession & { linkId: string, canSend: boolean }

export async function listActivity(request: Request, hosts: Pick<MachineView, "id" | "scopes">[]) {
  const results = await Promise.allSettled(hosts.map(async ({ id, scopes }) => {
    const { result } = await request<Activity>(id, "activity.list", {})
    const [machineId] = result.computers
    if (!machineId) return []
    return result.sessions.map(row => ({ ...row, machineId, linkId: id, canSend: scopes.includes("send") }))
  }))
  if (results.length && results.every(result => result.status === "rejected"))
    throw new Error("No linked computer returned activity.")

  // A browser may have paired again to add send permission.
  const rows = new Map<string, LinkedSession>()
  for (const result of results) {
    if (result.status !== "fulfilled") continue
    for (const row of result.value) {
      const key = row.machineId + ":" + row.id
      if (!rows.has(key) || row.canSend) rows.set(key, row)
    }
  }
  return [...rows.values()]
}

export function answerActivity(request: Request, row: LinkedSession, answer: string) {
  if (!row.canSend) throw new Error("Pair with send permission to answer.")
  return request(row.linkId, "activity.answer", { id: row.id, answer })
}
