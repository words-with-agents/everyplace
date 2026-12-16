import { hash } from "./files.mjs"
import { markUploaded, pendingUpload } from "./actions.mjs"

const DAY = 86_400_000
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

/** What leaves the computer. The subject is hashed with the pairing key, as shared activity ids are, so a thread's actions line up with its session without revealing its id. Detail stays here except a project name. */
export function uploadable(row, pairing) {
  const project = row.detail?.project
  return {
    id: row.id, at: row.at, kind: row.kind, actor: row.actor, subjectKind: row.subjectKind,
    subject: hash(pairing + row.subject), outcome: row.outcome,
    ...row.cause && { cause: row.cause },
    ...row.parentId && { parentId: row.parentId },
    ...typeof project === "string" && PROJECT.test(project) && { project },
  }
}

export async function shareActions(data, { pairing, send }, now = Date.now()) {
  // The server keeps 30 days.
  const since = now - 29 * DAY
  while (true) {
    const rows = pendingUpload(data, { since, limit: 100 })
    if (!rows.length) return
    await send("actions", { actions: rows.map(row => uploadable(row, pairing)) })
    markUploaded(data, rows)
  }
}
