<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, useTemplateRef, watch } from "vue"

type Side = "top" | "bottom" | "left" | "right"
type Align = "start" | "center" | "end"

interface Measurable {
  getBoundingClientRect: () => { left: number; top: number; right: number; bottom: number; width: number; height: number }
}

const props = withDefaults(defineProps<{
  text?: string
  side?: Side
  align?: Align
  sideOffset?: number
  delay?: number
  disabled?: boolean
}>(), {
  side: "top",
  align: "center",
  sideOffset: 6,
  delay: 350,
  disabled: false,
})

const slots = defineSlots<{
  default?: (props: { trigger: Record<string, unknown> }) => unknown
  content?: () => unknown
}>()

const VIEWPORT_PADDING = 8
const id = useId()
const open = ref(false)
const positioned = ref(false)
const resolvedSide = ref<Side>(props.side)
const position = ref({ top: 0, left: 0 })
const contentEl = useTemplateRef<HTMLDivElement>("contentEl")

let anchor: Measurable | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let ignoreTouchMouse = false
let listening = false

const teleportTarget = computed(() =>
  typeof document !== "undefined"
  && typeof HTMLElement !== "undefined"
  && document.body instanceof HTMLElement
    ? document.body
    : null,
)

function isMeasurable(value: unknown): value is Measurable {
  return typeof value === "object"
    && value !== null
    && "getBoundingClientRect" in value
    && typeof value.getBoundingClientRect === "function"
}

function hasContent() {
  return Boolean(slots.content || props.text)
}

function clearTimer() {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") close()
}

function onViewportChange() {
  if (open.value) updatePosition()
}

function addListeners() {
  if (listening || typeof window === "undefined") return
  listening = true
  window.addEventListener("keydown", onKeydown)
  window.addEventListener("scroll", onViewportChange, true)
  window.addEventListener("resize", onViewportChange)
}

function removeListeners() {
  if (!listening || typeof window === "undefined") return
  listening = false
  window.removeEventListener("keydown", onKeydown)
  window.removeEventListener("scroll", onViewportChange, true)
  window.removeEventListener("resize", onViewportChange)
}

function alignCoordinate(start: number, anchorSize: number, tipSize: number, align: Align) {
  if (align === "start") return start
  if (align === "end") return start + anchorSize - tipSize
  return start + (anchorSize - tipSize) / 2
}

function placeForSide(
  side: Side,
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number },
  tip: { width: number; height: number },
  offset: number,
  align: Align,
) {
  if (side === "top") {
    return { top: rect.top - tip.height - offset, left: alignCoordinate(rect.left, rect.width, tip.width, align) }
  }
  if (side === "bottom") {
    return { top: rect.bottom + offset, left: alignCoordinate(rect.left, rect.width, tip.width, align) }
  }
  if (side === "left") {
    return { top: alignCoordinate(rect.top, rect.height, tip.height, align), left: rect.left - tip.width - offset }
  }
  return { top: alignCoordinate(rect.top, rect.height, tip.height, align), left: rect.right + offset }
}

function oppositeSide(side: Side): Side {
  if (side === "top") return "bottom"
  if (side === "bottom") return "top"
  if (side === "left") return "right"
  return "left"
}

function fitsPrimaryAxis(
  side: Side,
  coords: { top: number; left: number },
  tip: { width: number; height: number },
  vw: number,
  vh: number,
) {
  if (side === "top") return coords.top >= VIEWPORT_PADDING
  if (side === "bottom") return coords.top + tip.height <= vh - VIEWPORT_PADDING
  if (side === "left") return coords.left >= VIEWPORT_PADDING
  return coords.left + tip.width <= vw - VIEWPORT_PADDING
}

function updatePosition() {
  if (!open.value) return
  const el = contentEl.value
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024
  const vh = typeof window !== "undefined" ? window.innerHeight : 768
  if (!anchor || !isMeasurable(el)) {
    positioned.value = true
    return
  }
  const rect = anchor.getBoundingClientRect()
  const tip = el.getBoundingClientRect()
  const offset = props.sideOffset
  let side: Side = props.side
  let coords = placeForSide(side, rect, tip, offset, props.align)
  if (!fitsPrimaryAxis(side, coords, tip, vw, vh)) {
    const flipped = oppositeSide(side)
    const alt = placeForSide(flipped, rect, tip, offset, props.align)
    if (fitsPrimaryAxis(flipped, alt, tip, vw, vh)) {
      side = flipped
      coords = alt
    }
  }
  const maxLeft = Math.max(VIEWPORT_PADDING, vw - tip.width - VIEWPORT_PADDING)
  const maxTop = Math.max(VIEWPORT_PADDING, vh - tip.height - VIEWPORT_PADDING)
  resolvedSide.value = side
  position.value = {
    left: Math.min(maxLeft, Math.max(VIEWPORT_PADDING, coords.left)),
    top: Math.min(maxTop, Math.max(VIEWPORT_PADDING, coords.top)),
  }
  positioned.value = true
}

function showNow(target: unknown) {
  clearTimer()
  if (props.disabled || !hasContent()) return
  if (isMeasurable(target)) anchor = target
  if (open.value) {
    updatePosition()
    return
  }
  positioned.value = false
  open.value = true
  addListeners()
  void nextTick(updatePosition)
}

function scheduleOpen(target: unknown) {
  if (props.disabled || !hasContent()) return
  if (isMeasurable(target)) anchor = target
  if (open.value || timer !== undefined) return
  if (props.delay <= 0) {
    showNow(target)
    return
  }
  timer = setTimeout(() => {
    timer = undefined
    showNow(anchor)
  }, props.delay)
}

function close() {
  clearTimer()
  if (!open.value) return
  open.value = false
  positioned.value = false
  removeListeners()
}

function onPointerenter(event: PointerEvent) {
  if (event?.pointerType === "touch") {
    ignoreTouchMouse = true
    return
  }
  ignoreTouchMouse = false
  scheduleOpen(event?.currentTarget)
}

function onMouseenter(event: MouseEvent) {
  if (ignoreTouchMouse) {
    ignoreTouchMouse = false
    return
  }
  scheduleOpen(event?.currentTarget)
}

function onFocus(event: FocusEvent) {
  showNow(event?.currentTarget)
}

watch(() => props.disabled, (disabled) => {
  if (disabled) close()
})

onBeforeUnmount(() => {
  clearTimer()
  removeListeners()
})

const trigger = computed(() => ({
  "aria-describedby": open.value ? id : undefined,
  onPointerenter,
  onPointerleave: close,
  onPointerdown: close,
  onMouseenter,
  onMouseleave: close,
  onFocus,
  onBlur: close,
}))
</script>

<template>
  <slot :trigger="trigger" />
  <Teleport :to="teleportTarget" :disabled="!teleportTarget">
    <div
      v-if="open"
      :id="id"
      ref="contentEl"
      role="tooltip"
      data-slot="tooltip"
      :data-side="resolvedSide"
      class="pointer-events-none fixed z-70 max-w-64 wrap-anywhere rounded-md bg-inverted px-2 py-1 text-xs text-inverted"
      :style="{ top: `${position.top}px`, left: `${position.left}px`, visibility: positioned ? 'visible' : 'hidden' }"
    >
      <slot name="content">{{ text }}</slot>
    </div>
  </Teleport>
</template>
