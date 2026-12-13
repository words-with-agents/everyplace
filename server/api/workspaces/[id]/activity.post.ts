import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { answerQuestion } from "../../../utils/computer-activity"
import { AnswerBody, WorkspaceParams } from "../../../utils/everyplace-schemas"
import { requireUser } from "../../../utils/user"

export default defineValidatedHandler({
  validate: { body: AnswerBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    return answerQuestion(db, user.id, id, await event.req.json())
  },
})
