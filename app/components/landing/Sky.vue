<script setup lang="ts">
import { ref, watch } from "vue"

const props = defineProps<{ night: boolean }>()
const showNight = ref(props.night)
const turns = ref(0)
const phase = ref(19)
const meteor = ref<HTMLElement>()

watch(() => props.night, (night, _, onCleanup) => {
  if (night) showNight.value = true
  turns.value++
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
  <div class="sky" :class="{ night }" :style="{ '--ep-turn': turns }" aria-hidden="true">
    <div class="valley">
      <img src="/horizon/park.webp" alt="" fetchpriority="high" width="1536" height="1024">
      <img v-if="showNight" src="/horizon/dusk.webp" alt="" fetchpriority="low" decoding="async" width="1536" height="1024" class="dusk">
      <img v-if="showNight" src="/horizon/night.webp" alt="" fetchpriority="low" decoding="async" width="1536" height="1024" class="after-dark">
      <div class="orbit">
        <div class="disc sun" />
        <div v-if="showNight" class="disc moon" :style="{ backgroundPosition: (phase % 7) * 100 / 6 + '% ' + Math.floor(phase / 7) * 100 / 3 + '%' }" />
      </div>
    </div>
    <div v-if="showNight" class="stars">
      <i v-for="i in 91" :key="i" :style="{ left: 12 + (i * 43.82) % 76 + '%', top: (i * i * 7.61) % 95 + '%', opacity: .25 + (i % 6) / 9 }" />
      <span ref="meteor" />
    </div>
    <div class="flock">
      <svg v-for="i in 5" :key="i" viewBox="0 0 20 8" :style="{ left: i * 14 + '%', top: (i * 31) % 53 + '%', animationDelay: -i * .24 + 's' }">
        <path d="M0 1Q6 1 10 5Q15 1 20 2Q14 3 10 7Q5 3 0 1"/>
      </svg>
    </div>
  </div>
</template>

<style scoped>
@property --ep-turn {
  syntax: "<number>";
  inherits: true;
  initial-value: 0;
}
.sky,.valley,.valley img,.orbit,.stars { position: absolute; inset: 0; width: 100%; height: 100%; }
.sky { z-index: -1; overflow: hidden; background: #193958; mask-image: linear-gradient(black 80%,transparent); }
.valley img { object-fit: cover; }
.valley::after { content: ''; position: absolute; inset: 0; background: linear-gradient(#071c32b3, transparent 80%), radial-gradient(ellipse at 50% 40%, #071c3280, transparent 65%); }
.dusk,.after-dark,.stars,.moon { opacity: 0; }
.night .dusk,.night .after-dark,.night .stars,.night .moon { opacity: 1; }
.night .sun,.night .flock { opacity: 0; }
.stars { height: 37%; }
.stars i,.stars span,.flock svg { position: absolute; }
.stars i { width: 2px; height: 2px; border-radius: 50%; background: var(--ink); }
.stars span { opacity: 0; height: 1px; width: 50px; background: var(--ink); }
.orbit { z-index: 1; clip-path: polygon(0 0,100% 0,100% 42%,84% 42%,81% 41.5%,78% 50%,72% 54%,0 54%); }
.disc { width: clamp(30px,3.8vw,60px); aspect-ratio: 1; border-radius: 50%; position: absolute; left: 75%; top: 18%; translate: -50% -50%; }
.sun { background: #fffcd9; box-shadow: 0 0 12px #ffefad, 0 0 56px 16px #ffda7f80; }
.moon { background: url('/horizon/phases.webp') 0 0 / 700% 400%; }
.flock { position: absolute; left: 15%; top: 23%; width: 12%; height: 60px; }
.flock svg { width: clamp(10px,1.3vw,20px); fill: #ffffffb3; }
@media (prefers-reduced-motion: no-preference) {
  .sky { transition: --ep-turn 3.6s cubic-bezier(.36,0,.54,1); }
  .dusk,.night .after-dark { transition: opacity 1.9s 1.45s ease-in-out; }
  .after-dark,.night .dusk { transition: opacity 1.65s ease-in-out; }
  .stars { transition: opacity 1s; }
  .night .stars { transition: opacity 1.6s 1.65s; }
  @supports (width: mod(1px,2px)) {
    /* Both discs follow the same arc, half a cycle apart. Wrap only when out of view. */
    .disc {
      --progress: calc(mod(var(--ep-turn) + var(--offset,0) + .5,2) - .5);
      --angle: calc(54deg + var(--progress) * 70deg);
      left: calc(53% + 27% * sin(var(--angle)));
      top: calc(52% - 58% * cos(var(--angle)));
    }
    .moon { --offset: 1; }
    .sky .disc { opacity: clamp(0, (.52 - var(--progress)) * 10, 1); }
  }
  .flock { transition: opacity .85s; animation: glide 4.8s ease-in-out forwards; }
  .flock svg { animation: beat 1.2s ease-in-out 4; }
  @supports (animation-timeline: view()) { .valley { transform-origin: 50% 0; animation: drift linear both; animation-timeline: view(); animation-range: exit 0% exit 100%; } }
}
@keyframes glide { to { translate: 5vw 24px; } }
@keyframes beat { 0%,35%,100% { transform: scaleY(1); } 16%,50% { transform: scaleY(-.6); } }
@keyframes drift { to { transform: scale(1.08); } }
@media (max-width: 46rem) {
  .valley { width: 150%; left: -25%; }
  .flock { top: 9%; left: 5%; width: 22%; }
  .disc { margin-top: -4%; width: 24px; }
}
</style>
