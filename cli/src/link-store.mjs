import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createKeyPair, exportKeyPair, importKeyPair } from "fleetlink/identity"
import { memoryPairingStore } from "fleetlink/pairing"

// Stands in for the file-backed pairing store and key file fleetlink is adding; delete this file once it ships them.

function writePrivate(file, value) {
  const next = `${file}.${process.pid}.tmp`
  writeFileSync(next, JSON.stringify(value) + "\n", { mode: 0o600 })
  renameSync(next, file)
}

/** The machine's key pair from `machine-key.json` in `dir`, created on first use. */
export async function machineKey(dir) {
  const file = join(dir, "machine-key.json")
  if (existsSync(file)) return importKeyPair(JSON.parse(readFileSync(file, "utf8")))
  const key = await createKeyPair({ extractable: true })
  writeFileSync(file, JSON.stringify(await exportKeyPair(key)) + "\n", { mode: 0o600, flag: "wx" })
  return key
}

/**
 * fleetlink's memory store, loaded from `pairing.json` in `dir` and written back after every change.
 * Records hold hashes only; tickets live for a minute and stay in memory.
 */
export async function filePairingStore(dir) {
  const file = join(dir, "pairing.json")
  const store = memoryPairingStore()
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { grants: [], sessions: [] }
  for (const grant of saved.grants) await store.putGrant(grant)
  for (const session of saved.sessions) await store.putSession(session)
  const save = async () => writePrivate(file, await store.list())
  const saving = method => async (...args) => {
    const result = await store[method](...args)
    await save()
    return result
  }
  return {
    ...store,
    putGrant: saving("putGrant"),
    consumeGrant: saving("consumeGrant"),
    putSession: saving("putSession"),
    touchSession: saving("touchSession"),
    revoke: saving("revoke"),
  }
}
