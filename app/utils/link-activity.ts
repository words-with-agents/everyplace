import type { MachineView, useLinkMachines } from "../composables/useLinkMachines"
import type { ActivityList } from "./link-sessions"

type Request = ReturnType<typeof useLinkMachines>["request"]
type Host = Pick<MachineView, "id" | "scopes">

type LinkResponse<T> = { id: string, result: T, error?: never } | { id: string, error: unknown, result?: never }

/** Sends one read to every host at once and publishes each answer as it arrives, so a slow host holds back no other. */
export function readLink<T>(request: Request, hosts: Host[], method: string, params: object = {}, publish?: (response: LinkResponse<T>) => void) {
  return Promise.all(hosts.map(async ({ id }) => {
    let response: LinkResponse<T>
    try {
      const { result } = await request<T>(id, method, params)
      response = { id, result }
    } catch (error) {
      response = { id, error }
    }
    publish?.(response)
    return response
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
