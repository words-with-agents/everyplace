import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { setAgentMemory } from "../../../utils/everyplace"
import { AgentMemoryBody, WorkspaceParams } from "../../../utils/everyplace-schemas"
import { requireUser } from "../../../utils/user"

export default defineValidatedHandler({
  validate: { body: AgentMemoryBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const { enabled } = await event.req.json()
    return setAgentMemory(db, user.id, id, enabled)
  },
})
