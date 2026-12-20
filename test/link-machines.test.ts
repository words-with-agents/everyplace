import assert from "node:assert/strict"
import { register } from "node:module"
import { test } from "node:test"

// The composable leans on Nuxt auto-imports and browser packages, so the test supplies small stand-ins.
const stubs: Record<string, string> = {
  fleetlink: "export const isHostError = () => false",
  "fleetlink/identity": "export const createKeyPair = async () => ({})",
  "fleetlink/pairing": "export const readPairingLink = () => null; export const redeemPairing = async () => ({})",
  "fleetlink/routes": "export const loopbackRoute = () => ({}); export const tailscaleRoute = () => ({}); export const tunnelRoute = () => ({}); export const networkPermission = async () => null",
  "fleetlink/stream": "export const connect = (...a) => globalThis.__connect(...a)",
  "fleetlink/trace": "export const startSpan = () => ({})",
}
const local: Record<string, string> = {
  "../utils/link-store": "export const machineStore = globalThis.__store",
  "../utils/link-pairing": "export const onPairing = () => {}",
  "../utils/link-status": "export const routeName = String",
  "../utils/link-trace": "export const formatMs = String",
  "./useLinkTraces": "export const useLinkTraces = () => ({ recorder: () => ({}), assign() {} })",
}
const source = (map: Record<string, string>) => `const map = ${JSON.stringify(map)}
export async function resolve(specifier, context, next) {
  if (map[specifier]) return { url: "data:text/javascript," + encodeURIComponent(map[specifier]), shortCircuit: true }
  if (specifier.startsWith(".") && !/\\.\\w+$/.test(specifier)) return next(specifier + ".ts", context)
  return next(specifier, context)
}`
register(`data:text/javascript,${encodeURIComponent(source({ ...stubs, ...local }))}`)

const box = <T>(value: T) => ({ value })
Object.assign(globalThis, {
  ref: box,
  shallowRef: box,
  reactive: (value: object) => value,
  shallowReactive: (value: object) => value,
  computed: (get: () => unknown) => ({ get value() { return get() } }),
})

test("a forget that lands while a reconnect reads the store does not bring the machine back", async () => {
  const record = { id: "m1", credential: { label: "box", machine: { thumbprint: "abcdefgh" }, scopes: [], expiresAt: 0, endpoints: [] }, key: {}, pairedAt: 0 }
  let rows = [record]
  let releaseRead!: () => void
  let hold = false
  const opened: { closed: boolean }[] = []
  Object.assign(globalThis, {
    __store: {
      all: async () => {
        const snapshot = [...rows]
        if (hold) { hold = false; await new Promise<void>((resolve) => { releaseRead = resolve }) }
        return snapshot
      },
      put: async () => {},
      remove: async (id: string) => { rows = rows.filter(row => row.id !== id) },
    },
    __connect: () => {
      const connection = { closed: false, status: { state: "open" }, onState() {}, onEndpoints() {}, close() { connection.closed = true } }
      opened.push(connection)
      return connection
    },
  })
  const { useLinkMachines } = await import("../app/composables/useLinkMachines.ts")
  const link = useLinkMachines()
  await link.load()
  assert.equal(opened.length, 1)

  hold = true
  const reconnecting = link.reconnect("m1")
  await new Promise(resolve => setImmediate(resolve))
  await link.forget("m1")
  releaseRead()
  await reconnecting

  assert.deepEqual(link.machines.value, [])
  assert.equal(link.connection("m1"), undefined)
  assert.ok(opened.every(connection => connection.closed), "no connection is left open for the forgotten machine")
})
