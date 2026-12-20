export const SENSITIVE_FILE = /^(\.env(\..+)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|.+\.(pem|key|p12|pfx|jks|keystore|kdbx))$|secret|token|password/i

export const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/

// Block likely secrets and account identifiers from skill exports and connection labels.
const SECRET_CASE_SENSITIVE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk|rk|pk)-[A-Za-z0-9_-]{20,}|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/
const SECRET_CASE_INSENSITIVE = /\bep_(?:[a-f0-9-]{72}|[A-Za-z]{64})\b|\bacc_[a-z0-9_-]{8,}|\bbearer\s+[A-Za-z0-9._~+/-]{20,}|\b(?:api[_-]?key|secret|token|password|passwd)\b["']?\s*[:=]\s*["']?[^\s"'$<{]{8,}|[?&](?:token|key|secret|access_token|api_key|connection)=[^&\s"'${]{6,}|\baccount[_-]?id\b["']?\s*[:=]\s*["']?[\w-]{6,}/i

export function containsSecret(text: unknown): boolean {
  return typeof text === "string" && (SECRET_CASE_SENSITIVE.test(text) || SECRET_CASE_INSENSITIVE.test(text))
}
