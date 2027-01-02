import { existsSync, readFileSync } from "node:fs"
import { FleetlinkError } from "fleetlink"
import { clampLimit, openHistory, readEvents, readHistory, readSeries } from "./teleproxy-history.mjs"
import { actionCursor } from "./actions.mjs"
import { localActions } from "./actions-local.mjs"

// `history.*`: the primary computer's local history, read by the web UI over FleetLink. A reader is a plain function
// over local SQLite; this file owns validation of the call and the size caps, so every reader inherits them.

export const MAX_ROWS = 200
export const MAX_BYTES = 256 * 1024

const refuse = (code, words) => new FleetlinkError(`host:${code}`, words)
const isRecord = value => typeof value === "object" && value !== null && !Array.isArray(value)

/** Readers call this for params they refuse. */
export const invalid = words => refuse("invalid_params", words)

const number = (value, name) => {
  if (value === undefined) return undefined
  if (!Number.isFinite(value)) throw invalid(`${name} must be a number.`)
  return value
}
const accountId = (value, name) => {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !/^[a-f0-9]{32}$/.test(value)) throw invalid(`${name} must be an account id.`)
  return value
}

function quotaPage(data, query, params, cursorFor) {
  const account = accountId(params.account, "account")
  const limit = clampLimit(number(params.limit, "limit") ?? MAX_ROWS, MAX_ROWS)
  const db = openHistory(data, { create: false })
  if (!db) return { rows: [] }
  try {
    const rows = query(db, { ...params, account, limit: limit + 1 })
    if (rows.length <= limit || limit === MAX_ROWS) return { rows, cursorFor }
    rows.pop()
    return { rows, cursorFor, nextCursor: cursorFor(rows.at(-1)) }
  } finally {
    db.close()
  }
}

/** Each reader is `(params, { where }) => { rows, ...rest }`; add one here to expose a history to the web UI. */
export const readers = {
  actions(params, { where }) {
    const { kind, subject, after, before, limit } = params
    try {
      const { actions, nextCursor } = localActions(where.data, { kind, subject, after, before, limit })
      return { rows: actions, nextCursor, cursorFor: actionCursor }
    } catch (error) {
      throw invalid(error.message)
    }
  },
  "teleproxy.history"({ account, limit, resolution, from, to, after, afterAccount }, { where }) {
    if (resolution !== undefined && resolution !== "hour" && resolution !== "day")
      throw invalid("resolution must be hour or day.")
    return quotaPage(where.data, readHistory, {
      account, limit, resolution, from: number(from, "from"), to: number(to, "to"),
      after: number(after, "after"), afterAccount: accountId(afterAccount, "afterAccount"),
    }, row => ({ after: row.at, afterAccount: row.account }))
  },
  // One row per account with its weekly and credit-limit readings, so a week of every account fits in one answer.
  "teleproxy.series"({ resolution, from, to, afterAccount }, { where }) {
    if (resolution !== "hour" && resolution !== "day") throw invalid("resolution must be hour or day.")
    return quotaPage(where.data, readSeries, {
      resolution, from: number(from, "from"), to: number(to, "to"), afterAccount: accountId(afterAccount, "afterAccount"),
    }, row => ({ afterAccount: row.account }))
  },
  "teleproxy.events"({ account, limit, before, beforeId }, { where }) {
    return quotaPage(where.data, readEvents, {
      account, limit, before: number(before, "before"), beforeId: number(beforeId, "beforeId"),
    }, row => ({ before: row.at, beforeId: row.id }))
  },
}

function machineIds(where) {
  if (!existsSync(where.config)) return { machineId: null, workspaceId: null }
  try {
    const config = JSON.parse(readFileSync(where.config, "utf8"))
    return { machineId: config.machineId ?? null, workspaceId: config.workspaceId ?? null }
  } catch {
    return { machineId: null, workspaceId: null }
  }
}

/** Rows past MAX_ROWS, then rows from the end until the answer fits MAX_BYTES; `truncated` says either happened. */
export function capResult({ cursorFor, ...result }) {
  const rows = Array.isArray(result.rows) ? result.rows : []
  let kept = rows.slice(0, MAX_ROWS)
  const page = () => {
    const truncated = kept.length < rows.length
    const out = { ...result, rows: kept, truncated }
    if (truncated && cursorFor) {
      if (!kept.length) throw refuse("result_too_large", "The first row exceeds the history limit.")
      out.nextCursor = cursorFor(kept.at(-1))
    }
    return out
  }
  // If the prefix alone is too large, skip the halvings that would still include it.
  const sample = 8
  if (kept.length > sample && Buffer.byteLength(JSON.stringify(kept.slice(0, sample))) > MAX_BYTES) {
    let count = kept.length
    while (count >= sample) count = Math.floor(count / 2)
    kept = kept.slice(0, count)
  }
  let out = page()
  while (Buffer.byteLength(JSON.stringify(out)) > MAX_BYTES) {
    if (!kept.length) throw refuse("result_too_large", "This reader's answer is too large even without rows.")
    kept = kept.slice(0, Math.floor(kept.length / 2))
    out = page()
  }
  return out
}

/** The method table for `history.describe` and `history.read`. Both need scope `read`. */
export function historyMethods({ where, registry = readers }) {
  return {
    "history.describe": { scope: "read", run: () => ({ ...machineIds(where), readers: Object.keys(registry) }) },
    "history.read": {
      scope: "read",
      run: (params) => {
        if (!isRecord(params) || typeof params.reader !== "string") throw invalid("Name a reader.")
        const { reader, ...rest } = params
        if (!Object.hasOwn(registry, reader)) throw refuse("unknown_reader", `No reader named ${reader}.`)
        const result = registry[reader](rest, { where })
        if (!isRecord(result)) throw refuse("reader_failed", "The reader returned no result.")
        return capResult(result)
      },
    },
  }
}
