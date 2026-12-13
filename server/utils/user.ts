import type { H3Event } from "h3"
import { requireAuth } from "vite-hub/auth/server"

export async function requireUser(event: H3Event) {
  return (await requireAuth(event)).user
}
