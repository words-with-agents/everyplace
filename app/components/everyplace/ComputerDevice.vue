<script setup lang="ts">
import type { ComputerIcon } from "../../../shared/computer-activity"

const props = defineProps<{ icon: ComputerIcon | null }>()
const id = useId()
const colors = {
  ridge: ["#ec8063", "#fce9a5", "#9d4f67"],
  tide: ["#0877c9", "#8ce9f2", "#125aa5"],
  forest: ["#138f88", "#d0f5a1", "#246957"],
  dusk: ["#644acb", "#ffb5a2", "#653b98"],
} as const
const palette = computed(() => {
  const icon = props.icon
  return colors[icon === "tide" || icon === "forest" || icon === "dusk" ? icon : "ridge"]
})
</script>

<template>
  <img v-if="icon?.startsWith('data:') || icon?.startsWith('/')" :src="icon" alt="" class="aspect-[122/84] object-contain" />
  <svg v-else viewBox="0 0 122 84" aria-hidden="true" style="--ink:#17202e;--canvas:#d0d7df;--quiet:#677384;--surface:#e6e9ec;--accent-ink:#61edaf">
    <defs>
      <linearGradient :id="id + '-sky'" x2="0" y2="1">
        <stop :stop-color="palette[0]" />
        <stop offset="1" :stop-color="palette[1]" />
      </linearGradient>
      <linearGradient :id="id + '-metal'">
        <stop stop-color="#89929e" /><stop offset=".08" stop-color="#e7eaed" />
        <stop offset=".5" stop-color="#a8b1bf" /><stop offset=".93" stop-color="#e7eaed" /><stop offset="1" stop-color="#798490" />
      </linearGradient>
    </defs>
    <template v-if="icon === 'server'">
      <g v-for="y in [8, 30, 52]" :key="y" :transform="`translate(20 ${y})`">
        <rect rx="4" width="82" height="21" fill="var(--surface)" stroke="var(--quiet)" />
        <rect x="3" y="3" width="76" height="15" rx="2.5" fill="var(--ink)" />
        <path d="M9 10.5H47" stroke="var(--canvas)" stroke-width="8" stroke-dasharray="2 2" />
        <circle cx="70" cy="10" r="2" fill="var(--accent-ink)" />
        <circle cx="62" cy="10" r="2" fill="var(--canvas)" />
      </g>
    </template>
    <g v-else-if="icon === 'tower'">
      <rect x="36" y="4" width="50" height="73" rx="6" fill="var(--surface)" stroke="var(--quiet)" />
      <rect x="39" y="7" width="44" height="67" rx="4" fill="var(--ink)" />
      <path d="M47 16H75 M47 21H75 M47 26H75" stroke="var(--canvas)" stroke-width="2.4" />
      <circle cx="61" cy="50" r="13" stroke="var(--accent-ink)" stroke-width="2.5" fill="var(--quiet)" />
      <circle cx="61" cy="50" r="6" fill="var(--quiet)" />
      <circle cx="76" cy="68" r="2" fill="var(--accent-ink)" />
    </g>
    <g v-else-if="icon === 'mini'">
      <rect x="18" y="28" width="86" height="38" rx="10" fill="var(--surface)" stroke="var(--quiet)" />
      <rect x="18" y="16" width="86" height="33" rx="10" fill="var(--canvas)" stroke="var(--quiet)" />
      <circle cx="61" cy="32" r="7" fill="var(--quiet)" />
      <circle cx="93" cy="57" r="2" fill="var(--canvas)" />
    </g>
    <template v-else>
      <g v-if="icon === 'desktop'">
        <path d="M53 59h16l2 15h8v3H43v-3h8Z" fill="var(--surface)" />
        <rect x="5" y="2" width="112" height="65" rx="4" fill="var(--ink)" />
      </g>
      <g v-else>
        <rect x="9" y="4" rx="5" width="104" height="69" fill="var(--ink)" stroke="var(--quiet)" stroke-width="1.4" />
        <path d="M1 72h120q-1 6-12 6H13Q2 78 1 72" :fill="`url(#${id}-metal)`" stroke="var(--quiet)" stroke-width=".8" />
        <path d="M50 72h22l-2 2H52" fill="var(--quiet)" />
      </g>
      <g :transform="icon === 'desktop' ? 'translate(8 5) scale(1.07 .94)' : 'translate(11.5 7)'">
        <rect width="99" height="62" :fill="`url(#${id}-sky)`" />
        <circle :cx="icon === 'dusk' ? 32 : 69" cy="24" r="10" fill="#fff8d8" />
        <path v-if="icon === 'tide'" d="M0 33Q24 20 48 33T99 33V62H0Z" :fill="palette[2]" />
        <path v-else-if="icon === 'forest'" d="M0 50 16 24 26 40 48 12 70 42 88 30 99 50V62H0Z" :fill="palette[2]" />
        <path v-else d="M0 33 12 23 19 25 36 16 48 28 54 25 71 36 91 25 99 27V62H0Z" :fill="palette[2]" />
        <path d="M0 40Q22 54 45 55L71 62H0 M99 36Q88 46 65 50L48 55 31 62H99" fill="var(--ink)" />
        <path d="M58 44h7m-17 2h8m-2 2h8m-20 4h12" stroke="var(--canvas)" />
      </g>
      <path v-if="icon !== 'desktop'" d="M55 7h12v1a1.8 1.8 0 0 1-2 2h-8a1.8 1.8 0 0 1-2-2Z" fill="var(--ink)" />
    </template>
  </svg>
</template>
