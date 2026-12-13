import { mcpOAuth } from "vite-hub/auth/mcp"
import { passkey } from "@better-auth/passkey"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError } from "better-auth/api"
import { eq } from "drizzle-orm"
import * as v from "valibot"
import { defineAuth } from "vite-hub/auth"
import { useRuntimeConfig } from "nuxt/server"
import { db, schema } from "vite-hub/database"
import { user as users } from "./databases/default/auth"
import { authProviders, isMember } from "./utils/access"
import { serverOnlyOAuthOptions } from "./utils/oauth-options"
import { HOSTED_ORIGIN, isHostedOrigin } from "../shared/origin"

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

/**
 * Who can sign in, and how.
 *
 * GitHub and Google each turn on once their client id and secret are set; the sign-in card shows the missing ones as
 * not set up. Passkeys always work: someone signed in adds them from Account, and when `EVERYPLACE_MEMBERS` is empty a
 * new person can create an account with a passkey alone (`registration.requireSession: false`). That account's email
 * is unverified, so Better Auth never links a GitHub or Google sign-in to it on its own (`requireLocalEmailVerified`);
 * its owner links them from Account instead.
 *
 * `EVERYPLACE_MEMBERS` limits accounts to those emails, verified by GitHub or Google; someone removed from it since can't
 * start a new session. The dev server also takes email and password, so QA can sign in without a provider.
 */
export default defineAuth(({ env, requestOrigin }) => {
  const providers = authProviders(env)
  const origin = useRuntimeConfig().everyplaceHosted && !isHostedOrigin(requestOrigin) ? HOSTED_ORIGIN : requestOrigin
  return {
    disabledPaths: serverOnlyOAuthOptions.disabledPaths,
    appName: "Everyplace",
    baseURL: origin,
    database: drizzleAdapter(db, { provider: "sqlite", schema }),
    secret: env.auth.secret.unseal(),
    route: false,
    advanced: origin.startsWith("https://") ? { useSecureCookies: true } : {},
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
    databaseHooks: {
      user: {
        create: { before: async (person) => (isMember(person, env) ? { data: person } : false) },
      },
      session: {
        create: {
          // Someone taken off EVERYPLACE_MEMBERS since they joined can't sign in again.
          before: async (session) => {
            const [person] = await db
              .select({ email: users.email, emailVerified: users.emailVerified })
              .from(users)
              .where(eq(users.id, session.userId))
              .limit(1)
            if (!person || !isMember(person, env)) return false
          },
        },
      },
    },
    plugins: [
      ...mcpOAuth({ resource: `${origin}/mcp`, loginPage: "/oauth" }),
      passkey({
        rpName: "Everyplace",
        rpID: new URL(origin).hostname,
        origin,
        registration: {
          requireSession: false,
          // Signed out, this is a passkey-first sign-up: the account is created once the passkey verifies.
          resolveUser: async ({ context }) => {
            if (!providers.passkeySignup)
              throw new APIError("FORBIDDEN", {
                message: "Everyplace is invite only. Sign in with GitHub or Google first.",
              })
            const { name, email } = signupFrom(context)
            await assertEmailFree(email)
            return { id: crypto.randomUUID(), name: email, displayName: name }
          },
          afterVerification: async ({ ctx, context }) => {
            if (ctx.context.session?.user) return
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
})
