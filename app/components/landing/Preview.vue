<script setup lang="ts">
import { computed, ref } from "vue"

const personal = defineModel<boolean>({ required: true })
const sections = ["Skills", "Computers", "Connections"] as const
const section = ref<typeof sections[number]>("Skills")
const workspace = computed(() => personal.value ? "Personal" : "Work")
const preview = computed(() => personal.value ? {
  skills: [
    ["trip-planner", "Trip planner", "Plan a weekend hike.", "Check the trail conditions.", "Save an offline map."],
    ["reading-notes", "Reading notes", "Summarize a chapter.", "Keep the author’s examples.", "List open questions."],
    ["photo-log", "Photo log", "Organize a day of photos.", "Group photos by location.", "Keep the best shot from each stop."],
  ],
  computers: ["MacBook Air", "iMac"],
  connections: ["Notion", "Google Drive"],
} : {
  skills: [
    ["checkout-review", "Checkout review", "Check for duplicate orders.", "Two clicks create one order.", "A retry never charges twice."],
    ["release-notes", "Release notes", "Write a changelog entry.", "Group changes by feature.", "Link each pull request."],
    ["triage", "Triage", "Review incoming bugs.", "Record steps to reproduce.", "Look for duplicate issues."],
  ],
  computers: ["MacBook Pro", "Mac Studio"],
  connections: ["Linear", "GitHub", "Slack"],
})
const selected = ref(0)
const skill = computed(() => preview.value.skills[selected.value]!)
</script>

<template>
  <section class="preview" aria-label="Sample workspace">
    <div class="picker">
      <button v-for="name in sections" :key="name" :aria-pressed="name === section" @click="section = name">{{ name }}</button>
    </div>
    <div class="window">
      <div class="toolbar">
        <b><span class="everyplace-mark" />Everyplace</b>
        <span class="crumb">/ &nbsp; {{ workspace }}</span>
        <button class="switch" @click="personal = !personal">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 9a8.4 8.4 0 0 1 14.6-2.4L21 9m0-5v5h-5M20 15a8.4 8.4 0 0 1-14.6 2.4L3 15m0 5v-5h5"/>
          </svg>
          Switch to <span><Transition name="roll"><strong :key="workspace">{{ personal ? "Work" : "Personal" }}</strong></Transition></span>
        </button>
      </div>
      <div class="body">
        <h2>{{ section }}</h2>
        <div v-if="section === 'Skills'" class="library">
          <div class="list">
            <button v-for="(row, i) of preview.skills" :key="row[0]" :aria-pressed="i === selected" @click="selected = i">
              <code>{{ row[0] }}</code><small>v{{ 3 - i }}</small>
              <span>{{ row[2] }}</span>
            </button>
          </div>
          <article :key="skill[0]">
            <code>SKILL.md</code>
            <h3>{{ skill[1] }}</h3>
            <p>{{ skill[2] }}</p>
            <p v-for="item in skill.slice(3)" :key="item" class="check">{{ item }}</p>
          </article>
        </div>
        <template v-else-if="section === 'Computers'">
          <div v-for="name in preview.computers" :key="name" class="row"><b>{{ name }}</b><span>Revision 3 · Up to date</span></div>
        </template>
        <template v-else>
          <div v-for="name in preview.connections" :key="name" class="row"><b>{{ name }}</b><span>{{ workspace }} · MCP</span></div>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.preview { position: relative; width: min(67%, 930px); margin: 40px auto 0; color: #242323; font: 14px/1.45 'Geist Variable',sans-serif; letter-spacing: -.02em; }
.picker, .switch, .toolbar, .toolbar b, .row { display: flex; align-items: center; }
.picker { width: fit-content; margin: 0 auto 26px; border-radius: 30px; padding: 4px; background: #fff1d8; box-shadow: 0 2px 6px #67401c0f; }
.picker button { padding: 8px 17px; font-size: 13px; font-weight: 500; border-radius: 22px; }
.picker button[aria-pressed=true] { background: white; box-shadow: 0 1px 5px #654c3020; }
.window { background: #fff; border-radius: 16px; text-align: left; box-shadow: 0 24px 70px #44351830, 0 0 0 1px #351e1012; overflow: hidden; }
.toolbar { padding: 14px 3.6%; border-bottom: 1px solid #ecebea; gap: 12px; }
.toolbar b { font-size: 17px; letter-spacing: -.05em; gap: 7px; }
.everyplace-mark { display: block; width: 21px; height: 21px; background: currentColor; }
.crumb,.list span,.list small, article code,.row span { color: #6a6867; font-size: 13px; }
.switch { margin-left: auto; padding: 8px 12px; font-size: 13px; border-radius: 20px; background: #f6f5f2; }
.switch:hover,.list button:hover { background: #f2f1ed; }
.switch svg { margin-right: 7px; transition: transform .42s cubic-bezier(.23,1,.32,1); }
.personal .switch svg { transform: rotate(180deg); }
.switch span { display: grid; width: 4.4em; text-align: left; margin-left: .3em; transition: width .22s cubic-bezier(.23,1,.32,1); }
.personal .switch span { width: 2.65em; }
.switch strong { grid-area: 1/1; font-weight: 600; }
.roll-enter-active,.roll-leave-active { transition: opacity .18s, transform .2s cubic-bezier(.23,1,.32,1); }
.roll-enter-from { opacity: 0; transform: translateY(6px); }
.roll-leave-to { opacity: 0; transform: translateY(-6px); }
.body { padding: 20px 4% 32px; min-height: 340px; }
.body h2 { font: 600 26px/1.2 'Geist Variable',sans-serif; letter-spacing: -.045em; margin-bottom: 17px; }
.library { display: grid; grid-template-columns: 35% 1fr; gap: 4%; }
.list button { display: grid; grid-template-columns: 1fr auto; text-align: left; gap: 5px; width: 100%; padding: 13px; border-radius: 9px; }
.list button[aria-pressed=true] { background: #f1f0ee; }
.list span { grid-column: span 2; }
.list code { font-size: 13px; font-weight: 550; }
article { padding: 20px 6%; border: 1px solid #e7e5df; border-radius: 10px; }
article h3 { font-size: 22px; letter-spacing: -.035em; font-weight: 600; margin: 10px 0 4px; }
.check { margin-top: 12px; }
.check::before { content: "✓"; color: #40705b; margin-right: 9px; }
.row { justify-content: space-between; padding: 18px 0; border-top: 1px solid #ecebea; }
@media (max-width: 930px) {
  .preview { width: 82%; }
  .list span { font-size: 12px; }
}
@media (max-width: 690px) {
  .preview { width: 90%; margin-top: 28px; }
  .picker { margin-bottom: 18px; }
  .picker button { font-size: 12px; padding: 7px 12px; }
  .toolbar { padding: 10px; }
  .toolbar b { font-size: 15px; }
  .crumb,.list span,.list small { display: none; }
  .switch { font-size: 11px; padding: 6px; }
  .body { padding: 16px; min-height: 296px; }
  .body h2 { font-size: 20px; margin-bottom: 10px; }
  .library { display: block; }
  .list { display: flex; flex-wrap: wrap; gap: 3px; margin-bottom: 12px; }
  .list button { display: block; width: auto; padding: 7px 5px; }
  .list code,.row span { font-size: clamp(10px,2.9vw,12px); }
  article { padding: 12px; font-size: 13px; }
  article h3 { font-size: 18px; margin: 6px 0; }
  .check { margin-top: 6px; }
}
</style>
