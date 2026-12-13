import { HTTPError } from "h3"
import { requireRateLimit, type RateLimitRequestEvent } from "vite-hub/rate-limit"
import { comments } from "../comments"

export async function sendFeedback(event: RateLimitRequestEvent, user: { id: string; name: string }, message: string) {
  await requireRateLimit(event, "send-feedback", { limit: 6, window: "1m", key: user.id })
  const [error] = await comments.create({
    page: "/",
    body: message,
    author: { id: user.id, name: user.name },
  })
  if (error) throw new HTTPError({ status: 503, message: "Your feedback could not be saved. Try again." })
  return { ok: true }
}
