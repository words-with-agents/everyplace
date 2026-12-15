import { watch } from "vue"
import { useDocumentVisibility, useIntervalFn, useNow } from "@vueuse/core"

export function useClock(interval: number) {
  const visibility = useDocumentVisibility()
  return useNow({
    scheduler(update) {
      const control = useIntervalFn(update, interval, { immediate: visibility.value !== "hidden" })
      watch(visibility, state => {
        if (state === "hidden") control.pause()
        else {
          update()
          control.resume()
        }
      })
      return control
    },
  })
}
