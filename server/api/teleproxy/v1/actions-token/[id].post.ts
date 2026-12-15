import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { isMember } from "../../../../utils/access"
import { WorkspaceParams } from "../../../../utils/everyplace-schemas"
import { exchangeActionsToken } from "../../../../utils/teleproxy-exchange"

export default defineHandler(async event => {
  event.res.headers.set("cache-control", "no-store")
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const env = useServerEnv(event)
  return exchangeActionsToken(db, id, event.req.headers.get("authorization"), env.everyplace.teleproxyUsers.unseal(),
    person => isMember(person, env), env.everyplace.actionsSigningKey.unseal())
})
