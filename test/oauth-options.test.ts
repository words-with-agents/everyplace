import assert from "node:assert/strict"
import { test } from "node:test"
import { betterAuth } from "better-auth"
import { memoryAdapter } from "better-auth/adapters/memory"
import { serverOnlyOAuthOptions } from "../server/utils/oauth-options.ts"

test("linked provider credentials are available to the server but not over HTTP", async () => {
  const origin = "https://everyplace.example"
  const auth = betterAuth({
    ...serverOnlyOAuthOptions,
    baseURL: origin,
    secret: "test-only-auth-secret-2uz8en6tvw4m3ypq",
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    emailAndPassword: { enabled: true },
    socialProviders: { github: { clientId: "example", clientSecret: "example" } },
  })
  const { headers: signedIn, response } = await auth.api.signUpEmail({
    body: { name: "Owner", email: "owner@example.com", password: "test password" },
    returnHeaders: true,
  })
  const cookie = signedIn.getSetCookie().map(value => value.split(";", 1)[0]).join("; ")
  const headers = new Headers({ cookie, origin, "content-type": "application/json" })
  const { internalAdapter } = await auth.$context
  const account = await internalAdapter.linkAccount({
    userId: response.user.id,
    providerId: "github",
    accountId: "example",
    accessToken: "fixture-access",
    refreshToken: "fixture-refresh",
    scope: "public_repo",
  })
  const body = { accountId: account.id }
  for (const path of ["get-access-token", "refresh-token"]) {
    const result = await auth.handler(new Request(`${origin}/api/auth/${path}`, {
      method: "POST", headers, body: JSON.stringify(body),
    }))
    assert.equal(result.status, 404, path)
  }
  const tokens = await auth.api.getAccessToken({ headers, body })
  assert.equal(tokens.accessToken, "fixture-access")
})
