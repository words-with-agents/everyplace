import type { KeyPair } from "fleetlink/identity"
import type { Credential } from "fleetlink/pairing"

/** A paired machine as this browser keeps it. The key's private halves are non-extractable `CryptoKey`s. */
export interface PairedMachine {
  /** The machine's session id for this device. */
  id: string
  credential: Credential
  key: KeyPair
  pairedAt: number
}

const STORE = "machines"

function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("everyplace-link", 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await open()
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = action(db.transaction(STORE, mode).objectStore(STORE))
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

export const machineStore = {
  all: () => run<PairedMachine[]>("readonly", store => store.getAll()),
  put: (machine: PairedMachine) => run("readwrite", store => store.put(machine)),
  remove: (id: string) => run("readwrite", store => store.delete(id)),
}
