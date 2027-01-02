<script lang="ts">
const DELAY = 350
// Moving along a chart shows the next tooltip at once while one is open or has just closed.
const WARM = 400
const GAP = 6
const EDGE = 8
let hideOpen: (() => void) | undefined
let closedAt = -Infinity
</script>

<script setup lang="ts">
const props = defineProps<{ text?: string }>()
const slots = useSlots()
const id = useId()
const open = ref(false)
const tip = useTemplateRef("tip")
let anchor: HTMLElement | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let pressed = false

function show(target: HTMLElement) {
  if (open.value || (!props.text && !slots.content)) return
  hideOpen?.()
  hideOpen = hide
  anchor = target
  open.value = true
}
function hide() {
  clearTimeout(timer)
  if (!open.value) return
  open.value = false
  hideOpen = undefined
  closedAt = performance.now()
}

const listeners = {
  onMouseenter(event: MouseEvent) {
    if (pressed) return
    const target = event.currentTarget as HTMLElement
    clearTimeout(timer)
    timer = setTimeout(() => show(target), hideOpen || performance.now() - closedAt < WARM ? 0 : DELAY)
  },
  onMouseleave() {
    pressed = false
    hide()
  },
  onFocusin(event: FocusEvent) {
    if ((event.target as HTMLElement).matches(":focus-visible")) show(event.currentTarget as HTMLElement)
  },
  onFocusout: hide,
  // A tap also sends mouseenter, so a press keeps the tooltip closed until the pointer leaves. Keys send detail 0.
  onClick(event: MouseEvent) {
    pressed = event.detail > 0
    hide()
  },
}
const trigger = computed(() => ({ ...listeners, "aria-describedby": open.value ? id : undefined }))

function place() {
  const el = tip.value
  if (!el || !anchor) return
  const box = anchor.getBoundingClientRect()
  const { width, height } = el.getBoundingClientRect()
  const above = box.top - GAP - height
  const top = above >= EDGE || box.top > window.innerHeight - box.bottom ? above : box.bottom + GAP
  const left = box.left + (box.width - width) / 2
  el.style.top = `${Math.max(EDGE, Math.min(top, window.innerHeight - height - EDGE))}px`
  el.style.left = `${Math.max(EDGE, Math.min(left, window.innerWidth - width - EDGE))}px`
}
watch(open, (visible, _, onCleanup) => {
  if (!visible) return
  // The top layer keeps it above an open dialog.
  tip.value?.showPopover?.()
  place()
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  window.addEventListener("scroll", place, { ...options, passive: true })
  window.addEventListener("resize", place, options)
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return
    // Escape closes the tooltip first, and the dialog around it on the next press.
    event.preventDefault()
    hide()
  }, options)
  onCleanup(() => controller.abort())
}, { flush: "post" })
onBeforeUnmount(hide)
</script>

<template>
  <slot :trigger="trigger" />
  <Teleport v-if="open" to="body">
    <div
      :id="id" ref="tip" role="tooltip" popover="manual" data-slot="tooltip-content" style="position: fixed; inset: 0 auto auto 0; margin: 0"
      class="pointer-events-none z-70 max-w-64 wrap-anywhere rounded-md bg-inverted px-2 py-1 text-xs text-inverted"
    >
      <slot name="content">{{ text }}</slot>
    </div>
  </Teleport>
</template>
