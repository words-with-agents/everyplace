<script setup lang="ts">
import { ref } from "vue"

const synced = ref(true)
const setup = [
  ["journals.webp", "Weekly update", "Skill", "Ready", "Add the skill again", "Skill synced"],
  ["puzzle.webp", "Notion", "Connection", "Connected", "Find and enter the address", "Address synced"],
]
</script>

<template>
  <section id="how-it-works" class="walk">
    <h2>From ChatGPT to Claude Code</h2>
    <p>You already use Notion and a weekly update skill in ChatGPT. Why set them up twice?</p>
    <div class="scene">
      <div class="choices" role="group" aria-label="Compare agent setup">
        <button type="button" :aria-pressed="!synced" @click="synced = false">Without Everyplace</button>
        <button type="button" :aria-pressed="synced" @click="synced = true">With Everyplace</button>
      </div>
      <div class="comparison" aria-live="polite">
        <table>
          <thead>
            <tr>
              <th scope="col">Your setup</th>
              <th scope="col"><span><img src="/horizon/chatgpt.svg" alt="" width="22" height="22">ChatGPT</span></th>
              <th scope="col"><span><img src="/horizon/claude.svg" alt="" width="22" height="22">Claude Code</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[icon, name, type, current, manual, automatic] in setup" :key="name">
              <th scope="row">
                <span><img :src="'/horizon/' + icon" alt="" width="44" height="44"><span>{{ name }}<small>{{ type }}</small></span></span>
              </th>
              <td>{{ current }}</td>
              <td :class="{ synced }">{{ synced ? automatic : manual }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="synced">Save both in Everyplace once. Sync them to your project, then sign in to Notion in Claude Code.</p>
        <p v-else>Each agent needs its own setup. Add the skill, set up the connection and sign in to Notion again.</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.walk { scroll-margin-top: 40px; }
.walk > p { max-width: 57ch; margin: 16px auto 34px; color: var(--muted); text-wrap: balance; transition: color var(--text-fade); }
.scene { padding: clamp(24px,4vw,48px); border-radius: 24px; background: linear-gradient(#1b293322,#141a2955),var(--scene) center 25% / cover; }
.choices,.comparison { background: var(--surface); box-shadow: 0 12px 32px #101c3424; transition: background-color var(--fade); }
.choices,th > span { display: flex; align-items: center; }
.choices { width: fit-content; max-width: 100%; padding: 4px; gap: 3px; margin: auto; border-radius: 30px; }
button { padding: 10px 18px; border-radius: inherit; font-size: 14px; font-weight: 600; }
button:hover { background: var(--soft); }
button[aria-pressed="true"] { background: var(--ink); color: var(--sand); }
.comparison { max-width: 790px; margin: 24px auto 0; border-radius: 18px; overflow: hidden; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; text-align: left; }
th,td { padding: 20px 24px; line-height: 1.3; }
th { font-weight: 610; }
th > span { gap: 10px; }
th img { flex: none; object-fit: contain; }
thead th:nth-child(2) img { filter: var(--mono); transition: filter var(--text-fade); }
thead th:first-child,small { font-size: 14px; color: var(--muted); font-weight: 480; }
small { display: block; margin-top: 2px; }
tbody tr,.comparison p { border-top: 1px solid var(--edge); }
td:last-child { color: var(--accent); font-weight: 600; }
td.synced { color: #236049; }
.personal td.synced { color: #a7e4c7; }
.comparison p { padding: 19px 12%; background: var(--paper); text-wrap: balance; transition: background-color var(--fade); }
@media (max-width: 900px) {
  th,td { padding: 16px 10px; }
  .scene { padding: 22px 14px; }
  .comparison { font-size: 15px; }
}
@media (max-width: 700px) {
  button { padding: 10px 8px; font-size: 13px; }
  .comparison { font-size: 13px; margin-top: 16px; }
  th,td { padding: 14px 5px; text-align: center; text-wrap: balance; }
  th > span { flex-direction: column; gap: 5px; }
  tbody img { width: 32px; height: 32px; }
  thead th:first-child,small { font-size: 12px; }
  .comparison p { padding: 14px; font-size: 14px; }
}
</style>
