import { timingSafeEqual } from "node:crypto"
import { FleetlinkError } from "fleetlink"
import { begin, dropFiles, finish, parseDropOrigin, readJson, readTokens, writeJson } from "./drop-oauth.mjs"

// `drop.*`: a browser paired with scope `drop` connects this computer to a Drop. Discovery, registration, the
// PKCE verifier and the state stay here, in memory, for one sign-in at a time. The page only gets the address to
// go to and status words back, never a token, a code or a verifier.

export const PENDING_MS = 10 * 60_000
const REDIRECT_PATH = "/link/drop"

const refuse = (reason, words) => new FleetlinkError(`host:${reason}`, words)
const same = (a, b) => typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** The method table for `drop.status`, `drop.begin` and `drop.finish`. All need scope `drop`. */
export function dropMethods({ where, siteOrigin, logger, now = Date.now }) {
  const files = dropFiles(where)
  let pending

  const status = () => {
    const tokens = readTokens(where)
    const config = readJson(files.config)
    return { origin: tokens?.origin ?? null, reading: Boolean(tokens && config?.enabled), starts: Boolean(tokens && config?.startOrigin === tokens.origin) }
  }

  async function start({ origin, starts } = {}) {
    let site
    try {
      site = parseDropOrigin(origin)
    } catch (error) {
      throw refuse("drop_origin", error.message)
    }
    let signIn
    try {
      signIn = await begin(site, new URL(REDIRECT_PATH, siteOrigin))
    } catch (error) {
      logger.info({ dropConnect: { event: "begin_failed" } })
      throw refuse("drop_discovery", error.message)
    }
    pending = { ...signIn.pending, starts: starts === true, expiresAt: now() + PENDING_MS }
    logger.info({ dropConnect: { event: "begun" } })
    return { authorizeUrl: signIn.authorize.href }
  }

  async function end({ state, code, iss, error } = {}) {
    if (!pending) throw refuse("drop_no_sign_in", "No sign-in is waiting. Start again.")
    if (now() > pending.expiresAt) {
      pending = undefined
      throw refuse("drop_expired", "The sign-in took too long. Start again.")
    }
    if (!same(pending.state, state)) throw refuse("drop_state", "This does not match the sign-in that started here. Start again.")
    const current = pending
    pending = undefined
    if (error !== undefined || typeof code !== "string" || !code) {
      logger.info({ dropConnect: { event: "refused" } })
      return { status: "refused" }
    }
    try {
      await finish(where, current, { code, iss })
    } catch {
      logger.info({ dropConnect: { event: "exchange_failed" } })
      throw refuse("drop_exchange", "Drop did not accept the sign-in. Nothing changed. Start again.")
    }
    const config = readJson(files.config) ?? {}
    writeJson(files.config, { ...config, enabled: true, startOrigin: current.starts ? current.origin : undefined })
    logger.info({ dropConnect: { event: "connected" } })
    return { status: "connected", origin: current.origin, starts: current.starts }
  }

  return {
    "drop.status": { scope: "drop", run: status },
    "drop.begin": { scope: "drop", run: start },
    "drop.finish": { scope: "drop", run: end },
  }
}
