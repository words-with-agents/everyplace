import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test } from "node:test"
import { createDatabaseConnectionStore } from "@vite-hub/connections/server"
import { serviceVault } from "../server/utils/service-vault.ts"
import { testDb } from "./helpers.ts"

const key = () => randomBytes(32).toString("base64")

test("a person is signed in only to the services they signed in to", async () => {
  const db = testDb(), keys = key()
  const store = createDatabaseConnectionStore({ db, encryptionKeys: [Buffer.from(keys, "base64")], owner: "ana" })
  const state = { scopes: [], updatedAt: new Date().toISOString() }
  await store.state.put({ ...state, name: "sv_1", status: "connected" })
  await store.state.put({ ...state, name: "sv_2", status: "revoked" })
  const connected = async (keys: string, person: string) =>
    Object.entries(await serviceVault(db, keys, person).accounts(["sv_1", "sv_2", "sv_3"])).filter(([, { connected }]) => connected).map(([id]) => id)
  assert.deepEqual(await connected(keys, "ana"), ["sv_1"])
  assert.deepEqual(await connected(keys, "ben"), [])
  assert.deepEqual(await connected(`${key()}, ${keys}`, "ana"), ["sv_1"], "a new key can go before the old one")
})

test("nothing opens without a whole key and a person", () => {
  const db = testDb()
  for (const keys of ["", " , ", "short", `${key()},short`]) assert.throws(() => serviceVault(db, keys, "ana"), /EVERYPLACE_SERVICES_KEYS/)
  for (const person of ["", " ", undefined as never]) assert.throws(() => serviceVault(db, key(), person))
})
