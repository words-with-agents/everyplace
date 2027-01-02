<script setup lang="ts">
import { useDocumentVisibility, useEventListener, usePreferredReducedMotion, useResizeObserver } from "@vueuse/core"
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, useTemplateRef, watch } from "vue"
import { createLight } from "./light"

const scenes = ["desk", "empty", "work", "personal", "both", "closed", "box"] as const
export type Scene = (typeof scenes)[number]

const props = defineProps<{ scene: Scene, night: boolean, covered: boolean }>()
/** Whether the picture on screen is the evening one. */
const dark = defineModel<boolean>("dark")
const key = (scene: Scene, night: boolean) => scene + (night ? "-night" : "-day")

const target = computed(() => key(props.scene, props.night))
const wanted = reactive(new Set([target.value]))
const loaded = reactive(new Set<string>())
// The last picture that has finished loading stays up until the next one is ready.
const shown = ref(target.value)
let scrolled = false

function prefetchNext() {
  if (!loaded.has(target.value)) return
  const next = scenes[scenes.indexOf(props.scene) + 1]
  if (next) wanted.add(key(next, props.night))
}
function prefetchOpposite() {
  wanted.add(key(props.scene, !props.night))
}
defineExpose({ prefetchOpposite })

watch([target, () => loaded.size], () => {
  wanted.add(target.value)
  if (!loaded.has(target.value)) return
  shown.value = target.value
  dark.value = props.night
  if (scrolled || props.scene !== "desk") prefetchNext()
}, { immediate: true })

const canvas = useTemplateRef<HTMLCanvasElement>("canvas")
const picture = useTemplateRef<HTMLDivElement>("picture")
const images = new Map<string, HTMLImageElement>()
const light = shallowRef<ReturnType<typeof createLight>>()
const lit = ref(false)
const motion = usePreferredReducedMotion()
const visibility = typeof useDocumentVisibility === "function" ? useDocumentVisibility() : ref<DocumentVisibilityState>("visible")
const paused = computed(() => props.covered || visibility.value === "hidden")

function ready(name: string, image: HTMLImageElement) {
  images.set(name, image)
  loaded.add(name)
  if (name === shown.value) show()
  if (name === target.value && (scrolled || props.scene !== "desk")) prefetchNext()
}
function onLoad(name: string, event: Event) {
  if (event.target instanceof HTMLImageElement) ready(name, event.target)
}

function show() {
  const source = images.get(shown.value)
  if (!source || !light.value) return
  const narrow = source.currentSrc.endsWith("-s.webp")
  light.value.show({ key: shown.value + (narrow ? "-s" : ""), source, night: shown.value.endsWith("-night"), left: narrow ? 0.28 : 0, width: narrow ? 0.5 : 1 })
  lit.value = true
}
watch(shown, show, { flush: "post" })
watch(paused, value => light.value?.pause(value))

let pictureBox: DOMRect | null = null

function measure() {
  const box = picture.value?.getBoundingClientRect()
  const stage = canvas.value?.getBoundingClientRect()
  pictureBox = box ?? null
  if (box && stage) light.value?.resize({ left: box.left - stage.left, top: box.top - stage.top, width: box.width, height: box.height })
}
onMounted(() => {
  // An image from the server can finish before Vue listens for its load event.
  for (const image of picture.value!.querySelectorAll("img")) if (image.complete && image.naturalWidth) ready(image.dataset.name!, image)
  light.value = createLight(canvas.value!, motion.value === "reduce")
  if (paused.value) light.value?.pause(true)
  measure()
  show()
})
onBeforeUnmount(() => light.value?.destroy())
useResizeObserver(canvas, measure)
useEventListener("resize", measure, { passive: true })
useEventListener("scroll", () => {
  pictureBox = null
  if (!scrolled) {
    scrolled = true
    prefetchNext()
  }
}, { passive: true })
useEventListener("pointermove", (event: PointerEvent) => {
  if (event.pointerType !== "mouse" || paused.value || !light.value) return
  const box = pictureBox ?? (pictureBox = picture.value?.getBoundingClientRect() ?? null)
  if (!box || !box.width || !box.height) return
  light.value.point((event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height)
}, { passive: true })
useEventListener(() => globalThis.document?.documentElement, "pointerleave", () => light.value?.leave())
</script>

<template>
  <div class="stage" :class="{ lit }" aria-hidden="true">
    <div ref="picture" class="frame">
      <picture v-for="name in wanted" :key="name" :class="{ shown: name === shown }">
        <source media="(max-width: 430px) and (min-height: 700px)" :srcset="`/table/${name}-s.webp`">
        <img :src="`/table/${name}.webp`" :data-name="name" alt="" decoding="async" :fetchpriority="name === 'desk-day' ? 'high' : 'low'" @load="onLoad(name, $event)">
      </picture>
    </div>
    <canvas ref="canvas" />
  </div>
</template>

<style scoped>
.stage { position: sticky; top: 0; height: 100lvh; margin-bottom: -100lvh; overflow: hidden; background: var(--wall); }
picture { position: absolute; inset: -45% 0 0; opacity: 0; transition: opacity .7s ease; }
picture.shown { opacity: 1; }
img { display: block; width: 100%; height: 100%; max-width: none; }
canvas { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; }
.lit canvas { opacity: 1; }
.lit picture { visibility: hidden; }
@media (max-width: 430px) and (min-height: 700px) { picture { left: 28%; right: 22%; } }
@media (prefers-reduced-motion: reduce) { picture { transition: none; } }
</style>
