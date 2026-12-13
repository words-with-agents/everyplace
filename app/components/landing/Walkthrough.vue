<script setup lang="ts">
import { computed, ref } from "vue"

const doubleClick = ref(false)
const example = computed(() => doubleClick.value
  ? { prompt: "What if a customer clicks twice?", rule: "Two clicks should create one order.", finding: "A double click can create two orders." }
  : { prompt: "What if checkout times out?", rule: "A retry should never charge twice.", finding: "A retry can charge the customer twice." })
</script>

<template>
  <section id="how-it-works" class="walk">
    <h2>From ChatGPT to Claude Code</h2>
    <p>You wrote a checklist in ChatGPT. Why paste it into Claude Code every time you review a pull request?</p>
    <div class="scene">
      <ol aria-live="polite">
        <li>
          <b><img width="23" height="23" src="/horizon/chatgpt.svg" alt="">ChatGPT</b>
          <h3>Draft the checklist</h3>
          <div class="sample">
            <p class="prompt">{{ example.prompt }}</p>
            <p>{{ example.rule }}</p>
          </div>
        </li>
        <li>
          <b><i class="everyplace-mark" />Everyplace</b>
          <h3>Publish it as a skill</h3>
          <div class="sample skill">
            <code>checkout-review / SKILL.md</code>
            <p>{{ example.rule }}</p>
          </div>
          <p>Your paired computer gets the skill on its next sync.</p>
        </li>
        <li>
          <b><img width="23" height="23" src="/horizon/claude.svg" alt="">Claude Code</b>
          <h3>Use it on the next PR</h3>
          <div class="sample terminal">
            <code>› Use checkout-review on this diff.</code>
            <p>{{ example.finding }}</p>
          </div>
        </li>
      </ol>
      <button type="button" class="pill" @click="doubleClick = !doubleClick">
        <span aria-hidden="true">↻</span> Try another check
      </button>
    </div>
  </section>
</template>

<style scoped>
.walk { scroll-margin-top: 40px; }
.walk > p,li,.sample,.prompt { transition: background-color var(--fade),color var(--text-fade); }
.walk > p { max-width: 48ch; margin: 22px auto 34px; color: var(--muted); text-wrap: balance; }
.scene { padding: clamp(20px,3vw,44px); border-radius: 20px; background: var(--scene) center 27% / cover; }
ol { list-style: none; display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 20px; text-align: left; }
li { position: relative; border-radius: 14px; background: var(--surface); padding: clamp(16px,1.8vw,26px); }
li + li::before {
  content: '→'; position: absolute; top: 50%; left: -10px; translate: -50% -50%;
  display: grid; place-items: center; width: 36px; aspect-ratio: 1; background: var(--honey);
  color: #1d1b19; border-radius: 50%; font-size: 20px;
}
b { display: flex; align-items: center; gap: 9px; font-size: 15px; }
.everyplace-mark { width: 23px; height: 23px; background: currentColor; }
li:first-child img { filter: var(--mono); transition: filter var(--text-fade); }
h3 { font-size: clamp(19px,1.6vw,23px); font-weight: 600; letter-spacing: -.05em; line-height: 1.15; margin: 22px 0 16px; }
.sample { display: grid; align-content: center; gap: 14px; min-height: 167px; padding: 16px; border-radius: 10px; background: var(--paper); font-size: 15px; }
.prompt { background: var(--soft); margin-left: 8%; padding: 9px 13px; border-radius: 15px 15px 2px 15px; }
code { font: 13px/1.5 monospace; overflow-wrap: anywhere; }
.skill code { border-bottom: 1px solid var(--edge); padding-bottom: 12px; color: var(--accent); }
li > p { color: var(--muted); font-size: 14px; margin-top: 14px; }
.terminal { background: #192332; color: #fff; }
.terminal p { color: var(--honey); }
button { margin-top: 24px; padding: 10px 18px; border-radius: 32px; background: white; color: #1d1b19; font-weight: 600; font-size: 14px; box-shadow: 0 2px 14px #151c2440; }
button span { font-size: 18px; margin-right: 6px; vertical-align: middle; }
button:hover { background: var(--honey); }
@media (max-width: 950px) {
  ol { grid-template-columns: minmax(0,1fr); gap: 24px; }
  li + li::before { top: -12px; left: 50%; rotate: 90deg; }
  .sample { min-height: 0; gap: 10px; }
  h3 { margin: 12px 0; }
  li { padding: 22px 16px; }
  .scene { padding: 16px; }
  .prompt { justify-self: end; }
}
@media (max-width: 470px) {
  .sample p { min-height: 2lh; align-content: center; }
  .sample .prompt { min-height: calc(2lh + 18px); }
}
</style>
