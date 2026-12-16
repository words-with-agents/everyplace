import { ACTION_KINDS, actionCursor, listActions } from "./actions.mjs"

export const actionsTool = {
  name: "get_my_actions",
  description: "Read what Everyplace did automatically on this computer, newest first: revives, parks, account rotations, quota warm-ups and webhook runs. Unlike the shared log it includes local detail such as thread titles and error text. Follow nextCursor as before.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      kind: { type: "string", enum: ACTION_KINDS },
      subject: { type: "string", description: "The local id of a thread, account, computer or webhook." },
      after: { type: "integer", minimum: 0, description: "Only actions later than this epoch ms." },
      before: { type: "string", description: "Cursor from a previous nextCursor." },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    },
  },
}

/** One page of the local log. Both the command and the MCP tool read it through here. */
export function localActions(dir, query = {}) {
  const { kind, subject, after, before, limit = 50 } = query
  if (kind !== undefined && !ACTION_KINDS.includes(kind)) throw new Error(`Choose a kind from ${ACTION_KINDS.join(", ")}.`)
  if (after !== undefined && !(Number.isSafeInteger(after) && after >= 0)) throw new Error("Use --after with epoch milliseconds.")
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("Use a limit from 1 to 200.")
  const rows = listActions(dir, { kind, subject, after, before, limit: limit + 1 })
  const actions = rows.slice(0, limit)
  return { actions, nextCursor: rows.length > limit ? actionCursor(actions.at(-1)) : null }
}

export function describeAction(row) {
  const when = new Date(row.at).toISOString().replace("T", " ").slice(0, 19)
  const cause = row.cause ? ` · ${row.cause}` : ""
  const detail = row.detail ? `  ${JSON.stringify(row.detail)}` : ""
  return `${when}  ${row.kind}  ${row.subjectKind} ${row.subject}${cause}  ${row.outcome}${detail}`
}
