import { and, asc, eq, isNotNull, type SQL } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import { everyplaceMachines } from "../databases/default/everyplace.ts"
import type { BundlePeer, BundleTicket, TailscaleBody } from "./everyplace-schemas.ts"
import { batchQueries, type Db } from "./everyplace.ts"
import { machineWhere } from "./machine-keys.ts"

export type MachineAuth = string | null | undefined | SQL

export const REMOVED_COMPUTER_MESSAGE = "This computer was removed. Pair it again."
export const SKILLS_ONLY_MESSAGE = "This computer syncs skills only."

export function resolveMachineWhere(auth: MachineAuth): Promise<SQL> {
  return auth && typeof auth === "object" ? Promise.resolve(auth) : machineWhere(auth)
}

export async function assertDeviceAuthorized(db: Db, auth: MachineAuth, options?: { fullAccess?: boolean }) {
  const where = await resolveMachineWhere(auth)
  const [machine] = await db.select({
    id: everyplaceMachines.id,
    skillsOnly: everyplaceMachines.skillsOnly,
  }).from(everyplaceMachines).where(where)
  if (!machine) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  if (options?.fullAccess && machine.skillsOnly) throw new HTTPError({ status: 403, message: SKILLS_ONLY_MESSAGE })
}

export async function validateForDevice<T>(
  db: Db,
  auth: MachineAuth,
  validate: () => T | Promise<T>,
  options?: { fullAccess?: boolean },
): Promise<T> {
  try {
    return await validate()
  } catch (error) {
    await assertDeviceAuthorized(db, auth, options)
    throw error
  }
}

// A late poll must not restore a list after disconnect, even if discovery has since been re-enabled.
export async function reportTailscaleFromToken(
  db: Db,
  auth: MachineAuth,
  report: InferOutput<typeof TailscaleBody>,
  now = Date.now(),
) {
  const where = await resolveMachineWhere(auth)
  const [authorized, updated] = await batchQueries(db, [
    () => db.select({ id: everyplaceMachines.id }).from(everyplaceMachines).where(where),
    () => db.update(everyplaceMachines)
      .set({ tailscale: { checkedAt: now, peers: report.peers } })
      .where(and(where, eq(everyplaceMachines.discoveryId, report.discoveryId)))
      .returning({ id: everyplaceMachines.id }),
  ] as const)
  if (!authorized[0]) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  return { shared: !!updated[0] }
}

// Only the enable bit rides on sync. Read current preferences when the agent lists computers.
export async function cuaMachinesFromToken(db: Db, auth: MachineAuth, now = Date.now()) {
  const where = await resolveMachineWhere(auth)
  const peer = alias(everyplaceMachines, "peer")
  const rows = await db.select({
    id: peer.id,
    name: peer.name,
    lastSeen: peer.lastSeen,
    settings: peer.cua,
  }).from(everyplaceMachines)
    .leftJoin(peer, and(
      eq(peer.workspaceId, everyplaceMachines.workspaceId),
      eq(everyplaceMachines.skillsOnly, false),
      eq(peer.skillsOnly, false),
      isNotNull(peer.cua),
    ))
    .where(where)
    .orderBy(asc(peer.id))
  if (!rows.length) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  return rows.flatMap(({ id, name, lastSeen, settings }) =>
    id !== null && name !== null && lastSeen !== null
      ? [{ id, name, online: now - lastSeen < 120_000, cua: settings }]
      : [])
}

const BUNDLE_TICKET_MS = 120_000

async function bundleTicketKey(secret: string, usage: KeyUsage) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage])
}

const bundleTicketMessage = (source: string, target: string, revision: string, expires: number) =>
  new TextEncoder().encode(["bundle-ticket", source, target, revision, expires].join(":"))

/** Signs a short-lived ticket that lets the receiving computer prove itself to the source computer. */
export async function issueBundleTicketFromToken(
  db: Db,
  auth: MachineAuth,
  request: InferOutput<typeof BundleTicket>,
  secret: string,
) {
  const where = await resolveMachineWhere(auth)
  const { source, revision } = request
  const peer = alias(everyplaceMachines, "peer")
  const [row] = await db.select({
    targetId: everyplaceMachines.id,
    peerId: peer.id,
  }).from(everyplaceMachines)
    .leftJoin(peer, and(eq(peer.id, source), eq(peer.workspaceId, everyplaceMachines.workspaceId)))
    .where(where)
  if (!row) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  if (!row.peerId || source === row.targetId) throw new HTTPError({ status: 404, message: "No computer with that id." })
  const expires = Date.now() + BUNDLE_TICKET_MS
  const proof = await crypto.subtle.sign("HMAC", await bundleTicketKey(secret, "sign"), bundleTicketMessage(source, row.targetId, revision, expires))
  return { machineId: row.targetId, revision, expires, proof: Buffer.from(proof).toString("hex") }
}

export async function verifyBundlePeerFromToken(
  db: Db,
  auth: MachineAuth,
  request: InferOutput<typeof BundlePeer>,
  secret: string,
) {
  const where = await resolveMachineWhere(auth)
  const { machineId, expires, revision, proof } = request
  const peer = alias(everyplaceMachines, "peer")
  const [row] = await db.select({
    sourceId: everyplaceMachines.id,
    peerId: peer.id,
  }).from(everyplaceMachines)
    .leftJoin(peer, and(eq(peer.id, machineId), eq(peer.workspaceId, everyplaceMachines.workspaceId)))
    .where(where)
  if (!row) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  const now = Date.now()
  if (row.peerId && expires > now && expires <= now + BUNDLE_TICKET_MS && machineId !== row.sourceId
    && await crypto.subtle.verify("HMAC", await bundleTicketKey(secret, "verify"), Buffer.from(proof, "hex"), bundleTicketMessage(row.sourceId, machineId, revision, expires)))
    return { machineId, source: row.sourceId }
  throw new HTTPError({ status: 403, message: "The receiving computer could not be verified." })
}
