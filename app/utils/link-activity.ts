import type { MachineView, useLinkMachines } from "../composables/useLinkMachines"
import type { ActivityList } from "./link-sessions"

type Request = ReturnType<typeof useLinkMachines>["request"]
type Host = Pick<MachineView, "id" | "scopes">

export function listActivity(request: Request, hosts: Host[]) {
  return Promise.all(hosts.map(async ({ id }) => {
    try {
      const { result } = await request<ActivityList>(id, "activity.list", {})
      return { id, result }
    } catch (error) {
      return { id, error }
    }
  }))
}

export function questionPairing(hosts: Host[], answers: Map<string, ActivityList>, machineId: string, id: string) {
  return hosts.find(host => {
    const list = answers.get(host.id)
    return host.scopes.includes("send") && list?.computers.includes(machineId)
      && list.sessions.some(session => session.id === id && session.question)
  })
}

export function answerActivity(request: Request, host: Host, id: string, answer: string) {
  if (!host.scopes.includes("send")) throw new Error("Pair with send permission to answer.")
  return request(host.id, "activity.answer", { id, answer })
}
