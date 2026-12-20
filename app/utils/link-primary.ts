export type PrimaryStatus = "no-primary" | "not-paired" | "connecting" | "ready" | "wrong-machine"

/** `reported` is the Everyplace machine id from `history.describe`: undefined until asked, null when the machine has none or cannot answer. */
export interface PrimaryCandidate { id: string, open: boolean, reported: string | null | undefined }

export interface PrimaryMatch { status: PrimaryStatus, linkId: string | null }

/** Which paired connection is the workspace's primary computer, from what each connection reported about itself. */
export function matchPrimary(primaryMachineId: string | null | undefined, paired: boolean, candidates: readonly PrimaryCandidate[]): PrimaryMatch {
  if (!primaryMachineId) return { status: "no-primary", linkId: null }
  if (!paired) return { status: "connecting", linkId: null }
  if (candidates.length === 0) return { status: "not-paired", linkId: null }
  const found = candidates.find(candidate => candidate.reported === primaryMachineId)
  if (found) return found.open ? { status: "ready", linkId: found.id } : { status: "connecting", linkId: null }
  // A machine that is still opening or not yet asked could be the primary.
  const undecided = candidates.some(candidate => !candidate.open || candidate.reported === undefined)
  return { status: undecided ? "connecting" : "wrong-machine", linkId: null }
}
