export const SENSITIVE_FILE = /^(\.env(\..+)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|.+\.(pem|key|p12|pfx|jks|keystore|kdbx))$|secret|token|password/i

export const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/

// Likely credentials, which nothing here may publish, label or return.
const SECRET_CASE_SENSITIVE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk|rk|pk)-[A-Za-z0-9_-]{20,}|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b/
// A JWT is matched in two steps: the header takes its whole run of characters, so a run is read once however many times it holds "eyJ".
const JWT_HEADER = /\beyJ[A-Za-z0-9_-]{10,}/g
const JWT_REST = /\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/y
const SECRET_CASE_INSENSITIVE = /\bep_(?:[a-f0-9-]{72}|[A-Za-z]{64})\b|\bacc_[a-z0-9_-]{8,}|\bbearer\s+[A-Za-z0-9._~+/-]{20,}|\b(?:api[_-]?key|secret|token|password|passwd)\b["']?\s*[:=]\s*["']?[^\s"'$<{]{8,}|[?&](?:token|key|secret|access_token|api_key|connection)=[^&\s"'${]{6,}/i
// A credential's name as a whole key, such as access_token, clientSecret or X-Api-Key, then up to 128 characters of its value.
// Every length is bounded so that the window `scan` cuts around a trigger holds all that a match needs.
const NAMED_VALUE = /(?<![\w-])([\w-]*(?:token|secret|password|passwd|passphrase|key))(["']?)(\s*[:=]\s*)(?=(["'])([^"'\\]{8,128})|([^\s"'\\,;&)}\]<>`]{8,128}))/gi
const CREDENTIAL_NAME = /(?:token|secret|password|passwd|passphrase|(?:api|private|secret|access|encryption|signing|auth|master|role)[_-]?key)$/i
// Where a list continues. Connected services page with these, and they open nothing.
const PAGE_TOKEN = /(?:page|sync|cursor|continuation|pagination|next|prev|previous|start|resume|scroll)[_-]?token$/i
// Masked, a placeholder, the name of a credential instead of one, or a key meant to be public.
const NO_VALUE = /^(?:[*•.…x#-]+|<[^<>]*>|\[[\w -]*\]|\$?\{.*\}|\$\(.*|\$[A-Z_]+|your[_-].*|redacted|placeholder|undefined|(?:access|refresh|id|auth|api|client|bearer|session)[_-]?(?:token|secret|key)|(?:phc|pk_(?:live|test))_.*|[^*•….]{0,12}(?:[*•…]{3,}|…|\.{3,})[^*•….]{0,12})$/i
// Without quotes it may also be a number, a variable, the start of an object or a type.
const NO_BARE_VALUE = /^(?:-?[\d.]+$|\$(?!\d)|[<{[]|(?:uint|int|float)\d+array)/i
// The next line of a .env file, after a name with nothing set.
const NEXT_NAME = /^[A-Z][A-Z0-9_]*=/
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:TOKEN|SECRET|PASSWORD|KEY)$/
// Code that reads or computes the value: `account.accessToken`, `getToken(user)`.
const EXPRESSION = /^[a-z_$][\w$]*(?:\??\.[a-z_$][\w$]*)*(?:\(|!?$)/i
const COOKIE = /cookie["']?\s*[:=]\s*(?:\[\s{0,16})?["']?[^"'\\\r\n]{0,120}?(?<![^\s;"'[:=])[\w.-]{1,64}=(?![*•x]{4})[^\s"'\\$<{;,]{8}/i
const BASIC = /\bbasic\s+([a-z0-9+/]{8,128})/gi
// Not an image digest, such as docker://node:24@sha256:…
const URL_PASSWORD = /[a-z]{2}:\/\/[^\s/:@"'<>\\]{0,200}:(?![*•x]+@)[^\s/@"'<>\\${[]{4,200}@(?!sha256:)/i

// An account id opens nothing, but it says whose account this is, so it stays out of what Everyplace publishes, labels or records.
const ACCOUNT_ID = /\baccount[_-]?id\b["']?\s*[:=]\s*["']?[\w-]{6,}/i

// Serialized JSON writes a line break, a tab or a quote as a backslash and a character, which hides where a word starts or a value ends.
const JSON_ESCAPE = /(?<!\\)\\+(?:([bfnrt]|u00[01][0-9a-fA-F])|")/g
// Every pattern above requires one of these substrings verbatim because JSON_ESCAPE only emits " " or '"'.
const SECRET_TRIGGER = /KEY-----|(?:sk|rk|pk)-[A-Za-z0-9_-]{20}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30}|xox[abprs]-[A-Za-z0-9-]{10}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10}|ep_(?:[a-f0-9-]{72}|[A-Za-z]{64})|acc_[a-z0-9_-]{8}|bearer|basic|cookie|(?:api|private|access|encryption|signing|auth|master|role)[_-]?key|secret|token|passw|passphrase|key=|connection=|:\/\/[^\s/:@"'<>\\]{0,200}:|account[_-]?id/gi
const MAX_WINDOW = 8192

function hasJwt(text: string) {
  JWT_HEADER.lastIndex = 0
  while (JWT_HEADER.test(text)) {
    JWT_REST.lastIndex = JWT_HEADER.lastIndex
    if (JWT_REST.test(text)) return true
  }
  return false
}

/** Whether a key or a column holds a credential by its name. A token that continues a list does not. */
export const namesCredential = (name: string) => /cookie$/i.test(name) || (CREDENTIAL_NAME.test(name) && !PAGE_TOKEN.test(name))

function hasNamedValue(text: string) {
  for (const match of text.matchAll(NAMED_VALUE)) {
    const [whole, name = "", , separator, quote, quoted, bare] = match
    if (!namesCredential(name)) continue
    const value = (quoted ?? bare)!
    if (NO_VALUE.test(value) || ENV_NAME.test(value) || (!quote && (NO_BARE_VALUE.test(value) || NEXT_NAME.test(value)))) continue
    const digit = /\d/.test(value)
    // A quoted value is one run of characters. Words are a label or a message, unless the first one could be a password.
    if (quote) {
      if (!/\s/.test(value) || /^(?=\S*\d)\S{8}/.test(value)) return true
      continue
    }
    // A dotted name is code, unless a part is as long and mixed as a token's, as in ya29.a0Af….
    if (EXPRESSION.test(value) && (value.includes("(") || (value.includes(".") && (namesCredential(value) || !value.split(".").some(part => part.length >= 12 && /\d/.test(part)))))) continue
    if (separator === "=") return true
    // Elsewhere a bare word may be prose or code, so it has to look random and end the line, or be long.
    const end = match.index + whole.length + value.length
    const ends = !/^[^\S\r\n]+[a-z]/i.test(text.slice(end, end + 4))
    if (digit ? ends || value.length >= 16 : ends && !EXPRESSION.test(value)) return true
  }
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
  || hasNamedValue(text) || COOKIE.test(text) || hasBasicAuth(text) || URL_PASSWORD.test(text)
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
    if (looks(slice) || (slice.includes("\\") && looks(unescapeJson(slice)))) return true
  }
  return false
}
