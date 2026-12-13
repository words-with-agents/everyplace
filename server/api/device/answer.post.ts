import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { deviceAnswer } from "../../utils/computer-activity"
import { machineFromToken } from "../../utils/everyplace"
import { AnswerQuery } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: AnswerQuery },
  async handler(event) {
    const machine = await machineFromToken(db, event.req.headers.get("authorization"))
    const { id } = await event.req.json()
    return deviceAnswer(db, machine.id, id)
  },
})
