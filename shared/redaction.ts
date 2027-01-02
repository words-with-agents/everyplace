export const SENSITIVE_FILE = /^(\.env(\..+)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|.+\.(pem|key|p12|pfx|jks|keystore|kdbx))$|secret|token|password/i

export const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/

// Likely credentials, which nothing here may publish, label or return.
const SECRET_CASE_SENSITIVE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk|rk|pk)-[A-Za-z0-9_-]{20,}|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b/
// A JWT is matched in two steps: the header takes its whole run of characters, so a run is read once however many times it holds "eyJ".
const JWT_HEADER = /\beyJ[A-Za-z0-9_-]{10,}/g
const JWT_REST = /\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/y
const SECRET_CASE_INSENSITIVE = /\bep_(?:[a-f0-9-]{72}|[A-Za-z]{64})\b|\bacc_[a-z0-9_-]{8,}|\bbearer\s+[A-Za-z0-9._~+/-]{20,}|\b(?:api[_-]?key|secret|token|password|passwd)\b["']?\s*[:=]\s*["']?[^\s"'$<{]{8,}|[?&](?:token|key|secret|access_token|api_key|connection)=[^&\s"'${]{6,}/i
// An account id opens nothing, but it says whose account this is, so it stays out of what Everyplace publishes, labels or records.
const ACCOUNT_ID = /\baccount[_-]?id\b["']?\s*[:=]\s*["']?[\w-]{6,}/i

// Serialized JSON writes a line break, a tab or a quote as a backslash and a character, which hides where a word starts or a value ends.
const JSON_ESCAPE = /(?<!\\)\\+(?:([bfnrt]|u00[01][0-9a-fA-F])|")/g
// Every pattern above requires one of these substrings verbatim because JSON_ESCAPE only emits " " or '"'.
const SECRET_TRIGGER = /KEY-----|(?:sk|rk|pk)-[A-Za-z0-9_-]{20}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30}|xox[abprs]-[A-Za-z0-9-]{10}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10}|ep_(?:[a-f0-9-]{72}|[A-Za-z]{64})|acc_[a-z0-9_-]{8}|bearer|api[_-]?key|secret|token|passw|key=|connection=|account[_-]?id/gi
const MAX_WINDOW = 8192

function hasJwt(text: string) {
  JWT_HEADER.lastIndex = 0
  while (JWT_HEADER.test(text)) {
    JWT_REST.lastIndex = JWT_HEADER.lastIndex
    if (JWT_REST.test(text)) return true
  }
  return false
}

type Rule = (text: string) => boolean
const looksCredential: Rule = text => SECRET_CASE_SENSITIVE.test(text) || hasJwt(text) || SECRET_CASE_INSENSITIVE.test(text)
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
    while (start > 0 && hit - start <= MAX_WINDOW && (isWord(text.charCodeAt(start - 1)) || text.charCodeAt(start - 1) === 92)) start--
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
