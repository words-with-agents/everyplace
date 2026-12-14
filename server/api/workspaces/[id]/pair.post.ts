import { defineHandler, getValidatedQuery, getValidatedRouterParams } from "h3"
import * as v from "valibot"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { createPairing } from "../../../utils/everyplace"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"

/** A one-use code, valid 10 minutes, that `everyplace pair` trades for a computer token. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const { skillsOnly } = await getValidatedQuery(event, v.strictObject({ skillsOnly: v.optional(v.picklist(["true", "false"])) }))
  return createPairing(db, user.id, id, skillsOnly === "true")
})
