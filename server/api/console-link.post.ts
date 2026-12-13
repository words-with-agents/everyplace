import { defineValidatedHandler, HTTPError } from "h3"
import * as v from "valibot"
import { db } from "vite-hub/database"
import { requestConsoleLink, revokeConsoleLink } from "../utils/console-link"
import { requireUser } from "../utils/user"

const body = v.variant("action", [
  v.object({ action: v.literal("request"), email: v.pipe(v.string(), v.trim(), v.toLowerCase(), v.email(), v.maxLength(254)) }),
  v.object({ action: v.literal("revoke"), id: v.string() }),
])

export default defineValidatedHandler({
  validate: { body },
  async handler(event) {
    if (event.req.headers.get("origin") !== event.url.origin)
      throw new HTTPError({ status: 403, message: "Manage Console access from Account." })
    const user = await requireUser(event)
    const input = await event.req.json()
    if (input.action === "request") await requestConsoleLink(db, user.id, input.email)
    else await revokeConsoleLink(db, user.id, input.id)
    return { ok: true }
  },
})
