// A 200 that is not JSON, such as a network's sign-in page. Callers that retry a lost connection retry this TypeError too.
export class UnreadableAnswer extends TypeError {
  constructor() {
    super("Everyplace answered in a format this CLI does not read. Check that this network is not asking you to sign in, then update Everyplace on this computer.")
  }
}

/** The request got no complete answer: `fetch` failed, the body was cut off or the wait ran out. */
export const unreached = error => error?.name === "TimeoutError" || (error instanceof TypeError && ["fetch failed", "terminated"].includes(error.message))

// Tell an agent which tool failed, the cause class and one next step, without echoing error text from files, sqlite or servers.
// A plain Error without a code is one of this package's own checks, whose message is fixed text that already says what to change.
export function toolFailure(tool, error) {
  const status = typeof error?.status === "number" ? error.status : undefined
  if (status === 401)
    return `${tool} was rejected by Everyplace (HTTP 401): this computer is not paired or the pairing changed. Run everyplace status, then pair again from the profile.`
  if (status === 403)
    return `${tool} was refused by Everyplace (HTTP 403): this computer's pairing does not allow it, for example a skills-only pairing. Pair it again from the profile with full access.`
  if (status !== undefined) return `${tool} failed: Everyplace answered HTTP ${status}. Retry later. If it repeats, update Everyplace on this computer and the server.`
  if (unreached(error)) return `${tool} failed: could not reach Everyplace. Check the network and the server address in everyplace status, then retry.`
  if (error instanceof UnreadableAnswer) return `${tool} failed: ${error.message}`
  if (error?.code === "ENOENT") return `${tool} failed: a local file it needs is missing. Run everyplace sync, then retry.`
  if (typeof error?.code === "string" && error.code.startsWith("ERR_SQLITE"))
    return `${tool} failed: the local database could not be read. Run everyplace status, then retry. If it repeats, check that the Everyplace data folder is readable.`
  if (error instanceof SyntaxError) return `${tool} failed: a local file could not be parsed. Run everyplace sync to rewrite it, then retry.`
  if (error?.constructor === Error && error.code === undefined) return `${tool} failed: ${error.message}`
  return `${tool} failed for a reason that stays on this computer. Run everyplace status, then retry.`
}
