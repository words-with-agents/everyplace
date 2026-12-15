import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { deviceAnswerFromToken } from "../../utils/computer-activity"
import { AnswerQuery } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: AnswerQuery },
  async handler(event) {
    const { id } = await event.req.json()
    return deviceAnswerFromToken(db, event.req.headers.get("authorization"), id)
  },
})
