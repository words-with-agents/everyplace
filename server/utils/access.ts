import type { BetterAuthOptions } from "better-auth"
import { drizzleAdapter, type DrizzleAdapterConfig } from "better-auth/adapters/drizzle"
import { createAccessControl } from "better-auth/plugins/access"
import { eq } from "drizzle-orm"
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core"
import { workspaceViews } from "../../shared/workspace-routes.ts"
import { session as authSession, user as authUser } from "../databases/default/auth.ts"
import type { AuthAccessPolicy } from "vite-hub/auth"
import type { useServerEnv } from "vite-hub/env"

/** Which ways in this deployment offers. A provider is on once its client id and secret are both set. */
export function authProviders(env: ReturnType<typeof useServerEnv>) {
  const github = Boolean(env.auth.github.clientId.unseal() && env.auth.github.clientSecret.unseal())
  const google = Boolean(env.auth.google.clientId.unseal() && env.auth.google.clientSecret.unseal())
  // A passkey made without GitHub or Google proves nobody's email, so it can only create an account when the
  // deployment lets anyone in. Passkeys added from the account menu work either way.
  const passkeySignup = parseMembers(env.everyplace.members.unseal()).size === 0
  return { github, google, passkey: true, passkeySignup }
}

// New dashboard pages stay private until a role explicitly grants them.
const access = createAccessControl({ dashboard: workspaceViews })
const member = access.newRole({
  dashboard: ["home", "computers", "workflows", "plugins", "guide", "skills", "add-skill", "connections", "models", "webhooks", "tasks", "scripts", "instructions", "usage", "history", "doctor", "feedback"],
})
const operator = access.newRole({ dashboard: [...member.statements.dashboard, "teleproxy"] })
// The `/link` playground is for product administrators (`EVERYPLACE_PRODUCT_ADMINS`) only.
const admin = access.newRole({ dashboard: [...member.statements.dashboard, "link"] })
const adminOperator = access.newRole({ dashboard: [...operator.statements.dashboard, "link"] })

export function isListedUser(userId: string, users: string) {
  return !!userId && users.split(",").some(id => id.trim() === userId)
}

export function dashboardRole(userId: string, teleproxyUsers: string, productAdmins = "") {
  const teleproxy = isListedUser(userId, teleproxyUsers)
  if (isListedUser(userId, productAdmins)) return teleproxy ? adminOperator : admin
  return teleproxy ? operator : member
}

export function canUseTeleproxy(userId: string, users: string) {
  return dashboardRole(userId, users).authorize({ dashboard: ["teleproxy"] }).success
}

export function parseMembers(raw: string) {
  return new Set(
    raw
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  )
}

/** `isMember()` for a list that `parseMembers()` already read. */
export function isAllowedMember(person: { email: string; emailVerified?: boolean | null }, allowed: ReadonlySet<string>) {
  if (!allowed.size) return true
  return Boolean(person.emailVerified) && allowed.has(person.email.toLowerCase())
}

/**
 * Whether this person may have an account. `EVERYPLACE_MEMBERS` lists the emails allowed in; empty lets anyone in, each
 * with their own workspace. Only an email a sign-in method verified counts, so nobody gets in by typing an address.
 */
export function isMember(person: { email: string; emailVerified?: boolean | null }, env: ReturnType<typeof useServerEnv>) {
  return isAllowedMember(person, parseMembers(env.everyplace.members.unseal()))
}

export function memberPolicy(allowed: ReadonlySet<string>): AuthAccessPolicy | undefined {
  if (!allowed.size) return
  return { allow: ({ user }) => isAllowedMember(user, allowed), recheck: "5m" }
}

const JWKS_CACHE_TTL_MS = 5 * 60_000

interface CachedJwks {
  expiresAt: number
  rows: Record<string, unknown>[]
}

// Keyed on the Drizzle database object so tests with distinct SQLite instances never cross-contaminate.
const jwksCache = new WeakMap<object, CachedJwks>()

// Boxed Reflect.get lets the generic DBAdapter methods return narrowed Drizzle rows without bare type assertions.
function readBox<T>(box: object): T {
  return Reflect.get(box, "value")
}

type AuthDb = SQLiteAsyncDatabase<"async" | "sync", unknown>

function isSingleTokenEq(where: readonly { field: string; value: unknown; operator?: string; mode?: string }[]): string | null {
  if (where.length !== 1) return null
  const clause = where[0]
  if (!clause || clause.field !== "token") return null
  if (clause.operator !== undefined && clause.operator !== "eq") return null
  if (clause.mode !== undefined && clause.mode !== "sensitive") return null
  return typeof clause.value === "string" ? clause.value : null
}

function isSingleIdEq(where: readonly { field: string; value: unknown; operator?: string; mode?: string }[]): string | null {
  if (where.length !== 1) return null
  const clause = where[0]
  if (!clause || clause.field !== "id") return null
  if (clause.operator !== undefined && clause.operator !== "eq") return null
  if (clause.mode !== undefined && clause.mode !== "sensitive") return null
  return typeof clause.value === "string" ? clause.value : null
}

