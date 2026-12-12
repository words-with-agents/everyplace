import { useIntervalFn, useNow } from "@vueuse/core"

export function useClock(interval: number) {
  return useNow({ scheduler: update => useIntervalFn(update, interval) })
}
