import { requireRateLimit } from "vite-hub/rate-limit"
import { defineValidatedHandler } from "h3"
import { sendFeedback } from "../utils/feedback"
import { FeedbackBody } from "../utils/everyplace-schemas"
import { requireUser } from "../utils/user"

export default defineValidatedHandler({
  validate: { body: FeedbackBody },
  async handler(event) {
    const user = await requireUser(event)
    await requireRateLimit(event, "send-feedback", { limit: 6, window: "1m" })
    return sendFeedback(user, (await event.req.json()).message)
  },
})
