<script setup lang="ts">
import { computed, ref } from "vue"

const personal = defineModel<boolean>({ required: true })
const sections = ["Skills", "Instructions", "Connections"]
const agents = [
  { name: "Claude Code", icon: "claude.svg" },
  { name: "Codex", icon: "codex.webp" },
]
const work = {
  name: "Work",
  computers: ["MacBook Pro", "Mac Studio"],
  items: [
    { name: "Checkout review", file: "SKILL.md", current: "Check for duplicate orders.", change: "Make sure a retry never charges twice." },
    { name: "Test rules", file: "AGENTS.md · CLAUDE.md", current: "Run pnpm test before committing.", change: "Include the failing test in the bug report." },
    { name: "Linear", file: "MCP", current: "Sync the server address. Sign in on each computer.", change: "https://mcp.linear.app/mcp" },
  ],
}
const home = {
  name: "Personal",
  computers: ["MacBook Air", "iMac"],
  items: [
    { name: "Trip planner", file: "SKILL.md", current: "Check the trail conditions.", change: "Download an offline map before leaving." },
    { name: "Travel notes", file: "AGENTS.md · CLAUDE.md", current: "Group hikes by region.", change: "Include distance and elevation gain." },
    { name: "Notion", file: "MCP", current: "Sync the server address. Sign in on each computer.", change: "https://mcp.notion.com/mcp" },
  ],
}
const workspace = computed(() => personal.value ? home : work)
const selected = ref(0)
const item = computed(() => workspace.value.items[selected.value]!)
const published = ref(new Set<string>())
const synced = computed(() => published.value.has(item.value.name))

function toggleUpdate() {
  if (synced.value) published.value.delete(item.value.name)
  else published.value.add(item.value.name)
}
</script>

