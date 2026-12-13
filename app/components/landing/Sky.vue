<script setup lang="ts">
import { ref, watch } from "vue"

const props = defineProps<{ night: boolean }>()
const changed = ref(false)
const phase = ref(19)
const meteor = ref<HTMLElement>()

watch(() => props.night, (night, _, onCleanup) => {
  changed.value = true
  if (!night) return
  phase.value = (phase.value + 1) % 28
  const motion = matchMedia("(prefers-reduced-motion: no-preference)")
  if (!motion.matches) return
  let flight: Animation | undefined
  const timer = window.setTimeout(() => {
    if (!motion.matches || document.hidden || !meteor.value || meteor.value.getBoundingClientRect().bottom <= 0) return
    meteor.value.style.left = 5 + Math.random() * 15 + "%"
    meteor.value.style.top = 12 + Math.random() * 13 + "%"
    flight = meteor.value.animate([
      { opacity: 0, transform: "rotate(25deg) translateX(0)" },
      { opacity: 1, offset: 0.35 },
      { opacity: 0, transform: "rotate(25deg) translateX(110px)" },
    ], 840)
  }, 4100)
  onCleanup(() => {
    clearTimeout(timer)
    flight?.cancel()
  })
})
</script>

<template>
  <div class="sky" :class="{ night, changed }" aria-hidden="true">
    <img src="/horizon/park.webp" alt="" fetchpriority="high" width="1536" height="1024">
    <div class="twilight" />
    <div class="stars">
      <i v-for="i in 91" :key="i" :style="{ left: (i * 43.82) % 100 + '%', top: (i * i * 7.61) % 95 + '%', opacity: .25 + (i % 6) / 9 }" />
      <span ref="meteor" />
    </div>
    <div class="flock">
      <svg v-for="i in 5" :key="i" viewBox="0 0 20 8" :style="{ left: i * 14 + '%', top: (i * 31) % 53 + '%', animationDelay: -i * .24 + 's' }">
        <path d="M0 1Q6 1 10 5Q15 1 20 2Q14 3 10 7Q5 3 0 1"/>
      </svg>
    </div>
    <div class="disc sun" />
    <div class="disc moon" :style="{ backgroundPosition: (phase % 7) * 100 / 6 + '% ' + Math.floor(phase / 7) * 100 / 3 + '%' }" />
  </div>
</template>

<style scoped>
.sky,.sky img,.twilight,.stars { position: absolute; inset: 0; width: 100%; height: 100%; }
.sky { z-index: -1; overflow: hidden; background: #227ac1; }
.night img { filter: brightness(.48) saturate(.72) hue-rotate(10deg); }
.twilight { background: linear-gradient(#101730 1%,#192d5aee 17%,#54437760 50%,#16244666); }
.twilight,.stars,.moon { opacity: 0; }
.night .twilight,.night .stars { opacity: 1; }
.stars { height: 39%; mask-image: linear-gradient(black 50%,transparent); }
.stars i,.stars span,.flock svg { position: absolute; }
.stars i { width: 1.5px; height: 1.5px; border-radius: 50%; background: white; }
.stars span { opacity: 0; height: 1px; width: 50px; background: linear-gradient(90deg,transparent,white); }
.disc { width: clamp(30px,3.8vw,60px); aspect-ratio: 1; border-radius: 50%; position: absolute; left: 80%; top: var(--rest,20%); translate: -50% -50%; }
.sun { background: #fffcd9; box-shadow: 0 0 14px #ffefad,0 0 70px 20px #ffda7f91; }
.moon { background: url('/horizon/phases.webp') 0 0 / 700% 400%; }
.night .sun,.night .flock { opacity: 0; }
.night .moon { opacity: 1; }
.flock { position: absolute; left: 15%; top: 23%; width: 12%; height: 60px; }
.flock svg { width: clamp(10px,1.3vw,20px); fill: #203350; }
@media (prefers-reduced-motion: no-preference) {
  .sky img { transition: filter 2.8s; }
  .twilight,.stars,.flock { transition: opacity 2.4s; }
  .flock { animation: glide 4.8s ease-in-out forwards; }
  .flock svg { animation: beat 1.2s ease-in-out 4; }
  @supports (animation-timeline: view()) { .sky img { animation: drift linear both; animation-timeline: view(); animation-range: exit 0% exit 100%; } }
  .changed.night .sun,.changed:not(.night) .moon { animation: set 1.6s ease-in both; }
  .changed.night .moon,.changed:not(.night) .sun { animation: enter 2.1s 1.7s ease-out both; }

}
@keyframes glide { to { translate: 5vw 25px; } }
@keyframes beat { 0%,35%,100% { transform: scaleY(1); } 16%,50% { transform: scaleY(-.6); } }
@keyframes drift { to { transform: translateY(9%); } }
@keyframes set { from { opacity: 1; } 55% { opacity: 1; left: 84%; top: 29%; } to { opacity: 0; left: 86%; top: 39%; } }
@keyframes enter { from { left: 55%; top: -5%; opacity: 0; } 28% { left: 66%; top: 0; opacity: 1; } 62% { left: 75%; top: 8%; } to { left: 80%; top: var(--rest,20%); opacity: 1; } }
@media(max-width: 700px) {
  .sky img { max-width: none; width: 150%; left: -25%; top: 10%; height: 90%; mask-image: linear-gradient(transparent,black 32%); }
  .flock { top: 9%; left: 5%; width: 22%; }
  .disc { --rest: 11%; margin-left: 9%; width: 25px; }
}
</style>
