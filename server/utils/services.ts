import { asc, eq } from "drizzle-orm"
import { H3, type H3Event } from "h3"
import { services } from "../databases/default/everyplace.ts"
import type { Db } from "./everyplace.ts"

export function listServices(db: Db, userId: string) {
  return db.select({ id: services.id, name: services.name, url: services.url, createdAt: services.createdAt })
    .from(services).where(eq(services.userId, userId)).orderBy(asc(services.createdAt), asc(services.id))
}

/** The routes under `/api/services`, for the person who is signed in. */
export function serveServices(event: H3Event, db: Db, userId: string) {
  return new H3()
    .get("/api/services", async () => ({ services: await listServices(db, userId) }))
    .handler(event)
}
