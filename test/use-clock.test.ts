import assert from "node:assert/strict"
import { test } from "node:test"
import { effectScope } from "vue"
import { useClock } from "../app/composables/useClock.ts"

test("useClock shares one timer and visibility listener per interval and cleans up on dispose", (t) => {
  const activeTimers = new Map<number, { fn: () => void; ms: number }>()
  let nextId = 1
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const listeners = new Set<() => void>()
  let visibilityState = "visible"
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, "document")

  // @ts-expect-error test stub
  globalThis.setInterval = (fn: () => void, ms: number) => {
    const id = nextId++
    activeTimers.set(id, { fn, ms })
    return id
  }
  // @ts-expect-error test stub
  globalThis.clearInterval = (id: number) => {
    activeTimers.delete(id)
  }
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      get visibilityState() { return visibilityState },
      addEventListener(type: string, fn: () => void) {
        if (type === "visibilitychange") listeners.add(fn)
      },
      removeEventListener(type: string, fn: () => void) {
        if (type === "visibilitychange") listeners.delete(fn)
      },
    },
  })
  t.after(() => {
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    if (origDocument) Object.defineProperty(globalThis, "document", origDocument)
    else delete (globalThis as { document?: unknown }).document
  })

  const scope1 = effectScope()
  const scope2 = effectScope()
  const scope3 = effectScope()

  const a = scope1.run(() => useClock(15_000))!
  const b = scope2.run(() => useClock(15_000))!
  const c = scope3.run(() => useClock(60_000))!

  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(activeTimers.size, 2)
  assert.equal(listeners.size, 1)

  // Pausing on hidden clears all active timers; returning to visible resumes and refreshes.
  visibilityState = "hidden"
  for (const fn of listeners) fn()
  assert.equal(activeTimers.size, 0)

  const before = a.value
  visibilityState = "visible"
  for (const fn of listeners) fn()
  assert.equal(activeTimers.size, 2)
  assert.notEqual(a.value, before)

  // Disposing one of two subscribers for 15_000 keeps its timer alive.
  scope1.stop()
  assert.equal(activeTimers.size, 2)
  assert.equal(listeners.size, 1)

  // Disposing the last subscriber for 15_000 clears its timer; 60_000 stays active.
  scope2.stop()
  assert.equal(activeTimers.size, 1)
  assert.equal(listeners.size, 1)

  // Disposing the final subscriber clears the remaining timer and detaches the visibility listener.
  scope3.stop()
  assert.equal(activeTimers.size, 0)
  assert.equal(listeners.size, 0)
})
