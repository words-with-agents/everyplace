import { createToaster } from "@ui-sdk/vue/toast"

export default defineNuxtPlugin(() => ({
  provide: { toaster: createToaster() },
}))
