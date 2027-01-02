import type { View } from "../../shared/workspace-routes"

export interface SessionUser {
  id: string
  name: string
  email: string
  emailVerified: boolean
  image?: string | null
  views: readonly View[]
}

export interface AuthProviders {
  github: boolean
  google: boolean
  passkey: boolean
  passkeySignup: boolean
}

/** The signed-in person and the ways in, from /api/session. Server rendering reads it with the session cookie. */
export const useEveryplaceSession = () =>
  useFetch<{ user: SessionUser | null; providers: AuthProviders; services?: true }>("/api/session", {
    key: "everyplace-session",
    dedupe: "defer",
  })

/** A Better Auth client failure as one sentence, or null when the person closed the passkey prompt. */
export function authErrorText(error: { code?: string; message?: string } | null | undefined, fallback: string) {
  if (!error) return null
  // Browsers report a closed prompt and one that ran out of time as the same error, and the auth client passes it on with this code.
  if (["AUTH_CANCELLED", "ERROR_CEREMONY_ABORTED", "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY"].includes(error.code ?? "")) return null
  return error.message || fallback
}

/** A readable default name for a new passkey, from the device it was made on. */
export function passkeyDeviceName() {
  const agent = navigator.userAgent
  const device = /iPhone/.test(agent)
    ? "iPhone"
    : /iPad/.test(agent)
      ? "iPad"
      : /Mac/.test(agent)
        ? "Mac"
        : /Android/.test(agent)
          ? "Android"
          : /Windows/.test(agent)
            ? "Windows"
            : /Linux|X11/.test(agent)
              ? "Linux"
              : "this device"
  return `Passkey on ${device}`
}
