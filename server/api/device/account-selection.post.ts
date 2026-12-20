import { useAuth } from "vite-hub/auth/server"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { machineFromToken, setAccountSelection } from "../../utils/everyplace"
import { AccountSelection } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: AccountSelection },
  async handler(event) {
    const machine = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
    return setAccountSelection(db, machine, await event.req.json())
  },
})
