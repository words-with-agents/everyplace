// The grants a gateway serves, kept in one private file per data directory. Only the CLI writes it;
// the CLI and the gateway both read it through gatewayGrants.
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isRecord } from "skillrc/io"
import { writeFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"

export const GRANTS_VERSION = 1
const PATH = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/

export const grantsFile = data => join(data, "gateway", "grants.json")
export const isToolPath = path => typeof path === "string" && PATH.test(path)
/** Whether a gateway can serve `path`: one tool of one server, never Executor, never a secret. */
export const isServable = path => /^[a-z0-9_-]+\.[a-z0-9_-]+$/i.test(path) && !/^executor\./i.test(path) && !containsSecret(path)
export const emptyGrants = () => ({ version: GRANTS_VERSION, reads: [], prompts: [], writes: {} })

/** Throws unless `grant` is an HTTPS endpoint with a non-empty match, as the gateway enforces for --writes-from. */
export function checkWriteGrant(grant) {
  const url = typeof grant?.endpoint === "string" && URL.parse(grant.endpoint)
  if (url?.protocol !== "https:" || url.username || url.password || url.hash
      || !isRecord(grant.match) || !Object.keys(grant.match).length || Object.keys(grant).length !== 2)
    throw new Error("Each write grant needs an HTTPS endpoint and a non-empty match object.")
  if (containsSecret(JSON.stringify(grant))) throw new Error("A write grant cannot hold a secret.")
}

/**
 * The grants in `file`, opened read-only, for the gateway and the CLI alike. Refuses a symlink, a file another
 * user owns or a group or other users can read or change, and a version this release does not know. A missing
 * file grants nothing.
 */
export function gatewayGrants(file) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if (error.code === "ENOENT") return emptyGrants()
    throw new Error("Cannot read the gateway grants. The file must be a regular file you own with mode 0600.")
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077)
      throw new Error("Cannot read the gateway grants. The file must be a regular file you own with mode 0600.")
    return parseGrants(readFileSync(fd, "utf8"))
  } finally {
    closeSync(fd)
  }
}

function parseGrants(text) {
  let grants
  try {
    grants = JSON.parse(text)
  } catch {
    throw new Error("The gateway grants are not JSON.")
  }
  if (!isRecord(grants) || grants.version !== GRANTS_VERSION)
    throw new Error("The gateway grants use a version this release does not know. Install the current Everyplace CLI.")
  const { reads = [], prompts = [], writes = {} } = grants
  if (![reads, prompts].every(list => Array.isArray(list) && list.every(isToolPath)) || !isRecord(writes))
    throw new Error("The gateway grants are malformed.")
  for (const [path, grant] of Object.entries(writes)) {
    if (!isToolPath(path)) throw new Error("The gateway grants are malformed.")
    checkWriteGrant(grant)
  }
  return { ...grants, reads, prompts, writes }
}

/** Throws for grants that would make every gateway reading them refuse the whole file. */
export function checkGrants({ reads, prompts, writes }) {
  if (![...reads, ...prompts, ...Object.keys(writes)].every(isServable))
    throw new Error("A gateway cannot serve that grant. Executor tools and tool names with a dot are not supported.")
  if ([...reads, ...prompts].some(path => path in writes))
    throw new Error("Keep write grants separate from prepared searches, reads and prompts.")
}

export function saveGrants(file, grants) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const sorted = list => [...new Set(list)].sort()
  writeFile(file, JSON.stringify({ ...grants, reads: sorted(grants.reads), prompts: sorted(grants.prompts) }, null, 2) + "\n")
}

/** Every granted path, for listing: [kind, path, match?]. */
export function grantRows(grants) {
  return [
    ...grants.reads.map(path => ["read", path]),
    ...grants.prompts.map(path => ["prompt", path]),
    ...Object.entries(grants.writes).map(([path, { match }]) => ["write", path, match]),
  ]
}
