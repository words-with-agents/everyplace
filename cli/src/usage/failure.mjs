// Tell an agent which tool failed, the cause class and one next step, without echoing error text from files, sqlite or servers.
// A plain Error without a code is one of this package's own checks, whose message is fixed text that already says what to change.
export function toolFailure(tool, error) {
  const status = typeof error?.status === "number" ? error.status : undefined
  if (status === 401)
    return `${tool} was rejected by Everyplace (HTTP 401): this computer is not paired or the pairing changed. Run everyplace status, then pair again from the workspace.`
  if (status === 403)
    return `${tool} was refused by Everyplace (HTTP 403): this computer's pairing does not allow it, for example a skills-only pairing. Pair it again from the workspace with full access.`
  if (status !== undefined) return `${tool} failed: Everyplace answered HTTP ${status}. Retry later. If it repeats, update Everyplace on this computer and the server.`
  if (error?.code === "ENOENT") return `${tool} failed: a local file it needs is missing. Run everyplace sync, then retry.`
  if (typeof error?.code === "string" && error.code.startsWith("ERR_SQLITE"))
    return `${tool} failed: the local database could not be read. Run everyplace status, then retry. If it repeats, check that the Everyplace data folder is readable.`
  if (error instanceof SyntaxError) return `${tool} failed: a local file could not be parsed. Run everyplace sync to rewrite it, then retry.`
  if (error?.constructor === Error && error.code === undefined) return `${tool} failed: ${error.message}`
  return `${tool} failed for a reason that stays on this computer. Run everyplace status, then retry.`
}
