import { requireRateLimit } from "vite-hub/rate-limit"
import { defineHandler, HTTPError, readBody } from "h3"
import * as v from "valibot"
import { comments } from "../comments"
import { requireUser } from "../utils/user"

const feedback = v.object({ message: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000)) })

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  await requireRateLimit(event, "send-feedback", { limit: 6, window: "1m" })
  const input = v.safeParse(feedback, await readBody(event))
  if (!input.success) throw new HTTPError({ status: 400, message: "Write between 1 and 2,000 characters." })

  const [error] = await comments.create({
    page: "/",
    body: input.output.message,
    author: { id: user.id, name: user.name },
  })
  if (error) throw new HTTPError({ status: 503, message: "Your feedback could not be saved. Try again." })
  return { ok: true }
})
