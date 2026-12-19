import { FleetlinkError } from "fleetlink"
import { openHistory, readEvents, readHistory } from "./teleproxy-history.mjs"

// `teleproxy.history` and `teleproxy.events`: a browser paired with scope `teleproxy` reads the quota history
// kept next to the pool. The file is opened read-only for each call, so the writer is never blocked.

const number = (value, name) => {
  if (value === undefined) return undefined
  if (!Number.isFinite(value)) throw new FleetlinkError("host:bad_request", `${name} must be a number.`)
  return value
}
const accountId = (value, name) => {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !/^[a-f0-9]{32}$/.test(value)) throw new FleetlinkError("host:bad_request", `${name} must be an account id.`)
  return value
}

export function teleproxyMethods({ where }) {
  const read = (query) => {
    const db = openHistory(where.data, { create: false })
    if (!db) return []
    try {
      return query(db)
    } finally {
      db.close()
    }
  }
  return {
    "teleproxy.history": {
      scope: "teleproxy",
      run: (params = {}) => {
        if (params.resolution !== undefined && params.resolution !== "hour" && params.resolution !== "day")
          throw new FleetlinkError("host:bad_request", "resolution must be hour or day.")
        return { rows: read(db => readHistory(db, { account: accountId(params.account, "account"), from: number(params.from, "from"), to: number(params.to, "to"), resolution: params.resolution, limit: number(params.limit, "limit") })) }
      },
    },
    "teleproxy.events": {
      scope: "teleproxy",
      run: (params = {}) => ({ events: read(db => readEvents(db, { account: accountId(params.account, "account"), before: number(params.before, "before"), limit: number(params.limit, "limit") })) }),
    },
  }
}
