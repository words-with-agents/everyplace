// The grants a gateway serves, kept in one private file per data directory. Only the CLI writes it;
// the CLI and the gateway both read it through gatewayGrants.
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isRecord, writeFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"

export const GRANTS_VERSION = 2
const PATH = /^(?!executor\.)[a-z0-9_-]+\.[a-z0-9_-]+$/i

export const grantsFile = data => join(data, "gateway", "grants.json")
/** A path the gateway accepts as a grant. One path it refuses would stop it from serving the whole file. */
export const isToolPath = path => typeof path === "string" && PATH.test(path) && !containsSecret(path)
const isAddress = address => {
  const url = typeof address === "string" && URL.parse(address)
  return url?.protocol === "https:" && !url.username && !url.password && !url.hash
}
/** A server whose read-only tools can all be granted, whatever it lists at the time, while it stays at `address`. */
export const isFollowable = (server, address) => isToolPath(`${server}.all`) && isAddress(address) && !containsSecret(address)
/** What a server says a tool does: "read", "write" when either hint rules a read out, or undefined when it sends neither hint. */
export function declaredKind({ annotations }) {
  const { readOnlyHint, destructiveHint } = annotations ?? {}
  if (readOnlyHint == null && destructiveHint == null) return
  return readOnlyHint === true && !destructiveHint ? "read" : "write"
}

export const emptyGrants = () => ({ version: 1, reads: [], prompts: [], writes: {}, follow: {}, undeclared: [] })

/**
 * Throws unless `grant` is an HTTPS endpoint with the fields the input must match, or "any" for every input.
 * Only `destructive: true` opens a tool that does not declare itself non-destructive.
 */
export function checkWriteGrant(grant) {
  const { endpoint, match, destructive, ...unknown } = isRecord(grant) ? grant : {}
  if (!isAddress(endpoint)
      || (match !== "any" && !(isRecord(match) && Object.keys(match).length))
      || ![undefined, true].includes(destructive) || Object.keys(unknown).length)
    throw new Error('Each write grant needs an HTTPS endpoint and a match that is a non-empty object or "any". Its only other field is "destructive": true.')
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

let warned = false
// A bad entry costs only itself, so the named grants beside it keep working.
function parseFollow(follow) {
  const entries = isRecord(follow) ? Object.entries(follow) : []
  const valid = entries.filter(([server, address]) => isFollowable(server, address))
  if (!warned && (!isRecord(follow) || valid.length < entries.length)) {
    warned = true
    process.stderr.write("Ignored a malformed part of follow in the gateway grants. Grant that server again with everyplace connections grant <key> '*'.\n")
  }
  return Object.fromEntries(valid)
}

function parseGrants(text) {
  let grants
  try {
    grants = JSON.parse(text)
  } catch {
    throw new Error("The gateway grants are not JSON.")
  }
  if (!isRecord(grants) || (grants.version !== 1 && grants.version !== GRANTS_VERSION))
    throw new Error("The gateway grants use a version this release does not know. Install the current Everyplace CLI.")
  // Releases up to 0.3.9 skip `follow` and keep it when they save. In `reads`, `<server>.*` would make them refuse the file.
  const { reads = [], prompts = [], writes = {}, follow = {}, undeclared } = grants
  if (![reads, prompts].every(list => Array.isArray(list) && list.every(isToolPath)) || !isRecord(writes))
    throw new Error("The gateway grants are malformed.")
  for (const [path, grant] of Object.entries(writes)) {
    if (!isToolPath(path)) throw new Error("The gateway grants are malformed.")
    checkWriteGrant(grant)
  }
  // Version 1 writers preserve unknown fields across revoke and re-grant. Never trust an approval they could retain.
  const approved = grants.version === GRANTS_VERSION && Array.isArray(undeclared) ? new Set(undeclared) : new Set()
  return { ...grants, reads, prompts, writes, follow: parseFollow(follow), undeclared: reads.filter(path => approved.has(path)) }
}

/** Reads the grants, applies `change` and saves them under one lock, so two commands never drop each other's change. */
export async function editGrants(file, change) {
  const { lockFile } = await import("skillrc/io")
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const unlock = lockFile(file)
  if (!unlock) throw new Error("Another command is changing the grants. Nothing was changed. Try again.")
  try {
    const grants = gatewayGrants(file)
    change(grants)
    saveGrants(file, grants)
  } finally {
    unlock()
  }
}

/** Throws when a path is a write and also a read or a prompt, which the gateway refuses to serve. */
export function checkSeparate(grants) {
  if ([...grants.reads, ...grants.prompts].some(path => path in grants.writes))
    throw new Error("Keep write grants separate from prepared searches, reads and prompts.")
}

function saveGrants(file, grants) {
  const sorted = list => [...new Set(list)].sort()
  const follow = Object.keys(grants.follow).length ? grants.follow : undefined
  const undeclared = sorted(grants.undeclared.filter(path => grants.reads.includes(path)))
  writeFile(file, JSON.stringify({ ...grants, version: undeclared.length ? GRANTS_VERSION : 1, reads: sorted(grants.reads), prompts: sorted(grants.prompts), follow, undeclared: undeclared.length ? undeclared : undefined }, null, 2) + "\n")
}

/** Every granted path, for listing: [kind, path, match?, destructive?]. */
export function grantRows(grants) {
  return [
    ...Object.keys(grants.follow).map(server => ["read", `${server}.*`]),
    ...grants.reads.map(path => ["read", path]),
    ...grants.prompts.map(path => ["prompt", path]),
    ...Object.entries(grants.writes).map(([path, { match, destructive }]) => ["write", path, match, destructive]),
  ]
}
