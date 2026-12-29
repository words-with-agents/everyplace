import type { BetterAuthOptions } from "better-auth"
import { mcpOAuth } from "vite-hub/auth/mcp"
import { passkey } from "@better-auth/passkey"
import { deviceAuthorization } from "better-auth/plugins"
import { apiKeys } from "./utils/machine-keys"
import { APIError } from "better-auth/api"
import { eq } from "drizzle-orm"
import * as v from "valibot"
import { defineAuth } from "vite-hub/auth"
import { useRuntimeConfig } from "nuxt/server"
import { db, schema } from "vite-hub/database"
import { user as users } from "./databases/default/auth"
import { authProviders, createAuthDatabase, isAllowedMember, memberPolicy, parseMembers } from "./utils/access"
import { endOtherChecks, guardPasskeys, keepPasskeyCheck, refuseOtherPasskeys } from "./utils/recent-passkey"
import { sweepExpiredSessions } from "./utils/sessions"
import { serverOnlyOAuthOptions } from "./utils/oauth-options"
import { organizationPaths, organizationPlugin } from "./utils/organization-plugin"
import { HOSTED_ORIGIN, isHostedOrigin } from "../shared/origin"
import { ASK_SCOPE } from "../shared/service-scope"
import { DEVICE_CLIENT_ID, DEVICE_CODE_TTL, DEVICE_PATH, DEVICE_POLL_INTERVAL } from "../shared/device-pairing"

/** What the sign-up form sends with a passkey-first sign-up, as the passkey plugin's `context` string. */
const PasskeySignup = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
    email: v.pipe(v.string(), v.trim(), v.toLowerCase(), v.email(), v.maxLength(254)),
  }),
)

function signupFrom(context: string | null | undefined) {
  const parsed = v.safeParse(PasskeySignup, context ?? "")
  if (!parsed.success) throw new APIError("BAD_REQUEST", { message: "Enter your name and a valid email." })
  return parsed.output
}

async function assertEmailFree(email: string) {
  const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
  if (taken)
    throw new APIError("BAD_REQUEST", {
      message: "An account already uses this email. Sign in with its passkey, GitHub or Google.",
    })
}

/*
 * ViteHub Auth runs the Definition callback on each request and reuses a Better Auth instance only when the callback
 * returns the same adapter, hooks and plugins as before. So the adapter is created once, and the hooks, access policy
 * and plugins once per origin and member list. The origin comes from the request, so the list of them has a limit.
 */
const database = createAuthDatabase(db, schema)
const MAX_MEMOIZED_ORIGINS = 16

function buildAuthParts(origin: string, membersList: string, services: boolean) {
  const allowed = parseMembers(membersList)
  const passkeySignup = allowed.size === 0
  return {
    databaseHooks: {
      session: {
        create: {
          after: async (session, ctx) => {
            // Only these two open a session with a passkey: a sign-in, and an account that starts with one.
            if (services && ctx && ["/passkey/verify-authentication", "/passkey/verify-registration"].includes(ctx.path)) await keepPasskeyCheck(ctx, session.id)
            await sweepExpiredSessions(db)
          },
        },
      },
      user: {
        create: { before: async (person) => (isAllowedMember(person, allowed) ? { data: person } : false) },
      },
    } satisfies BetterAuthOptions["databaseHooks"],
    hooks: services ? { before: guardPasskeys(db), after: endOtherChecks(db) } : {},
    policy: memberPolicy(allowed),
    plugins: [
      ...mcpOAuth({ resource: `${origin}/mcp`, loginPage: "/oauth", scopes: services ? [ASK_SCOPE] : [] }),
      apiKeys(),
      // `everyplace pair` asks for a code here and a person approves it at /device. The CLI never takes the plugin's
      // session token: /device/token is off, and POST /api/device/pair trades an approved code for a computer token.
      deviceAuthorization({
        verificationUri: DEVICE_PATH,
        expiresIn: DEVICE_CODE_TTL,
        interval: DEVICE_POLL_INTERVAL,
        validateClient: (clientId) => clientId === DEVICE_CLIENT_ID,
      }),
      organizationPlugin(),
      passkey({
        rpName: "Everyplace",
        rpID: new URL(origin).hostname,
        origin,
        authentication: services ? { afterVerification: refuseOtherPasskeys(db) } : {},
        registration: {
          requireSession: false,
          // Signed out, this is a passkey-first sign-up: the account is created once the passkey verifies.
          resolveUser: async ({ context }) => {
            if (!passkeySignup)
              throw new APIError("FORBIDDEN", {
                message: "Everyplace is invite only. Sign in with GitHub or Google first.",
              })
            const { name, email } = signupFrom(context)
            await assertEmailFree(email)
            return { id: crypto.randomUUID(), name: email, displayName: name }
          },
          afterVerification: async ({ ctx, context }) => {
            if (ctx.context.session?.user) {
              if (services) await keepPasskeyCheck(ctx, ctx.context.session.session.id)
              return
            }
            const { name, email } = signupFrom(context)
            await assertEmailFree(email)
            const created = await ctx.context.internalAdapter.createUser(
              { name, email, emailVerified: false },
              { method: "passkey" },
            )
            if (!created) throw new APIError("FORBIDDEN", { message: "Everyplace is invite only." })
            return { userId: created.id }
          },
        },
      }),
    ],
  }
}

