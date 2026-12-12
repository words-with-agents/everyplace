interface Notification {
  title: string
  description?: string
  icon?: string
  color?: "error" | "warning"
}

export function useToast() {
  const messages = useState<(Notification & { id: string })[]>("notifications", () => [])
  function add(message: Notification) {
    messages.value.push({ ...message, id: crypto.randomUUID() })
  }
  function dismiss(id: string) {
    messages.value = messages.value.filter(message => message.id !== id)
  }
  return { messages, add, dismiss }
}
