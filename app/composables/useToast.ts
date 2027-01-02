import { ref } from "vue"

export interface Notification {
  title: string
  description?: string
  icon?: string
  color?: "error" | "warning"
}

export type ToastDispatcher = (item: Notification) => void

export function createToastBus() {
  const active = ref(false)
  const pending: Notification[] = []
  let dispatch: ToastDispatcher | null = null

  function add(item: Notification) {
    if (dispatch) {
      dispatch(item)
      return
    }
    pending.push(item)
    active.value = true
  }

  function connect(handler: ToastDispatcher) {
    dispatch = handler
    if (pending.length) {
      const queued = pending.splice(0)
      for (const item of queued) handler(item)
    }
    return () => {
      if (dispatch === handler) dispatch = null
    }
  }

  return { active, add, connect }
}

const bus = createToastBus()

export function useToastHost() {
  return {
    active: bus.active,
    connect: bus.connect,
  }
}

export function useToast() {
  function add(item: Notification) {
    if (import.meta.server) return
    bus.add(item)
  }
  return { add }
}
