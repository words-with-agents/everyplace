import { getCurrentScope, onScopeDispose, shallowRef, type Ref } from "vue"

interface ClockBucket {
  now: Ref<Date>
  count: number
  timer: ReturnType<typeof setInterval> | null
}

const buckets = new Map<number, ClockBucket>()
let listening = false

function start(interval: number, bucket: ClockBucket) {
  if (bucket.timer !== null) return
  bucket.timer = setInterval(() => {
    bucket.now.value = new Date()
  }, interval)
}

function stop(bucket: ClockBucket) {
  if (bucket.timer === null) return
  clearInterval(bucket.timer)
  bucket.timer = null
}

function onVisibilityChange() {
  if (document.visibilityState === "hidden") {
    for (const bucket of buckets.values()) stop(bucket)
    return
  }
  const now = new Date()
  for (const [interval, bucket] of buckets) {
    bucket.now.value = now
    start(interval, bucket)
  }
}

function release(interval: number, bucket: ClockBucket) {
  if (buckets.get(interval) !== bucket) return
  bucket.count -= 1
  if (bucket.count > 0) return
  stop(bucket)
  buckets.delete(interval)
  if (buckets.size === 0 && listening && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", onVisibilityChange)
    listening = false
  }
}

export function useClock(interval: number): Ref<Date> {
  if (import.meta.server) return shallowRef(new Date())
  let bucket = buckets.get(interval)
  if (!bucket) {
    bucket = { now: shallowRef(new Date()), count: 0, timer: null }
    buckets.set(interval, bucket)
    if (typeof document === "undefined" || document.visibilityState !== "hidden") start(interval, bucket)
    if (!listening && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange)
      listening = true
    }
  }
  bucket.count += 1
  if (getCurrentScope()) onScopeDispose(() => release(interval, bucket))
  return bucket.now
}
