import { useFileDialog } from "@vueuse/core"

export function useImageUpload(apply: (image: `data:image/png;base64,${string}`) => void) {
  const busy = ref(false)
  const error = ref("")
  const { open: choose, onChange } = useFileDialog({ accept: "image/png,image/jpeg,image/webp,image/svg+xml", multiple: false, reset: true })

  onChange(async files => {
    const file = files?.[0]
    if (!file) return
    const image = new Image()
    image.src = URL.createObjectURL(file)
    busy.value = true
    error.value = ""
    try {
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 96
      const scale = 96 / Math.max(image.naturalWidth, image.naturalHeight)
      const w = image.naturalWidth * scale
      const h = image.naturalHeight * scale
      canvas.getContext("2d")!.drawImage(image, (96 - w) / 2, (96 - h) / 2, w, h)
      apply(canvas.toDataURL() as `data:image/png;base64,${string}`)
    } catch {
      error.value = "Choose a PNG, JPEG, WebP or SVG image."
    } finally {
      URL.revokeObjectURL(image.src)
      busy.value = false
    }
  })
  return { choose, busy, error }
}
