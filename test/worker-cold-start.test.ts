import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { defineAuth } from "vite-hub/auth"
import { handleAuthRequest, resetAuth } from "@vite-hub/auth/internal/server"
import { checkBuiltAuthPages, setAuthRuntimeEnvResolver } from "@vite-hub/auth/runtime/server"
import { authSchema } from "../server/databases/default/auth.ts"
import * as everyplaceSchema from "../server/databases/default/everyplace.ts"
import skillCatalogMiddleware from "../server/middleware/skill-catalog.ts"
import { createAuthDatabase } from "../server/utils/access.ts"
import { testDb } from "./helpers.ts"

const ORIGIN = "https://everyplace.test"
const SECRET = "cold-start-test-secret-0123456789abcdef"

test("vitehub-auth-deferred plugin registers server env resolver without importing #vitehub/auth/definition", () => {
  const pluginSource = readFileSync(new URL("../scripts/vitehub-auth-deferred.ts", import.meta.url), "utf8")
  assert.equal(/import\b.*#vitehub\/auth\/definition/.test(pluginSource), false, "deferred auth plugin must not import #vitehub/auth/definition")
  assert.equal(pluginSource.includes("#vitehub/auth/definition"), false, "deferred auth plugin must not reference #vitehub/auth/definition")
  assert.ok(pluginSource.includes('from "#vitehub/env/server"'), "deferred auth plugin must import useServerEnv from #vitehub/env/server")
  assert.ok(pluginSource.includes('from "@vite-hub/auth/runtime/server"'), "deferred auth plugin must import setAuthRuntimeEnvResolver from @vite-hub/auth/runtime/server")
  assert.ok(pluginSource.includes("setAuthRuntimeEnvResolver(useServerEnv)"), "deferred auth plugin must register global env resolver without passing definition")

  const nuxtConfig = readFileSync(new URL("../nuxt.config.ts", import.meta.url), "utf8")
  assert.ok(nuxtConfig.includes("/@vite-hub/auth/dist/runtime/nuxt.js"), "nuxt.config.ts must match @vite-hub/auth runtime Nitro plugin")
  assert.ok(nuxtConfig.includes("scripts/vitehub-auth-deferred.ts"), "nuxt.config.ts must swap in scripts/vitehub-auth-deferred.ts")
  assert.ok(nuxtConfig.includes('"nitro:config"'), "nuxt.config.ts must swap Nitro plugins inside nitro:config hook")
  assert.ok(nuxtConfig.includes('replaceAll("\\\\", "/")'), "nuxt.config.ts must normalize Windows and POSIX path separators")
})

test("global setAuthRuntimeEnvResolver(useServerEnv) satisfies lazy auth definition and checkBuiltAuthPages", async (t) => {
  t.after(() => {
    setAuthRuntimeEnvResolver(undefined)
    resetAuth()
  })

  let envCalls = 0
  let observedSecret = ""
  const fakeUseServerEnv = () => {
    envCalls++
    return {
      auth: {
        secret: {
          unseal: () => SECRET,
        },
      },
    }
  }

  // Mirrors scripts/vitehub-auth-deferred.ts: register global resolver BEFORE auth definition loads.
  setAuthRuntimeEnvResolver(fakeUseServerEnv)

  const db = testDb()
  const database = createAuthDatabase(db, { ...authSchema, ...everyplaceSchema })

  // Lazily create auth definition afterwards (simulating first auth request importing #vitehub/auth/definition).
  const definition = defineAuth(({ env, requestOrigin }) => {
    const authEnv = Reflect.get(env, "auth")
    const secretBox = typeof authEnv === "object" && authEnv !== null ? Reflect.get(authEnv, "secret") : undefined
    const unseal = typeof secretBox === "object" && secretBox !== null ? Reflect.get(secretBox, "unseal") : undefined
    const secret = typeof unseal === "function" ? String(unseal()) : ""
    observedSecret = secret
    return {
      baseURL: requestOrigin,
      secret,
      database,
      logger: { disabled: true },
    }
  })

  // Mirrors .vitehub/auth/definition.ts calling checkBuiltAuthPages(definition, {}) on lazy import.
  checkBuiltAuthPages(definition, {})

  const response = await handleAuthRequest(definition, new Request(`${ORIGIN}/api/auth/get-session`))
  assert.equal(response.status, 200)
  assert.equal(await response.json(), null)
  assert.ok(envCalls >= 1, "global env resolver must be invoked on first lazy auth request")
  assert.equal(observedSecret, SECRET, "lazy auth definition must receive BETTER_AUTH_SECRET from global resolver")

  // checkBuiltAuthPages still rejects mismatched access.pages on lazy definition.
  const mismatched = defineAuth(() => ({
    baseURL: ORIGIN,
    secret: SECRET,
    database,
    access: { pages: { "/admin": "user" } },
  }))
  checkBuiltAuthPages(mismatched, {})
  await assert.rejects(
    async () => await handleAuthRequest(mismatched, new Request(`${ORIGIN}/api/auth/get-session`)),
    { code: "AUTH_PAGE_ROUTES_INVALID" },
  )
})

test("skill-catalog middleware avoids static database import and returns synchronously on non-catalog paths", () => {
  const mwSource = readFileSync(new URL("../server/middleware/skill-catalog.ts", import.meta.url), "utf8")
  assert.equal(/^import\s+.*vite-hub\/database/m.test(mwSource), false, "skill-catalog middleware must not statically import vite-hub/database")
  assert.equal(/^import\s+.*skill-catalog/m.test(mwSource), false, "skill-catalog middleware must not statically import ../utils/skill-catalog")
  assert.ok(mwSource.includes('Promise.all(['), "skill-catalog middleware should load database and catalog in parallel on demand")
  assert.ok(mwSource.includes('import("vite-hub/database")'), "skill-catalog middleware should dynamically import vite-hub/database")
  assert.ok(mwSource.includes('import("../utils/skill-catalog")'), "skill-catalog middleware should dynamically import ../utils/skill-catalog")

  for (const path of ["/", "/landing", "/api/workspaces", "/.well-known/openid-configuration", "/.well-known/skills"]) {
    const result = skillCatalogMiddleware(Reflect.get({
      event: {
        url: new URL(path, ORIGIN),
        req: new Request(new URL(path, ORIGIN)),
      },
    }, "event"))
    assert.equal(result, undefined, `expected synchronous undefined return for non-catalog path ${path}`)
  }
})