function isUserOnlyJoin(join: Record<string, unknown> | undefined): boolean {
  if (!join || join.user !== true) return false
  return Object.keys(join).length === 1
}

/**
 * Wraps Better Auth's Drizzle adapter to collapse `findSession(token)` into a single SQL JOIN and cache individual `jwks` lookups
 * in isolate memory for five minutes, invalidating on any `jwks` mutation.
 */
export function createAuthDatabase(db: AuthDb, schema: DrizzleAdapterConfig["schema"]) {
  const baseFactory = drizzleAdapter(db, { provider: "sqlite", schema })
  return (options: BetterAuthOptions) => {
    const adapter = baseFactory(options)
    const baseFindOne = adapter.findOne
    const baseFindMany = adapter.findMany
    const baseCreate = adapter.create
    const baseUpdate = adapter.update
    const baseUpdateMany = adapter.updateMany
    const baseDelete = adapter.delete
    const baseDeleteMany = adapter.deleteMany
    const baseConsumeOne = adapter.consumeOne
    const baseIncrementOne = adapter.incrementOne

    const readJwks = async (allowCached: boolean): Promise<{ rows: Record<string, unknown>[]; fresh: boolean }> => {
      const now = Date.now()
      const cached = jwksCache.get(db)
      if (allowCached && cached && cached.expiresAt > now) {
        return { rows: cached.rows, fresh: false }
      }
      const rows = await baseFindMany<Record<string, unknown>>({ model: "jwks" })
      if (rows.length > 0) {
        jwksCache.set(db, { expiresAt: now + JWKS_CACHE_TTL_MS, rows })
      } else {
        jwksCache.delete(db)
      }
      return { rows, fresh: true }
    }

    const invalidateJwks = (model: string) => {
      if (model === "jwks") jwksCache.delete(db)
    }

    adapter.findOne = async <T>(data: Parameters<typeof baseFindOne>[0]): Promise<T | null> => {
      if (data.model === "session" && !data.select && isUserOnlyJoin(data.join)) {
        const token = isSingleTokenEq(data.where)
        if (token !== null) {
          const [row] = await db
            .select({ session: authSession, user: authUser })
            .from(authSession)
            .innerJoin(authUser, eq(authUser.id, authSession.userId))
            .where(eq(authSession.token, token))
            .limit(1)
          if (!row) return null
          return readBox<T>({ value: { ...row.session, user: row.user } })
        }
      }
      if (data.model === "jwks" && !data.select && !data.join) {
        const id = isSingleIdEq(data.where)
        if (id !== null) {
          const { rows, fresh } = await readJwks(true)
          const hit = rows.find(row => row.id === id)
          if (hit) return readBox<T>({ value: hit })
          if (fresh) return null
          // A miss against a warm cache may be a newly rotated key from another isolate.
          jwksCache.delete(db)
        }
      }
      return baseFindOne<T>(data)
    }

    adapter.findMany = async <T>(data: Parameters<typeof baseFindMany>[0]): Promise<T[]> => {
      if (
        data.model === "jwks"
        && !data.where?.length
        && !data.select?.length
        && !data.join
        && !data.sortBy
        && !data.offset
        && data.limit === undefined
      ) {
        // Better Auth verifies tokens by searching the list locally. Only an ID lookup
        // can detect a cache miss after another isolate rotates its signing key.
        const { rows } = await readJwks(false)
        return readBox<T[]>({ value: [...rows] })
      }
      return baseFindMany<T>(data)
    }

    adapter.create = async (data) => {
      invalidateJwks(data.model)
      try {
        return await baseCreate(data)
      } finally {
        invalidateJwks(data.model)
      }
    }

    adapter.update = async (data) => {
      invalidateJwks(data.model)
      try {
        return await baseUpdate(data)
      } finally {
        invalidateJwks(data.model)
      }
    }

    adapter.updateMany = async (data) => {
      invalidateJwks(data.model)
      try {
        return await baseUpdateMany(data)
      } finally {
        invalidateJwks(data.model)
      }
    }

    adapter.delete = async (data) => {
      invalidateJwks(data.model)
      try {
        return await baseDelete(data)
      } finally {
        invalidateJwks(data.model)
      }
    }

    adapter.deleteMany = async (data) => {
      invalidateJwks(data.model)
      try {
        return await baseDeleteMany(data)
      } finally {
        invalidateJwks(data.model)
      }
    }

    adapter.consumeOne = async (data) => {
      invalidateJwks(data.model)
      try {
        return await baseConsumeOne(data)
      } finally {
        invalidateJwks(data.model)
      }
    }

    adapter.incrementOne = async (data) => {
      invalidateJwks(data.model)
      try {
        return await baseIncrementOne(data)
      } finally {
        invalidateJwks(data.model)
      }
    }

    return adapter
  }
}
