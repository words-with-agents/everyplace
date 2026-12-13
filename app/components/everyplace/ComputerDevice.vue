<script setup lang="ts">
import type { ComputerIcon } from "../../../shared/computer-activity"

const props = defineProps<{ icon: ComputerIcon | null }>()
const id = useId()
const palettes = {
  ridge: ["#626fdb", "#ffa995", "#ffdaab", "#9c69be", "#6a4fb5", "#343676", "#141b4a"],
  tide: ["#1e70d8", "#82e2fa", "#d4fff8", "#1fabc0", "#057899", "#094377", "#032a57"],
  dusk: ["#21215c", "#de6fa3", "#ffb18e", "#ac4d88", "#763475", "#43236d", "#211645"],
  forest: ["#426e82", "#9ddaca", "#fcdb99", "#679f92", "#317c72", "#164f4b", "#103137"],
}
const color = computed(() => {
  const icon = props.icon
  if (icon === "desktop" || icon === "forest") return palettes.forest
  return icon === "tide" || icon === "dusk" ? palettes[icon] : palettes.ridge
})
const steel = `url(#${id}-steel)`
</script>

<template>
  <svg viewBox="0 0 122 84" aria-hidden="true">
    <defs>
      <linearGradient :id="`${id}-sky`" x2="0" y2="1">
        <stop v-for="i in 3" :key="i" :offset="(i - 1) / 2" :stop-color="color[i - 1]" />
      </linearGradient>
      <linearGradient :id="`${id}-steel`">
        <stop v-for="(shade, i) in ['#90939e', '#d1d6dc', '#f3f4f6', '#b0b4bb', '#d8dce2', '#9196a1']" :key="shade" :offset="i / 5" :stop-color="shade" />
      </linearGradient>
    </defs>
    <ellipse cx="61" cy="77" rx="49" ry="3" fill="#121522" opacity=".1" />
    <template v-if="icon === 'server'">
      <g v-for="y in [8, 30, 52]" :key="y" :transform="`translate(20 ${y})`">
        <rect rx="4" width="82" height="21" :fill="steel" stroke="#626770" />
        <rect x="3" y="3" width="76" height="15" rx="2.5" fill="#282c33" />
        <path d="M9 10.5H47" stroke="#11141b" stroke-width="8" stroke-dasharray="2 2" />
        <circle cx="70" cy="10" r="2" fill="#5cf1bc" />
        <circle cx="62" cy="10" r="2" fill="#d4dbdf" />
      </g>
    </template>
    <g v-else-if="icon === 'tower'">
      <rect x="36" y="4" width="50" height="73" rx="6" :fill="steel" stroke="#777b84" />
      <rect x="39" y="7" width="44" height="67" rx="4" fill="#343841" />
      <path d="M47 16H75 M47 21H75 M47 26H75" stroke="#15171f" stroke-width="2.4" />
      <circle cx="61" cy="50" r="13" stroke="#83a6fa" stroke-width="2.5" fill="#232737" />
      <circle cx="61" cy="50" r="6" fill="#555a63" />
      <circle cx="76" cy="68" r="2" fill="#adfbda" />
    </g>
    <g v-else-if="icon === 'mini'">
      <rect x="18" y="28" width="86" height="38" rx="10" :fill="steel" stroke="#92949d" />
      <rect x="18" y="16" width="86" height="33" rx="10" fill="#e1e4eb" stroke="#b2b5bc" />
      <circle cx="61" cy="32" r="7" fill="#89909b" />
      <circle cx="93" cy="57" r="2" fill="white" />
    </g>
    <template v-else>
      <g v-if="icon === 'desktop'">
        <path d="M53 59h16l2 15h8v3H43v-3h8Z" :fill="steel" />
        <rect x="5" y="2" width="112" height="65" rx="4" fill="#262832" />
      </g>
      <g v-else>
        <rect x="9" y="4" rx="5" width="104" height="69" fill="#15171f" stroke="#737581" stroke-width="1.4" />
        <path d="M1 72h120q-1 6-12 6H13Q2 78 1 72" :fill="steel" stroke="#858995" stroke-width=".8" />
        <path d="M50 72h22l-2 2H52" fill="#777982" />
      </g>
      <g :transform="icon === 'desktop' ? 'translate(8 5) scale(1.07 .94)' : 'translate(11.5 7)'">
        <rect width="99" height="62" :fill="`url(#${id}-sky)`" />
        <circle cx="69" cy="27" r="10" fill="#fff5ce" />
        <path d="M0 33 12 23 19 25 36 16 48 28 54 25 71 36 91 25 99 27V62H0" :fill="color[3]" />
        <path d="M0 23 Q24 28 37 37L52 38 68 43 84 32 99 31V62H0" :fill="color[4]" />
        <path d="M0 42 17 37 33 42 43 42Q63 43 80 38L99 33V62H0" :fill="color[2]" opacity=".88" />
        <path d="M0 31 15 36 23 41 36 45 53 48 33 50 0 57 M99 25 89 32 81 36 71 42 61 46 99 48" :fill="color[5]" />
        <path d="M0 40Q22 54 45 55L71 62H0 M99 36Q88 46 65 50L48 55 31 62H99" :fill="color[6]" />
        <path d="M58 44h7m-17 2h8m-2 2h8m-20 4h12" stroke="#fff9df" opacity=".8" />
      </g>
      <path v-if="icon !== 'desktop'" d="M55 7h12v1a1.8 1.8 0 0 1-2 2h-8a1.8 1.8 0 0 1-2-2Z" fill="#141620" />
    </template>
  </svg>
</template>
