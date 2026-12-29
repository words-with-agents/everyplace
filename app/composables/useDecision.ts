import { ofAnotherAccount } from "../../shared/recent-passkey.ts"

/**
 * Sends what a person decided about their assistant. When the server wants their passkey for it, the browser asks for it
 * and the decision goes again, so it stays one click.
 */
export function useDecision() {
  const $auth = useAuthClient()
  /** The person has no passkey yet, so their next click makes one. */
  const noPasskey = ref(false)
  /** The browser is asking for the passkey. */
  const asking = ref(false)

  async function send<T>(url: string, body: object) {
    const post = () => $fetch<T>(url, { method: "POST", body })
    try {
      return await post()
    } catch (error) {
      const step = (error as { data?: { data?: { passkey?: "check" | "add" } } }).data?.data?.passkey
      if (!step) throw error
      // The page explains this one before the browser offers to make a passkey.
      if (step === "add" && !noPasskey.value) {
        noPasskey.value = true
        throw error
      }
      asking.value = true
      const used = await (step === "add" ? $auth.passkey.addPasskey({ name: passkeyDeviceName() }) : $auth.signIn.passkey()).finally(() => { asking.value = false })
      if (used?.error) throw ofAnotherAccount(used.error) ? Object.assign(new Error(used.error.message), { data: used.error }) : error
      noPasskey.value = false
      return await post()
    }
  }
  return { send, noPasskey, asking }
}
