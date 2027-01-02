import { randomBytes } from "node:crypto"
import { sql } from "drizzle-orm"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { session, user, verification } from "../server/databases/default/auth.ts"
import type { Caller } from "../server/utils/service-access.ts"
import { testD1 } from "./helpers.ts"
import "./online-services.ts"

// Loaded after the import above, which decides where Connections looks for a service.
const { serviceVault } = await import("../server/utils/service-vault.ts")

export const origin = "https://everyplace.test"
const FAR = new Date("2100-01-01")

/** Ana and Ben, each signed in to a browser where they just used their passkey, and the door to their online services. */
export async function servicePeople() {
  const { db, sqlite } = testD1(), now = new Date(), times = { createdAt: now, updatedAt: now }
  const server = { keys: randomBytes(32).toString("base64"), members: "", operators: "", mayGoOut: async (_userId: string) => true }
  await db.insert(user).values(["ana", "ben"].map(id => ({ id, name: id, email: `${id}@people.test`, emailVerified: true, ...times })))
  await db.insert(session).values(["ana", "ben"].map(id => ({ id: `session-${id}`, token: `token-${id}`, userId: id, expiresAt: FAR, ...times })))
  await db.insert(verification).values(["ana", "ben"].map(id => ({ id, identifier: `passkey-check:session-${id}`, value: "", expiresAt: FAR, ...times })))
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true })
  await db.run(sql`INSERT INTO jwks(id, public_key, private_key, created_at) VALUES ('key', ${JSON.stringify(await exportJWK(publicKey))}, '', 0)`)
  await db.run(sql`INSERT INTO oauth_client(id, client_id, redirect_uris) VALUES ('1', 'chat', '[]')`)
  return {
    db, sqlite, server,
    vault: (caller: Caller) => serviceVault({ db, keys: () => server.keys, members: () => server.members, operators: () => server.operators, origin, mayGoOut: userId => server.mayGoOut(userId) }, caller),
    browser: (id: string) => ({ session: `token-${id}` }),
    /** The access token of an assistant that the person gave these scopes. Better Auth keeps them as text inside JSON. */
    async assistant(id: string, scopes = ["openid", "services:read", "services:write"], audience = `${origin}/mcp`, key: CryptoKey = privateKey) {
      await db.run(sql`DELETE FROM oauth_consent WHERE user_id = ${id}`)
      await db.run(sql`INSERT INTO oauth_consent(id, client_id, user_id, scopes) VALUES (${`consent-${id}`}, 'chat', ${id}, ${JSON.stringify(JSON.stringify(scopes))})`)
      return { token: await new SignJWT({ azp: "chat", scope: scopes.join(" ") }).setProtectedHeader({ alg: "EdDSA", kid: "key" })
        .setSubject(id).setIssuer(`${origin}/api/auth`).setAudience(audience).setExpirationTime("1h").sign(key) }
    },
  }
}
