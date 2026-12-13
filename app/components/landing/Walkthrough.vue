<script setup lang="ts">
import { ref } from "vue"

const examples = [
  {
    task: "Sales follow-up",
    skill: "Draft a follow-up email",
    instructions: "Start with the buyer’s goal. End with a date for the next call.",
    connections: ["Gmail", "Google Calendar"],
  },
  {
    task: "Product launch",
    skill: "Write a launch post",
    instructions: "Show what customers can do now. Give one example.",
    connections: ["Google Drive", "Slack"],
  },
  {
    task: "Code review",
    skill: "Review a code change",
    instructions: "Check the fix against the issue. Flag missing tests.",
    connections: ["GitHub", "Linear"],
  },
  {
    task: "Weekly update",
    skill: "Summarize the week",
    instructions: "Group updates by project. Name who can unblock each task.",
    connections: ["Notion", "Slack"],
  },
]
const selected = ref(0)
</script>

<template>
  <section id="how-it-works" class="walk">
    <h2>From ChatGPT to Claude Code</h2>
    <p>Save a skill once. Use it across agents.</p>
    <div class="scene">
      <div class="library">
        <div class="choices" role="group" aria-label="Choose an example">
          <button v-for="(example, index) in examples" :key="example.task" type="button"
            :aria-pressed="selected === index" @click="selected = index">
            {{ example.task }}
          </button>
        </div>
        <div class="setup">
          <img src="/horizon/journals.webp" alt="" width="96" height="96" loading="lazy">
          <div class="examples" aria-live="polite" aria-atomic="true">
            <article v-for="(example, index) in examples" :key="example.task" :aria-hidden="selected !== index">
              <h3>{{ example.skill }}</h3>
              <p>{{ example.instructions }}</p>
              <div class="connections">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                  <path d="M9 5a2.5 2.5 0 1 1 5 0h4a1 1 0 0 1 1 1v4a2.5 2.5 0 1 1 0 5v4a1 1 0 0 1-1 1h-4a2.5 2.5 0 1 0-5 0H5a1 1 0 0 1-1-1v-4a2.5 2.5 0 1 0 0-5V6a1 1 0 0 1 1-1z" />
                </svg>
                <span>Connections</span>
                <b v-for="app in example.connections" :key="app">{{ app }}</b>
              </div>
            </article>
          </div>
        </div>
        <div class="saved"><span class="everyplace-mark" aria-hidden="true" />Saved in Everyplace</div>
      </div>
      <div class="destinations">
        <svg viewBox="0 0 600 60" preserveAspectRatio="none" aria-hidden="true">
          <path d="M300 0C300 36 100 18 100 60M300 0V60M300 0C300 36 500 18 500 60" vector-effect="non-scaling-stroke" />
        </svg>
        <ul aria-label="Agents that can read this skill">
          <li><img src="/horizon/chatgpt.svg" alt="" width="22" height="22">ChatGPT</li>
          <li><img src="/horizon/claude.svg" alt="" width="22" height="22">Claude Code</li>
          <li><img src="/horizon/codex.webp" alt="" width="22" height="22">Codex</li>
        </ul>
      </div>
    </div>
  </section>
</template>

<style scoped>
.walk { scroll-margin-top: 40px; }
.walk > p { margin: 16px auto 30px; color: var(--muted); transition: color var(--text-fade); }
.scene { padding: clamp(32px,5vw,68px) 5%; border-radius: 24px; background: linear-gradient(#1b293322,#141a2955),var(--scene) center 25% / cover; }
.library,li { background: var(--surface); box-shadow: 0 8px 26px #101c3424; transition: background-color var(--fade),color var(--text-fade); }
.library { max-width: 700px; margin: auto; overflow: hidden; border-radius: 18px; }
.choices { display: grid; grid-template-columns: repeat(4,1fr); gap: 4px; padding: 8px; background: var(--paper); transition: background-color var(--fade); }
button { padding: 10px 4px; min-height: 44px; border-radius: 11px; font-size: 15px; font-weight: 580; }
button,article,article * { transition: none; }
button:hover { background: var(--soft); }
button[aria-pressed="true"] { color: var(--sand); background: var(--ink); }
.setup { display: grid; grid-template-columns: 17% 1fr; gap: 5%; align-items: center; padding: 30px 6%; text-align: left; }
.examples { display: grid; }
article { grid-area: 1 / 1; }
article[aria-hidden="true"] { visibility: hidden; }
h3 { font-weight: 630; font-size: clamp(22px,2.1vw,28px); letter-spacing: -.05em; line-height: 1.15; }
article p { margin: 7px 0 16px; line-height: 1.4; color: var(--muted); text-wrap: pretty; }
.connections,.saved,li { display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 14px; }
.connections { justify-content: start; color: var(--muted); flex-wrap: wrap; }
.connections svg { width: 18px; height: 18px; }
.connections b { color: var(--ink); font-weight: 550; background: var(--soft); border-radius: 6px; padding: 3px 8px; }
.saved { border-top: 1px solid var(--edge); padding: 13px; font-weight: 580; }
.everyplace-mark { width: 20px; height: 20px; background: currentColor; }
.destinations { max-width: 600px; margin: auto; }
.destinations svg { width: 100%; height: 54px; stroke: #fff5d8; stroke-width: 2; fill: none; filter: drop-shadow(0 1px 2px #382302aa); }
ul { display: grid; grid-template-columns: repeat(3,1fr); justify-items: center; }
li { font-weight: 600; padding: 11px 16px; border-radius: 12px; }
li:first-child img { filter: var(--mono); transition: filter var(--text-fade); }
@media (max-width: 800px) {
  .scene { padding: 24px 12px; }
  .choices { grid-template-columns: 1fr 1fr; }
  button { font-size: 14px; }
  .setup { padding: 22px 18px; }
}
@media (max-width: 600px) {
  .setup { grid-template-columns: 1fr; }
  .setup > img { display: none; }
  article p { font-size: 15px; }
  .connections { gap: 5px; font-size: 13px; }
  .connections span { position: absolute; clip-path: inset(50%); }
  .saved { font-size: 13px; padding: 10px; }
  .destinations svg { height: 38px; }
  li { flex-direction: column; font-size: 12px; padding: 9px 4px; width: 94%; gap: 4px; }
}
</style>
