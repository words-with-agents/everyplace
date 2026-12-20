import { getCurrentScope, onScopeDispose, readonly, ref, toValue, type MaybeRefOrGetter } from "vue"

async function writeClipboardApi(text: string | Promise<string>): Promise<boolean> {
  const clipboard = globalThis.navigator?.clipboard
  if (typeof clipboard?.writeText !== "function") return false
  if (typeof text === "string") await clipboard.writeText(text)
  else if (typeof ClipboardItem === "function" && typeof clipboard.write === "function") {
    await clipboard.write([new ClipboardItem({ "text/plain": text.then(resolved => new Blob([resolved], { type: "text/plain" })) })])
  } else {
    await clipboard.writeText(await text)
  }
  return true
}

function copyWithCommand(text: string): boolean {
  const doc = globalThis.document
  if (typeof doc?.execCommand !== "function" || !doc.body) return false
  const focused = doc.activeElement
  const area = doc.createElement("textarea")
  area.value = text
  area.readOnly = true
  area.style.position = "fixed"
  area.style.opacity = "0"
  doc.body.append(area)
  area.focus({ preventScroll: true })
  area.select()
  try {
    return doc.execCommand("copy")
  } catch {
    return false
  } finally {
    area.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
}

async function writeClipboard(value: string | (() => string | Promise<string>)): Promise<boolean> {
  const text = typeof value === "function" ? value() : value
  try {
    if (await writeClipboardApi(text)) return true
  } catch {}
  return copyWithCommand(await text)
}

export function useCopy(options: { duration?: MaybeRefOrGetter<number> } = {}) {
  const copied = ref(false)
  const failed = ref(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  if (getCurrentScope()) onScopeDispose(() => clearTimeout(timer))

  async function copy(value: string | (() => string | Promise<string>)) {
    clearTimeout(timer)
    copied.value = false
    failed.value = false
    try {
      copied.value = await writeClipboard(value)
    } catch {
      copied.value = false
    }
    failed.value = !copied.value
    timer = setTimeout(() => {
      copied.value = false
      failed.value = false
    }, toValue(options.duration) ?? 2000)
    return copied.value
  }

  return { copy, copied: readonly(copied), failed: readonly(failed) }
}
