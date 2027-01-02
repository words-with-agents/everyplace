import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { setAccountSelectionFromToken } from "../../utils/everyplace"
import { AccountEdit } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: AccountEdit },
  async handler(event) {
    return setAccountSelectionFromToken(db, event.req.headers.get("authorization"), await event.req.json())
  },
})
