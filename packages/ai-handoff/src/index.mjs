import { createHash, randomUUID } from "node:crypto"
export { captureGit, stageGit } from "./git.mjs"

/** Use T3's active agent scope. T3 alone confirms the destination, moves Git and starts the next turn. */
export async function proposeT3Handoff(call, { environmentId, projectId, continuationPrompt } = {}) {
  if (projectId !== undefined && !environmentId) throw new Error("Specify a machine for this project.")
  for (const value of [environmentId, projectId, continuationPrompt])
    if (value !== undefined && (typeof value !== "string" || !value.trim())) throw new TypeError("Expected non-empty text.")
  const response = await call("t3_thread_handoff", { environmentId, projectId, continuationPrompt })
  const result = response?.structuredContent
  if (response?.isError || result?.state !== "proposed" || result.environmentId !== (environmentId ?? null))
    throw new Error("T3 did not confirm the requested handoff proposal. Check the current thread.")
  return { state: "proposed", environmentId: result.environmentId }
}

function digest(json) {
  return createHash("sha256").update(json).digest("hex")
}

/**
 * For self-hosted sessions. The authority owns one current record per session.
 * Its synchronous compareAndSet must durably check the old version and fence writers.
 */
export function handoffs({ authority, authenticate, transport }) {
  function change(record, next) {
    const updated = { sessionId: record.sessionId, version: randomUUID(), ...next }
    if (authority.compareAndSet(record.sessionId, record.version, updated) !== true)
      throw new Error("Session ownership changed.")
    return updated
  }

  function current(sessionId, id) {
    const record = authority.read(sessionId)
    if (!id || record?.id !== id || record.sessionId !== sessionId) throw new Error("Stale handoff.")
    return record
  }

  async function rollback(record) {
    // Restore the writer and persist the original staging identity in one version change.
    const pending = record.cleanup ? record : change(record, {
      owner: record.source, id: record.id, cleanup: record,
    })
    await transport.discard(pending.cleanup)
    return change(pending, { owner: pending.owner })
  }

  return {
    /** Called locally by the owning host. The proposal contains no transcript or file data. */
    propose({ sessionId, source, target, work }) {
      const record = authority.read(sessionId)
      if (!source || !target || source === target || record?.owner !== source || record.sessionId !== sessionId || record.id)
        throw new Error("Only the current owner can propose a move to a different host.")
      return change(record, { owner: source, source, target, id: randomUUID(), digest: digest(JSON.stringify(work)) })
    },

    /** A trusted approval binds the user's decision to one proposal and one authenticated peer. */
    async accept({ sessionId, id, proof }) {
      const record = current(sessionId, id)
      if (record.cleanup || record.owner !== record.source) throw new Error("Already accepted.")
      const approval = await authenticate(proof, record)
      if (approval?.peer !== record.target || approval.accepted !== id)
        throw new Error("The target has not accepted this proposal.")
      return change(record, { owner: null, id, source: record.source, target: record.target, digest: record.digest })
    },

    /** Roll back an interrupted or declined move. A late staging reply cannot win the version check. */
    async cancel({ sessionId, id }) {
      const record = current(sessionId, id)
      if (record.cleanup || record.owner === null) return rollback(record)
      return change(record, { owner: record.source })
    },

    /** Staging is idempotent by id. It cannot start a turn until the authority names the target. */
    async transfer({ sessionId, id, work, signal }) {
      const record = current(sessionId, id)
      if (record.owner !== null) throw new Error("Wait for explicit acceptance before transferring work.")
      try {
        signal?.throwIfAborted()
        const snapshot = JSON.stringify(work)
        if (digest(snapshot) !== record.digest) throw new Error("The approved work changed.")
        const receipt = await transport.stage(record, JSON.parse(snapshot), signal)
        signal?.throwIfAborted()
        if (receipt?.peer !== record.target || receipt.id !== id || receipt.digest !== record.digest)
          throw new Error("The destination did not acknowledge the approved work.")
      } catch (error) {
        // A competing retry may already have won. Only the successful rollback may discard the stage.
        await rollback(record)
        throw error
      }
      return change(record, { owner: record.target, receiptId: id })
    },
  }
}