const cachedAuthParts = new Map<string, ReturnType<typeof buildAuthParts>>()

function authParts(origin: string, membersList: string, services: boolean) {
  const key = `${origin}\0${membersList}\0${services}`
  const existing = cachedAuthParts.get(key)
  if (existing) {
    cachedAuthParts.delete(key)
    cachedAuthParts.set(key, existing)
    return existing
  }
  const parts = buildAuthParts(origin, membersList, services)
  cachedAuthParts.set(key, parts)
  if (cachedAuthParts.size > MAX_MEMOIZED_ORIGINS) {
    const oldest = cachedAuthParts.keys().next().value
    if (oldest !== undefined) cachedAuthParts.delete(oldest)
  }
  return parts
}

/**
 * Who can sign in, and how.
 *
 * GitHub and Google each turn on once their client id and secret are set; the sign-in card shows the missing ones as
 * not set up. Passkeys always work: someone signed in adds them from Account, and when `EVERYPLACE_MEMBERS` is empty a
 * new person can create an account with a passkey alone (`registration.requireSession: false`). That account's email
 * is unverified, so Better Auth never links a GitHub or Google sign-in to it on its own (`requireLocalEmailVerified`);
 * its owner links them from Account instead.
 *
 * The access policy caches allowed sessions for five minutes and resets immediately when `EVERYPLACE_MEMBERS` changes. The dev server also accepts email and password.
 */
export default defineAuth(({ env, requestOrigin }) => {
  const providers = authProviders(env)
  const origin = useRuntimeConfig().everyplaceHosted && !isHostedOrigin(requestOrigin) ? HOSTED_ORIGIN : requestOrigin
  const { databaseHooks, hooks, policy, plugins } = authParts(origin, env.everyplace.members.unseal(), env.everyplace.services === "on")
  return {
    disabledPaths: [...serverOnlyOAuthOptions.disabledPaths, ...organizationPaths, "/device/token", "/api-key/create", "/api-key/update"],
    appName: "Everyplace",
    baseURL: origin,
    database,
    secret: env.auth.secret.unseal(),
    route: false,
    advanced: {
      ...(origin.startsWith("https://") ? { useSecureCookies: true } : {}),
      // A dev server behind `tailscale serve` needs the https origin its browser used, or it refuses every sign-in.
      ...(import.meta.dev ? { trustedProxyHeaders: true } : {}),
    },
    socialProviders: {
      ...(providers.github
        ? {
            github: {
              clientId: env.auth.github.clientId.unseal(),
              clientSecret: env.auth.github.clientSecret.unseal(),
            },
          }
        : {}),
      ...(providers.google
        ? {
            google: {
              clientId: env.auth.google.clientId.unseal(),
              clientSecret: env.auth.google.clientSecret.unseal(),
              prompt: "select_account" as const,
            },
          }
        : {}),
    },
    emailAndPassword: { enabled: import.meta.dev === true },
    account: { accountLinking: { enabled: true, requireLocalEmailVerified: true } },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    databaseHooks,
    hooks,
    access: { policy },
    plugins,
  }
})
