import { HTTPError } from "h3"
import { comments } from "../comments"

export async function sendFeedback(user: { id: string; name: string }, message: string) {
  const [error] = await comments.create({
    page: "/",
    body: message,
    author: { id: user.id, name: user.name },
  })
  if (error) throw new HTTPError({ status: 503, message: "Your feedback could not be saved. Try again." })
  return { ok: true }
}
