import * as v from "valibot"
import { ImportProfile } from "./item-rules.ts"

export const appSlug = v.pipe(v.string(), v.regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/))
const state = v.picklist([
  "saved", "reconnect", "unavailable", "credentials_rejected", "forbidden", "upstream_unavailable", "check_failed",
])
export const accountFields = { slug: appSlug, accounts: v.pipe(v.array(state), v.maxLength(100)) }
const connection = v.strictObject({
  itemId: v.pipe(v.string(), v.regex(/^it_[a-z0-9]{1,40}$/)),
  readVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
})
export const InventoryBody = v.strictObject({
  profile: ImportProfile,
  version: v.pipe(v.number(), v.integer(), v.minValue(0)),
  apps: v.pipe(
    v.array(v.strictObject({ ...accountFields, connection: v.optional(connection) })),
    v.maxLength(200),
    v.check(apps => new Set(apps.map(app => app.slug)).size === apps.length),
  ),
})
export type Inventory = Omit<v.InferOutput<typeof InventoryBody>, "profile">
