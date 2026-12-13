import { type H3Event, HTTPError } from "h3"
import { useAuth } from "vite-hub/auth/server"

export interface SessionUser {
  id: string
  name: string
  email: string
  image: string | null
}

/** The signed-in person, or null. Read once per request, so middleware and handlers share it. */
export function optionalUser(event: H3Event): Promise<SessionUser | null> {
  return (event.context.everyplaceUser ??= useAuth(event)
    .api.getSession({ headers: event.req.headers })
    .then((session) =>
      session?.user
        ? {
            id: session.user.id,
            name: session.user.name,
            email: session.user.email,
            image: session.user.image ?? null,
          }
        : null,
    ))
}

/** The signed-in person, or a 401. Every workspace read and write scopes by its `id`. */
export async function requireUser(event: H3Event): Promise<SessionUser> {
  const user = await optionalUser(event)
  if (!user) throw new HTTPError({ status: 401, message: "Sign in to continue." })
  return user
}

declare module "h3" {
  interface H3EventContext {
    everyplaceUser?: Promise<SessionUser | null>
  }
}
