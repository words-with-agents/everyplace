<script setup lang="ts">
// A dial per computer: each running job is an orbit that closes when it reaches its usual time, and waiting jobs circle outside.
import type { MachineJobs } from "../../../shared/jobs"
import { computerColor } from "../../utils/computer"
import type { Machine } from "../Workspace.vue"
import ComputerDevice from "./ComputerDevice.vue"

type Job = MachineJobs["queue"][number] & { key: string }
const props = defineProps<{ computers: { machine: Machine; jobs: Job[]; stale: boolean }[]; now: number; active?: string }>()

const OUTER = 78
const dials = computed(() => props.computers.map(({ machine, jobs, stale }) => {
  const running = jobs.filter(job => job.startedAt != null)
  const waiting = jobs.filter(job => job.startedAt == null)
  const step = Math.min(9, 45 / Math.max(1, running.length - 1))
  return {
    machine, waiting, stale,
    orbits: running.map((job, index) => {
      const share = job.estimateMs ? Math.max(0, props.now - job.startedAt!) / job.estimateMs : null
      return { key: job.key, late: share != null && share > 1, open: share == null, style: { "--radius": `${OUTER - index * step}px`, "--progress": Math.min(share ?? 1, 1) } }
    }),
    note: stale ? "No recent report" : running.length || waiting.length
      ? [running.length && `${running.length} running`, waiting.length && `${waiting.length} waiting`].filter(Boolean).join(" · ")
      : "Idle",
  }
}))
</script>

<template>
  <ul class="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-6 sm:grid-cols-[repeat(auto-fit,minmax(176px,1fr))]">
    <li v-for="dial in dials" :key="dial.machine.id" class="flex flex-col items-center gap-3 text-center" :style="{ '--color': computerColor(dial.machine.icon) }">
      <span class="dial" aria-hidden="true">
        <span v-if="dial.waiting.length" class="dial-waiting">
          <i v-for="(job, index) in dial.waiting" :key="job.key" :style="{ rotate: `${index / Math.max(24, dial.waiting.length)}turn` }" :data-dim="!!active && active !== job.key || undefined" />
        </span>
        <span v-if="!dial.orbits.length" class="dial-orbit" :style="{ '--radius': `${OUTER}px` }" />
        <span
          v-for="orbit in dial.orbits" :key="orbit.key" class="dial-orbit" :style="orbit.style"
          :data-late="orbit.late || undefined" :data-open="orbit.open || undefined" :data-dim="!!active && active !== orbit.key || undefined"
        ><b /><i v-if="!orbit.open" /></span>
        <ComputerDevice :icon="dial.machine.icon" class="w-11" :class="dial.stale && 'opacity-40'" />
      </span>
      <span class="min-w-0 max-w-full">
        <span class="block truncate font-medium">{{ dial.machine.name }}</span>
        <span class="block text-xs text-muted tabular-nums">{{ dial.note }}</span>
      </span>
    </li>
  </ul>
</template>

<style scoped>
.dial { position: relative; display: grid; width: 176px; height: 176px; place-items: center; }
@media (width < 40rem) { .dial { zoom: .85; } }
.dial-orbit {
  position: absolute;
  top: 50%;
  left: 50%;
  width: calc(var(--radius) * 2);
  height: calc(var(--radius) * 2);
  translate: -50% -50%;
  border-radius: 999px;
  box-shadow: inset 0 0 0 1px var(--line);
  transition: opacity 200ms ease;
}
.dial-orbit[data-late] { --color: var(--accent-ink); }
.dial-orbit:has(i)::before {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: conic-gradient(transparent, var(--color) calc(var(--progress) * 1turn), transparent 0);
  mask: radial-gradient(closest-side, transparent calc(100% - 2px), var(--ink) calc(100% - 1.5px));
}
.dial-orbit[data-late]::before { animation: dial-late 2.4s ease-in-out infinite; }
.dial-orbit :is(i, b), .dial-waiting i { position: absolute; inset: 0; }
.dial-orbit i { rotate: calc(var(--progress) * 1turn); }
.dial-orbit i::after { content: ""; position: absolute; top: -3px; left: calc(50% - 3.5px); width: 7px; height: 7px; border-radius: 999px; background: var(--color); box-shadow: 0 0 10px var(--color); }
/* A light runs to where the job is now. Without an estimate it runs the whole orbit. */
.dial-orbit b { opacity: 0; animation: dial-sweep 5s cubic-bezier(.45, 0, .3, 1) infinite; }
.dial-orbit b::after { content: ""; position: absolute; top: -1px; left: calc(50% - 1.5px); width: 3px; height: 3px; border-radius: 999px; background: var(--ink); }
.dial-orbit[data-dim], .dial-waiting i[data-dim] { opacity: .2; }
.dial-waiting { position: absolute; inset: 1px; animation: dial-turn 90s linear infinite; }
.dial-waiting i { transition: opacity 200ms ease; }
.dial-waiting i::after { content: ""; position: absolute; top: -1px; left: calc(50% - 2px); width: 4px; height: 4px; border-radius: 999px; background: var(--quiet); }
@keyframes dial-sweep {
  0% { rotate: 0turn; opacity: 0; }
  12%, 80% { opacity: 1; }
  100% { rotate: calc(var(--progress) * 1turn); opacity: 0; }
}
@keyframes dial-late { 50% { opacity: .35; } }
@keyframes dial-turn { to { rotate: 1turn; } }
</style>
