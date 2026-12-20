export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

/** The token in an `Authorization: Bearer ...` header, when it matches `pattern` (one capture group). */
export function bearerToken(authorization: string | null | undefined, pattern: RegExp): string | undefined {
  return authorization?.match(pattern)?.[1]
}

/** Compares two strings without stopping at the first difference. Different lengths never match. */
export function timingEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
