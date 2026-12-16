import { and, eq } from "drizzle-orm"
import { HTTPError } from "h3"
import type { OperationContext } from "vite-hub/operations"
import { user } from "../databases/default/auth.ts"
import { consoleLinks } from "../databases/default/everyplace.ts"
import { verifiedCaller } from "./console-link.ts"
import { batchQueries, type Db } from "./everyplace.ts"

const personColumns = { id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified }

export async function operationUser(db: Db, context: OperationContext) {
  const caller = verifiedCaller(context)
  const [direct, linked] = await batchQueries(db, [
    () => db.select(personColumns).from(user)
      .where(and(eq(user.email, caller.email), eq(user.emailVerified, true))),
    () => db.select(personColumns).from(consoleLinks)
      .innerJoin(user, eq(user.id, consoleLinks.userId))
      .where(and(
        eq(consoleLinks.consoleId, caller.id),
        eq(consoleLinks.consoleEmail, caller.email),
        eq(consoleLinks.userEmail, user.email),
        eq(user.emailVerified, true),
      )),
  ] as const)
  if (direct[0]) return direct[0]
  if (linked.length !== 1)
    throw new HTTPError({ status: 403, message: "Use the same verified email or link ViteHub Console in Settings, under Sign-in." })
  return linked[0]!
}
