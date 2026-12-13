<script setup lang="ts">
import { shallowRef } from "vue"

const chatgpt = { name: "ChatGPT", icon: "chatgpt.svg" }
const claude = { name: "Claude Code", icon: "claude.svg" }
const codex = { name: "Codex", icon: "codex.webp" }
const examples = [
  {
    task: "Sales follow-up",
    skills: ["Summarize a call", "Draft a follow-up email"],
    connections: ["Gmail", "Google Calendar"],
    sharing: "Skills shared with Sales",
    destinations: [["You", chatgpt], ["Maya", claude], ["Sam", codex]],
  },
  {
    task: "Product launch",
    skills: ["Write a launch post", "Check brand voice"],
    connections: ["Google Drive", "Slack"],
    sharing: "Skills shared with Marketing",
    destinations: [["Alex", claude], ["You", chatgpt], ["Jo", codex]],
  },
  {
    task: "Code review",
    skills: ["Check the fix", "Find missing tests"],
    connections: ["GitHub", "Linear"],
    sharing: "Skills synced to both computers",
    destinations: [["Laptop", claude], ["Desktop", codex]],
  },
  {
    task: "Weekly update",
    skills: ["Collect team wins", "Write a weekly recap"],
    connections: ["Notion", "Slack"],
    sharing: "Skills shared with your team",
    destinations: [["Sam", codex], ["Maya", claude], ["You", chatgpt]],
  },
] as const
const current = shallowRef<(typeof examples)[number]>(examples[0])
</script>

<template>
  <section id="how-it-works" class="walk">
    <h2>From ChatGPT to Claude Code</h2>
    <p>Share skills with your team. Sync them across computers.</p>
    <div class="scene">
      <div class="library">
        <div class="choices" role="group" aria-label="Choose an example">
          <button v-for="example in examples" :key="example.task" type="button"
            :aria-pressed="current === example" @click="current = example">
            {{ example.task }}
          </button>
        </div>
        <div class="setup">
          <img src="/horizon/journals.webp" alt="" width="96" height="96" loading="lazy">
          <div class="examples" aria-live="polite" aria-atomic="true">
            <article v-for="example in examples" :key="example.task" :aria-hidden="current !== example">
              <h3>Skills</h3>
              <ul class="skills">
                <li v-for="skill in example.skills" :key="skill">{{ skill }}</li>
              </ul>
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
        <div class="saved" aria-live="polite">
          <span class="everyplace-mark" aria-hidden="true" />{{ current.sharing }}
        </div>
      </div>
      <div class="destinations">
        <svg class="branches" viewBox="0 0 600 60" preserveAspectRatio="none" aria-hidden="true">
          <path v-if="current.destinations.length === 2" d="M300 0C300 36 150 18 150 60M300 0C300 36 450 18 450 60" />
          <path v-else d="M300 0C300 36 100 18 100 60M300 0V60M300 0C300 36 500 18 500 60" />
        </svg>
        <ul :aria-label="current.sharing">
          <li v-for="[label, agent] in current.destinations" :key="label">
            <strong>
              <svg v-if="label === 'Laptop'" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 16V5h16v11M4 16h16l2 4H2z" /></svg>
              <svg v-else-if="label === 'Desktop'" viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M12 17v4m-5 0h10" /></svg>
              {{ label }}
            </strong>
            <span><img :src="'/horizon/' + agent.icon" :class="{ mono: agent === chatgpt }" alt="" width="17" height="17">{{ agent.name }}</span>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>

<style scoped>
.walk { scroll-margin-top: 40px; }
.walk > p { text-wrap: balance; margin: 16px auto 30px; color: var(--muted); transition: color var(--text-fade); }
.scene { padding: clamp(32px,5vw,68px) 5%; border-radius: 24px; background: linear-gradient(#1b293322,#141a2955),var(--scene) center 25% / cover; }
.library,.destinations li { background: var(--surface); box-shadow: 0 8px 26px #101c3424; transition: background-color var(--fade),color var(--text-fade); }
.library { max-width: 700px; margin: auto; overflow: hidden; border-radius: 18px; }
.choices { display: grid; grid-template-columns: repeat(4,1fr); gap: 4px; padding: 8px; background: var(--paper); transition: background-color var(--fade); }
button { padding: 10px 4px; min-height: 44px; border-radius: 11px; font-size: 15px; font-weight: 580; }
button,article,article *,.saved,.destinations,.destinations * { transition: none; }
button:hover { background: var(--soft); }
button[aria-pressed="true"] { color: var(--sand); background: var(--ink); }
.setup { display: grid; grid-template-columns: 17% 1fr; gap: 5%; align-items: center; padding: 30px 6%; text-align: left; }
.examples { display: grid; }
article { grid-area: 1 / 1; }
article[aria-hidden="true"] { visibility: hidden; }
h3 { font-size: 15px; color: var(--muted); font-weight: 500; }
.skills { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 4px 0 17px; }
.skills li { font-size: 19px; font-weight: 610; line-height: 1.25; letter-spacing: -.04em; }
.skills li + li { border-left: 1px solid var(--edge); padding-left: 14px; }
.connections,.saved,.destinations strong,.destinations span { display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 14px; }
.connections { justify-content: start; color: var(--muted); flex-wrap: wrap; }
.connections svg { width: 18px; height: 18px; }
.connections b { color: var(--ink); font-weight: 550; background: var(--soft); border-radius: 6px; padding: 3px 8px; }
.saved { border-top: 1px solid var(--edge); padding: 13px; font-weight: 580; }
.everyplace-mark { width: 20px; height: 20px; background: currentColor; }
.destinations { max-width: 600px; margin: auto; }
.branches { width: 100%; height: 54px; stroke: #fff5d8; stroke-width: 2; fill: none; filter: drop-shadow(0 1px 2px #382302aa); }
.branches path { vector-effect: non-scaling-stroke; }
.destinations ul { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; justify-items: center; }
.destinations li { padding: 10px 16px; min-width: 144px; border-radius: 12px; }
.destinations strong { font-size: 16px; }
.destinations strong svg { width: 19px; height: 19px; stroke: currentColor; fill: none; stroke-width: 1.7; stroke-linejoin: round; }
.destinations span { margin-top: 3px; color: var(--muted); gap: 6px; }
.mono { filter: var(--mono); }
@media (max-width: 800px) {
  .scene { padding: 24px 12px; }
  .choices { grid-template-columns: 1fr 1fr; }
  button { font-size: 14px; }
  .setup { padding: 22px 18px; }
}
@media (max-width: 600px) {
  .setup { grid-template-columns: 1fr; }
  .setup > img { display: none; }
  .skills { display: grid; }
  .skills li { font-size: 17px; }
  .skills li + li { padding-left: 0; border: 0; }
  .connections { gap: 5px; font-size: 13px; }
  .connections span { position: absolute; clip-path: inset(50%); }
  .saved { font-size: 13px; padding: 10px; }
  .branches { height: 38px; }
  .destinations li { padding: 9px 2px; min-width: 0; width: 95%; }
  .destinations strong { font-size: 14px; gap: 4px; }
  .destinations span { font-size: 12px; flex-direction: column; gap: 4px; }
}
</style>
