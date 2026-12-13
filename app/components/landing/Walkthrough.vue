<script setup lang="ts">
import { ref } from "vue"

const examples = [
  {
    task: "Sales follow-up",
    skill: "Turn call notes into a follow-up email",
    instructions: "Open with the buyer’s goal. End with one next step and a date.",
    connections: ["Gmail", "Google Calendar"],
  },
  {
    task: "Product launch",
    skill: "Turn a product brief into a launch post",
    instructions: "Lead with what customers can do now. Show one example in plain English.",
    connections: ["Google Drive", "Slack"],
  },
  {
    task: "Code review",
    skill: "Check a code change against the issue",
    instructions: "Flag missing tests. Explain how each bug would affect a customer.",
    connections: ["GitHub", "Linear"],
  },
  {
    task: "Weekly update",
    skill: "Summarize the team’s week",
    instructions: "Group updates by project. Name the person who can unblock each task.",
    connections: ["Notion", "Slack"],
  },
]
const selected = ref(0)
</script>

<template>
  <section id="how-it-works" class="walk">
    <h2>From ChatGPT to Claude Code</h2>
    <p>Pick a task to see what you can reuse when you switch agents.</p>
    <div class="scene">
      <div class="library">
        <div class="choices" role="group" aria-label="Choose an example">
          <button v-for="(example, index) in examples" :key="example.task" type="button"
            :aria-pressed="selected === index" @click="selected = index">
            {{ example.task }}
          </button>
        </div>
        <div class="setup">
          <h3><span class="everyplace-mark" aria-hidden="true" />Saved in Everyplace</h3>
          <div class="examples" aria-live="polite" aria-atomic="true">
            <dl v-for="(example, index) in examples" :key="example.task" :aria-hidden="selected !== index">
              <div>
                <dt>Skill</dt>
                <dd>{{ example.skill }}</dd>
              </div>
              <div>
                <dt>Instructions</dt>
                <dd>{{ example.instructions }}</dd>
              </div>
              <div>
                <dt>Connections</dt>
                <dd><span v-for="app in example.connections" :key="app">{{ app }}</span></dd>
              </div>
            </dl>
          </div>
        </div>
        <div class="reuse">
          <div class="agents">
            <img src="/horizon/chatgpt.svg" alt="ChatGPT" width="24" height="24">
            <img src="/horizon/claude.svg" alt="Claude Code" width="24" height="24">
            <img src="/horizon/codex.webp" alt="Codex" width="24" height="24">
          </div>
          <p>Your agents can read the same skill and instructions. Linked projects also get connection details. You sign in to each app separately.</p>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.walk { scroll-margin-top: 40px; }
.walk > p { max-width: 60ch; margin: 16px auto 34px; color: var(--muted); text-wrap: balance; transition: color var(--text-fade); }
.scene { padding: clamp(24px,5vw,68px); border-radius: 24px; background: linear-gradient(#1b293322,#141a2955),var(--scene) center 25% / cover; }
.library { display: grid; grid-template-columns: 31% 1fr; max-width: 790px; margin: auto; overflow: hidden; border-radius: 18px; background: var(--surface); box-shadow: 0 12px 32px #101c3424; text-align: left; }
.library,.choices,button,dd span { transition: background-color var(--fade),color var(--text-fade); }
.choices { display: grid; gap: 6px; align-content: center; padding: 18px; background: var(--paper); }
button { padding: 14px; border-radius: 10px; text-align: left; font-weight: 580; }
button:hover { background: var(--soft); }
button[aria-pressed="true"] { color: var(--sand); background: var(--ink); }
.setup { padding: 28px 34px; }
h3,.reuse,.agents { display: flex; align-items: center; }
h3 { gap: 9px; font-size: 19px; font-weight: 640; letter-spacing: -.04em; }
.everyplace-mark { width: 24px; height: 24px; background: currentColor; }
.examples { display: grid; margin-top: 20px; }
dl { grid-area: 1 / 1; }
dl[aria-hidden="true"] { visibility: hidden; }
dl div + div { margin-top: 14px; }
dt { color: var(--muted); font-size: 14px; }
dd { margin: 3px 0 0; line-height: 1.4; text-wrap: pretty; }
dd span { display: inline-block; border-radius: 6px; padding: 4px 9px; background: var(--soft); font-size: 14px; font-weight: 550; }
dd span + span { margin-left: 6px; }
.reuse { grid-column: 1 / -1; border-top: 1px solid var(--edge); padding: 20px 30px; gap: 22px; color: var(--muted); font-size: 15px; text-wrap: pretty; }
.agents { flex: none; gap: 12px; }
.agents img:first-child { filter: var(--mono); transition: filter var(--text-fade); }
@media (prefers-reduced-motion: no-preference) {
  dl[aria-hidden="false"] { animation: reveal .22s ease-out; }
  @keyframes reveal { from { opacity: 0; transform: translateY(4px); } }
}
@media (max-width: 900px) {
  .scene { padding: 26px 14px; }
  .choices { padding: 10px; }
  .setup { padding: 22px; }
}
@media (max-width: 700px) {
  .library { grid-template-columns: 1fr; font-size: 15px; }
  .choices { grid-template-columns: 1fr 1fr; gap: 4px; }
  button { padding: 10px 2px; min-height: 44px; font-size: 13px; text-align: center; }
  .setup { padding: 20px 16px; }
  h3 { font-size: 17px; }
  .reuse { display: grid; gap: 10px; padding: 16px; font-size: 14px; }
  .agents img { width: 20px; }
}
</style>
