import { and, eq } from "drizzle-orm"
import { HTTPError } from "h3"
import type { OperationContext } from "vite-hub/operations"
import { user } from "../databases/default/auth.ts"
import type { Db } from "./everyplace.ts"

// A Console id is not a Everyplace id. Only a signed person with the same verified email on both sides can act.
export async function operationUser(db: Db, { access, user: caller }: OperationContext) {
  if (access.via !== "console" || caller?.emailVerified !== true || !caller.email)
    throw new HTTPError({ status: 403, message: "Sign in to ViteHub Console with a verified email." })
  const [person] = await db.select({ id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified })
    .from(user).where(and(eq(user.email, caller.email.toLowerCase()), eq(user.emailVerified, true)))
  if (!person) throw new HTTPError({ status: 403, message: "Sign in to Everyplace with the same verified email as ViteHub Console." })
  return person
}