<template>
  <section class="preview" aria-label="Sample workspace">
    <div class="toolbar">
      <b><span class="everyplace-mark" />{{ workspace.name }}</b>
      <span class="demo">Demo</span>
      <button class="switch" @click="personal = !personal">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path v-if="!personal" d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z"/>
          <path v-else d="M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"/>
        </svg>
        Switch to <span><Transition name="roll"><strong :key="workspace.name">{{ personal ? "Work" : "Personal" }}</strong></Transition></span>
      </button>
    </div>
    <div class="body">
      <div class="library">
        <button v-for="(label, i) of sections" :key="label" :aria-pressed="selected === i" @click="selected = i">
          <span>{{ label }}</span><b>{{ workspace.items[i]!.name }}</b>
        </button>
      </div>
      <article :key="item.name" :class="{ synced }">
        <div class="heading">
          <div><code>{{ item.file }}</code><h2>{{ item.name }}</h2></div>
          <button class="publish" @click="toggleUpdate">{{ synced ? "Reset demo" : "Sync to both" }}</button>
        </div>
        <p>{{ item.current }}</p>
        <p class="change">{{ item.change }}</p>
        <svg class="paths" viewBox="0 0 400 42" preserveAspectRatio="none" aria-hidden="true">
          <path d="M200 0V6Q200 20 180 20H114Q96 20 96 36V42M200 6Q200 20 220 20H286Q304 20 304 36V42"/>
        </svg>
        <div class="targets" aria-live="polite">
          <div v-for="(agent, i) of agents" :key="agent.name" class="target">
            <img :src="'/horizon/' + agent.icon" width="23" height="23" alt="">
            <div><b>{{ agent.name }}</b><span>{{ workspace.computers[i] }}</span></div>
            <small v-if="synced">✓ <span>Synced</span></small>
          </div>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.preview {
  position: relative; z-index: 1; width: min(69%, 890px); margin: 40px auto 0;
  color: #242323; font: 14px/1.45 'Geist Variable',Meadow,sans-serif; text-align: left; letter-spacing: -.02em;
  background: white; border-radius: 17px; box-shadow: 0 18px 56px #44351828,0 0 0 1px #351e1012; overflow: hidden;
  --line: #e9e6df;
}
.toolbar,.toolbar b,.switch,.heading,.target { display: flex; align-items: center; }
.toolbar { padding: 14px 3%; border-bottom: 1px solid var(--line); gap: 12px; }
.toolbar b { font-size: 19px; letter-spacing: -.05em; gap: 9px; }
.everyplace-mark { display: block; width: 23px; height: 23px; background: currentColor; }
.demo { color: #736958; border: 1px solid var(--line); border-radius: 6px; padding: 2px 6px; font-size: 12px; }
.switch { margin-left: auto; padding: 9px 14px; font-size: 13px; border-radius: 22px; background: #f7f3ed; }
.switch:hover,.library button:hover { background: #f1ede5; }
.switch svg { margin-right: 7px; transition: transform .42s cubic-bezier(.23,1,.32,1); }
.personal .switch svg { transform: rotate(180deg); }
.switch span { display: grid; width: 4.4em; text-align: left; margin-left: .3em; transition: width .22s cubic-bezier(.23,1,.32,1); }
.personal .switch span { width: 2.65em; }
.switch strong { grid-area: 1/1; font-weight: 600; }
.roll-enter-active,.roll-leave-active { transition: opacity .18s, transform .2s cubic-bezier(.23,1,.32,1); }
.roll-enter-from { opacity: 0; transform: translateY(6px); }
.roll-leave-to { opacity: 0; transform: translateY(-6px); }
.body { display: grid; grid-template-columns: 26% 1fr; }
.library { padding: 18px 12px; background: #fbfaf8; border-right: 1px solid var(--line); }
.library button { display: block; text-align: left; width: 100%; padding: 13px 15px; border-radius: 10px; }
.library button + button { margin-top: 6px; }
.library button[aria-pressed=true] { background: #eeeae2; }
.library span,.target div span,code { display: block; font-size: 12px; color: #686460; }
.library span { margin-bottom: 3px; }
.library b,.target b { font-weight: 570; }
article { padding: 25px 6% 30px; min-width: 0; }
.heading { justify-content: space-between; gap: 6px; margin-bottom: 14px; }
h2 { font-size: clamp(20px,2vw,26px); font-weight: 600; letter-spacing: -.045em; }
.publish { background: var(--ink); color: white; font-size: 13px; padding: 10px 16px; border-radius: 22px; font-weight: 550; white-space: nowrap; }
.publish:hover { background: #49443e; }
.change { background: #fff3dc; margin-top: 8px; padding: 8px 12px; border-radius: 6px; overflow-wrap: anywhere; }
.change::before { content: '+'; margin-right: 8px; color: #905700; }
.paths { width: 100%; height: 38px; fill: none; stroke: #b8afa0; stroke-width: 1.15; }
.targets { display: grid; grid-template-columns: 1fr 1fr; gap: 4%; }
.target { position: relative; padding: 12px; gap: 9px; border: 1px solid var(--line); border-radius: 10px; }
.target img { height: 23px; object-fit: contain; }
.target small { margin-left: auto; font-size: 12px; font-weight: 550; }
.synced .change,.synced .target { background: #edf7f0; border-color: #bcdac7; }
.synced .change::before { content: '✓'; color: #236043; }
.synced small { color: #236043; }
.synced .paths { stroke: #438360; }
@media(prefers-reduced-motion:no-preference) {
  .synced .paths path { animation: send .48s ease-out both; }
  .synced .target { animation: arrive .32s .44s ease-out both; }
}
@keyframes send { from { stroke-dasharray: 150; stroke-dashoffset: 150; } to { stroke-dasharray: 150; stroke-dashoffset: 0; } }
@keyframes arrive { from { transform: translateY(3px); background: white; border-color: var(--line); } }
@media(max-width: 1100px) {
  .preview { width: 82%; }
  .library button { padding: 12px 9px; }
  .target { padding: 10px; }
  .target small { position: absolute; right: -1px; top: -7px; background: #236043; color: white; text-align: center; border-radius: 50%; width: 18px; line-height: 18px; }
  .target small span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
}
@media(max-width: 800px) {
  .preview { width: 90%; margin-top: 28px; }
  .body { display: block; }
  .library { display: flex; padding: 6px; border: none; border-bottom: 1px solid var(--line); }
  .library button { text-align: center; padding: 10px 2px; }
  .library button + button { margin-top: 0; }
  .library b { display: none; }
  .library span { margin: 0; color: inherit; font-weight: 550; }
  article { padding: 19px 5%; }
  .toolbar { padding: 11px 4%; gap: 7px; }
  .toolbar b { font-size: 16px; gap: 5px; }
  .switch { padding: 8px 10px; font-size: 12px; }
  .target { display: grid; grid-template-columns: auto 1fr; gap: 6px; align-content: start; font-size: 13px; }

}
@media(max-width: 520px) {
  .preview { font-size: 13px; }
  .demo { font-size: 10px; }
  .publish { padding: 8px 11px; font-size: 12px; }
  .paths { height: 28px; }
  .change { min-height: calc(2lh + 16px); align-content: center; }
  .heading + p { min-height: 2lh; align-content: center; }
  code { font-size: 10px; }
  .target img { width: 18px; height: 18px; }
  .target div span { font-size: 11px; }
}
@media(max-width: 370px) {
  .demo { padding: 1px 3px; font-size: 9px; }
  .toolbar { gap: 5px; padding-inline: 9px; }
  .target { font-size: 12px; padding: 8px; }
  .switch { font-size: 11px; }
  h2 { font-size: 17px; }
}
</style>
