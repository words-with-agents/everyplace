import { and, eq, or } from "drizzle-orm"
import { HTTPError } from "h3"
import type { OperationContext } from "vite-hub/operations"
import { user } from "../databases/default/auth.ts"
import { consoleLinks } from "../databases/default/everyplace.ts"
import { verifiedCaller } from "./console-link.ts"
import type { Db } from "./everyplace.ts"

export async function operationUser(db: Db, context: OperationContext) {
  const caller = verifiedCaller(context)
  const people = await db.select({ id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified })
    .from(user).leftJoin(consoleLinks, and(eq(consoleLinks.userId, user.id), eq(consoleLinks.userEmail, user.email)))
    .where(and(eq(user.emailVerified, true), or(
      eq(user.email, caller.email),
      and(eq(consoleLinks.consoleId, caller.id), eq(consoleLinks.consoleEmail, caller.email)),
    )))
  const direct = people.find(person => person.email === caller.email)
  if (direct) return direct
  if (people.length !== 1)
    throw new HTTPError({ status: 403, message: "Use the same verified email or link ViteHub Console in Account." })
  return people[0]!
}
