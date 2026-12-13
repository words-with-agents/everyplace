import { defineValidatedHandler, getValidatedRouterParams, HTTPError } from "h3"
import * as v from "valibot"
import { useAuth } from "vite-hub/auth/server"
import { db } from "vite-hub/database"
import { requireRateLimit } from "vite-hub/rate-limit"
import { requireUser } from "../../../../../utils/user"
import { ItemParams } from "../../../../../utils/everyplace-schemas"
import { githubSkill } from "../../../../../utils/github-skill"

const body = v.strictObject({
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  push: v.optional(v.strictObject({
    mode: v.picklist(["direct", "pull-request"]),
    branch: v.string(),
    sha: v.pipe(v.string(), v.regex(/^[a-f0-9]{40}$/)),
  })),
})

export default defineValidatedHandler({
  validate: { body },
  async handler(event) {
    if (event.req.headers.get("origin") !== event.url.origin)
      throw new HTTPError({ status: 403, message: "Manage GitHub from the skill editor." })
    const user = await requireUser(event)
    const { id, itemId } = await getValidatedRouterParams(event, ItemParams)
    await requireRateLimit(event, "github-skill", { limit: 20, window: "1m", key: user.id })
    const auth = useAuth(event)
    const headers = event.req.headers
    const accounts = await auth.api.listUserAccounts({ headers })
    const github = accounts.find(account => account.providerId === "github")
    if (!github) return { state: "connect" } as const
    const { accessToken } = await auth.api.getAccessToken({ headers, body: { accountId: github.id } })
    if (!accessToken) return { state: "connect" } as const
    return githubSkill(db, user.id, id, itemId, await event.req.json(), accessToken)
  },
})
