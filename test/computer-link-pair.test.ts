import assert from "node:assert/strict"
import { test } from "node:test"
import { ref } from "vue"
import { component } from "./vue-sfc.ts"

test("computer forms share the busy guard but only the sender shows pairing feedback", () => {
  const pairing = ref<unknown>(null)
  const form = component("ComputerLinkPair.vue", {
    useLinkMachines: () => ({ pairing }),
    useRoute: () => ({}),
    useLinkTraces: () => ({}),
  }, {
    "../../utils/link-pairing": {
      holdPairing(_link: string, _at: number, _offered: boolean, source: symbol) {
        pairing.value = { source, steps: [{ state: "waiting" }] }
      },
    },
  }, false) as { setup: (props: object, context: object) => { link: { value: string }, pair: () => void, busy: { value: boolean }, pairing: { value: unknown } } }
  const create = () => form.setup({}, { expose() {} })
  const a = create()
  const b = create()
  a.link.value = "link"
  a.pair()
  assert.equal(b.busy.value, true)
  assert.equal(a.pairing.value, pairing.value)
  assert.equal(b.pairing.value, null)
  pairing.value = { ...a.pairing.value as object, steps: [{ state: "done" }] }
  assert.equal(b.busy.value, false)
  assert.equal(a.pairing.value, pairing.value)
  assert.equal(b.pairing.value, null)
})
