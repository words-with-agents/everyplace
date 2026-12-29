export type Access = "off" | "read" | "publish"
export interface ConsentWorkspace { id: string; name: string; access: Access }

export const accessLevels: { value: Access; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "read", label: "Read only" },
  { value: "publish", label: "Read and publish" },
]

export function nothingEnabled(workspaces: ConsentWorkspace[], choices: Record<string, Access>) {
  return workspaces.every(workspace => (choices[workspace.id] ?? workspace.access) === "off")
}

/** Deny changes nothing. Allow saves the changed levels first and answers only when every save worked. */
export async function answerConsent<Result>(input: {
  accept: boolean
  workspaces: ConsentWorkspace[] | undefined
  choices: Record<string, Access>
  /** Online services work without any profile. */
  profilesOptional?: boolean
  save: (id: string, access: Access) => Promise<unknown>
  consent: (accept: boolean) => Promise<Result>
}) {
  if (input.accept) {
    if (!input.workspaces || (!input.workspaces.length && !input.profilesOptional)) return "load-failed" as const
    const changed = input.workspaces.filter(workspace => (input.choices[workspace.id] ?? workspace.access) !== workspace.access)
    const saved = await Promise.allSettled(changed.map(workspace => input.save(workspace.id, input.choices[workspace.id]!)))
    if (saved.some(result => result.status === "rejected")) return "save-failed" as const
  }
  return input.consent(input.accept)
}
