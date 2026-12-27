import { useLogger } from "evlog/nitro/v3"
import { assertBodySize, defineHandler, getValidatedRouterParams, readValidatedBody } from "h3"
import { db } from "vite-hub/database"
import { MAX_ITEMS_BATCH_REQUEST_BYTES, saveItemsBatchInput, WorkspaceParams } from "../../../../utils/everyplace-schemas"
import { saveItemsBatch } from "../../../../utils/items-batch"
import { requireUser } from "../../../../utils/user"

/** Saves up to 200 items in batched D1 round-trips, isolating per-item conflicts. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  assertBodySize(event, MAX_ITEMS_BATCH_REQUEST_BYTES)
  const input = await readValidatedBody(event, saveItemsBatchInput)
  useLogger(event).set({ count: input.items.length })
  return saveItemsBatch(db, user.id, id, input)
})
