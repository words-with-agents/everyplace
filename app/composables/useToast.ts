interface Notification {
  title: string
  description?: string
  icon?: string
  color?: "error" | "warning"
}

export function useToast() {
  const { $toaster } = useNuxtApp()
  function add({ title, description, color, icon }: Notification) {
    $toaster(title, { description, type: color, data: icon, duration: description ? 8000 : 5000 })
  }
  return { add }
}
