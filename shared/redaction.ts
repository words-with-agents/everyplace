export const SENSITIVE_FILE = /^(\.env(\..+)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|.+\.(pem|key|p12|pfx|jks|keystore|kdbx))$|secret|token|password/i

export const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/

// Likely credentials, which nothing here may publish, label or return.
const SECRET_CASE_SENSITIVE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk|rk|pk)-[A-Za-z0-9_-]{20,}|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b/
// A JWT is matched in two steps: the header takes its whole run of characters, so a run is read once however many times it holds "eyJ".
const JWT_HEADER = /\beyJ[A-Za-z0-9_-]{10,}/g
const JWT_REST = /\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/y
const SECRET_CASE_INSENSITIVE = /\bep_(?:[a-f0-9-]{72}|[A-Za-z]{64})\b|\bacc_[a-z0-9_-]{8,}|\bbearer\s+[A-Za-z0-9._~+/-]{20,}/i
const QUERY_VALUE = /[?&](?:token|key|secret|access_token|api_key|connection)=(?=([^&\s"'${]{6,128}))/gi
// Keep the short-value check for user-token and other credential headers, but skip pagination and design fields.
const ASSIGNMENT = /\b(?:api[_-]?key|secret|(?<!(?:\b|\\[nrtbf])(?:page|design|next|continuation|sync)-)token|password|passwd)\b["']?\s*[:=]\s*["']?(?=([^\s"'$<{]{8,128}))/gi
// A key that may name a credential, then up to 128 unbroken characters of its value.
// Every length is bounded so that the window `scan` cuts around a trigger holds all that a match needs.
const NAMED_VALUE = /(?<![\w-])([\w-]*(?:token|secret|password|passwd|passphrase|key))["']?\s*[:=]\s*["']?(?=([^\s"'\\,;&)}\]<>`]{16,128}))/gi
const CREDENTIAL_NAME = /(?:^|[_-])(?:(?:access|refresh|id|auth|session|bearer|api)[_-]?token|(?:client|app|webhook|signing)[_-]?secret|(?:api|private|secret|secret[_-]?access)[_-]?key)$|(?:password|passwd|passphrase)$/
// Masked, a variable, a template, a placeholder, or a key meant to be public.
const MASKED = /^(?:[^*•….]{0,12}(?:[*•…]{3,}|…|\.{3,})[^*•….]{0,12}|\[redacted\])$/i
const NO_VALUE = /^(?:\$(?:\w+$|[{(])|(?:process|import\.meta)\.env\b|your[_-]|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?:$|=)|phc_|pk_(?:live|test)_)/
// Code that reads or computes the value: `oauth2.refreshToken`, `getToken(user)`.
const DOTTED = /^[a-z_$][\w$]*(?:\??\.[a-z_$][\w$]*)+!?$/i
const CALL = /^[a-z_$][\w$.?]*\(/i
const COOKIE = /cookie["']?\s*[:=]\s*(?:\[\s{0,16})?["']?[^"'\\\r\n]{0,120}?(?<![^\s;"'[:=])[\w.-]{1,64}=(?![*•x]{4})[^\s"'\\$<{;,]{8}/i
const BASIC = /\bbasic\s+([a-z0-9+/]{8,128})/gi
// Not an image digest, such as docker://node:24@sha256:…
const URL_PASSWORD = /[a-z]{2}:\/\/[^\s/:@"'<>\\]{0,200}:(?![*•x]+@)[^\s/@"'<>\\${[]{4,200}@(?!sha256:)/i

// An account id opens nothing, but it says whose account this is, so it stays out of what Everyplace publishes, labels or records.
const ACCOUNT_ID = /\baccount[_-]?id\b["']?\s*[:=]\s*["']?[\w-]{6,}/i

// Serialized JSON writes a line break, a tab or a quote as a backslash and a character, which hides where a word starts or a value ends.
const JSON_ESCAPE = /(?<!\\)\\+(?:([bfnrt]|u00[01][0-9a-fA-F])|")/g
// Every pattern above requires one of these substrings verbatim because JSON_ESCAPE only emits " " or '"'.
const SECRET_TRIGGER = /KEY-----|(?:sk|rk|pk)-[A-Za-z0-9_-]{20}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30}|xox[abprs]-[A-Za-z0-9-]{10}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10}|ep_(?:[a-f0-9-]{72}|[A-Za-z]{64})|acc_[a-z0-9_-]{8}|bearer|basic|cookie|(?:api|private)[_-]?key|secret|token|passw|passphrase|key=|connection=|:\/\/[^\s/:@"'<>\\]{0,200}:|account[_-]?id/gi
const MAX_WINDOW = 8192

function hasJwt(text: string) {
  JWT_HEADER.lastIndex = 0
  while (JWT_HEADER.test(text)) {
    JWT_REST.lastIndex = JWT_HEADER.lastIndex
    if (JWT_REST.test(text)) return true
  }
  return false
}

/** Whether a key or a column names a credential in several words, such as access_token, clientSecret or X-Api-Key. */
export const namesCredential = (name: string) =>
  CREDENTIAL_NAME.test(name.slice(-64).replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z])([A-Z][a-z])/g, "$1_$2").toLowerCase())

/** Whether an unbroken value mixes letters with digits or cases the way a generated one does, and words, names and code do not. */
function looksRandom(value: string) {
  if (MASKED.test(value) || NO_VALUE.test(value) || CALL.test(value) || !/[a-z]/i.test(value)) return false
  if (DOTTED.test(value)) return !namesCredential(value.slice(value.lastIndexOf(".") + 1)) && value.split(".").some(part => part.length >= 12 && /\d/.test(part))
  if (/\d/.test(value)) return true
  // Words run on in one case, in camelCase, CAPITALS or between dots. Random letters change case every one or two.
  const words = value.match(/[A-Z]?[a-z]+|[A-Z]+/g)!
  return /[a-z]/.test(value) && /[A-Z]/.test(value) && words.join("").length / words.length < 3
}

// Ignore the serialized line or quote after a mask, without shortening an actual credential containing a backslash.
function maskedValue(value: string) {
  return MASKED.test(value.split(/\\+(?:[nrtbf]|u00[01][\da-f]|$)/i, 1)[0] ?? "")
}

function hasAssignment(text: string) {
  for (const [, value = ""] of text.matchAll(QUERY_VALUE)) {
    if (!maskedValue(value)) return true
  }
  for (const match of text.matchAll(ASSIGNMENT)) {
    const value = match[1] ?? ""
    if (/[?&]/.test(text.charAt(match.index - 1)) && /^(?:token|secret|api_key)=$/i.test(match[0])) continue
    if (!maskedValue(value) && !/^(?:REPLACE_WITH_|YOUR_|(?:process|import\.meta)\.env\.)/.test(value)) return true
  }
  return false
}

function hasNamedValue(text: string) {
  for (const [, name = "", value = ""] of text.matchAll(NAMED_VALUE)) if (namesCredential(name) && looksRandom(value)) return true
  return false
}

/** Basic auth is base64 of `user:password`, which the word after "basic" in a sentence does not decode to. */
function hasBasicAuth(text: string) {
  for (const [, run = ""] of text.matchAll(BASIC)) {
    try {
      if (/^[\x20-\x7e]*:/.test(atob(run.length % 4 === 1 ? run.slice(0, -1) : run))) return true
    } catch {
      // Not base64.
    }
  }
  return false
}

type Rule = (text: string) => boolean
const looksCredential: Rule = text => SECRET_CASE_SENSITIVE.test(text) || hasJwt(text) || SECRET_CASE_INSENSITIVE.test(text)
  || hasAssignment(text) || hasNamedValue(text) || COOKIE.test(text) || hasBasicAuth(text) || URL_PASSWORD.test(text)
const looksSecret: Rule = text => looksCredential(text) || ACCOUNT_ID.test(text)
const unescapeJson = (text: string) => text.replace(JSON_ESCAPE, (_, space) => (space ? " " : '"'))
const isWord = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
const isPrivateKeyPrefix = (c: number) =>
  c === 32 || c === 45 || c === 92 || (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 102)
  || c === 110 || c === 114 || c === 116 || c === 117

/** Whether a text, or the text it holds once serialized as JSON, looks like it has a secret or an account id. */
export const containsSecret = (text: unknown) => scan(text, looksSecret)

/** The same without the account id rule, for what a tool the owner granted takes and returns. Use `containsSecret` for anything else. */
export const containsCredential = (text: unknown) => scan(text, looksCredential)

function scan(text: unknown, looks: Rule): boolean {
  if (typeof text !== "string") return false
  if (!text.includes("\\")) return looks(text)
  const len = text.length
  const fallback = () => looks(text) || looks(unescapeJson(text))
  SECRET_TRIGGER.lastIndex = 0
  let scanned = 0
  let prevStart = -1
  let prevEnd = -1
  let match: RegExpExecArray | null
  while ((match = SECRET_TRIGGER.exec(text)) !== null) {
    const hit = match.index
    const token = match[0]
    const isKeyFooter = token.endsWith("-----")
    let start = Math.max(0, hit - (isKeyFooter ? 256 : 16))
    if (isKeyFooter) {
      while (start > 0 && hit - start <= MAX_WINDOW && isPrivateKeyPrefix(text.charCodeAt(start - 1))) start--
    }
    while (start > 0 && hit - start <= MAX_WINDOW && (isWord(text.charCodeAt(start - 1)) || text.charCodeAt(start - 1) === 92 || text.charCodeAt(start - 1) === 45)) start--
    if (hit - start > MAX_WINDOW) return fallback()

    let end = hit + token.length
    while (end < len && end - hit <= MAX_WINDOW) {
      const c = text.charCodeAt(end)
      if (isWord(c) || c === 45 || c === 46) end++
      else break
    }
    while (end < len && end - hit <= MAX_WINDOW) {
      const c = text.charCodeAt(end)
      if (c === 32 || (c >= 9 && c <= 13) || c === 34 || c === 39 || c === 58 || c === 61 || (c > 127 && /\s/.test(text.charAt(end)))) {
        end++
      } else if (c === 92) {
        let next = end + 1
        while (next < len && text.charCodeAt(next) === 92 && next - hit <= MAX_WINDOW) next++
        if (next >= len) break
        const esc = text.charCodeAt(next)
        if (esc === 34 || esc === 98 || esc === 102 || esc === 110 || esc === 114 || esc === 116) {
          end = next + 1
        } else if (esc === 117 && next + 5 <= len && text.charCodeAt(next + 1) === 48 && text.charCodeAt(next + 2) === 48) {
          end = next + 5
        } else {
          break
        }
      } else {
        break
      }
    }
    if (end - hit > MAX_WINDOW) return fallback()
    end = Math.min(len, end + 256)
    while (end < len && end - hit <= MAX_WINDOW && (isWord(text.charCodeAt(end)) || text.charCodeAt(end) === 92)) end++
    if (end < len && text.charCodeAt(end) === 34 && end > start && text.charCodeAt(end - 1) === 92) end++
    if (end - hit > MAX_WINDOW) return fallback()
    if (start >= prevStart && end <= prevEnd) continue
    prevStart = start
    prevEnd = end

    scanned += end - start
    if (len > 1024 && scanned > (len >> 2)) return fallback()
    const slice = text.slice(start, end)
    // A window can cut through a mask or placeholder. Confirm a hit against the complete value.
    if (looks(slice) || (slice.includes("\\") && looks(unescapeJson(slice)))) return fallback()
  }
  return false
}
