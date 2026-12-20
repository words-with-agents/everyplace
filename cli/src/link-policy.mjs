import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { pairingKey, writeFile } from "./files.mjs"

const legacyOff = where => join(where.data, "link", "off")
const policyFile = (where, config) => join(where.data, "link", `sessions-${pairingKey(config)}`)

// A successful sync omits the flag when sharing is on. A failed sync never grants access.
export function saveSessionPolicy(where, config, { shareSessions }, explicit = false) {
  const file = policyFile(where, config)
  const value = shareSessions === false ? "off" : "on"
  if (!existsSync(file) || readFileSync(file, "utf8") !== value) writeFile(file, value)
  if (explicit || value === "off") rmSync(legacyOff(where), { force: true })
  where.sessionPolicyKnown = true
}

export function linkEnabled(where) {
  if (existsSync(legacyOff(where))) return false
  if (!existsSync(where.config)) return true
  const file = policyFile(where, JSON.parse(readFileSync(where.config, "utf8")))
  return existsSync(file) && readFileSync(file, "utf8") === "on"
}
