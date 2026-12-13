<script setup lang="ts">
import { ref } from "vue"

const steps = [
  ["ChatGPT", "Start in ChatGPT", "Ask for a checklist covering double clicks and retries. Leave out customer details."],
  ["Everyplace", "Save it in Everyplace", "Save the checklist as a skill. Add pnpm test to Instructions and Linear to Connections."],
  ["Claude Code", "Review in Claude Code", "Pair your computer, link the project and sign in to Linear. Ask Claude Code to review the issue against your checklist and run the tests."],
]
const step = ref(0)
</script>

<template>
  <section id="how-it-works" class="walk">
    <h2>From ChatGPT to Claude Code</h2>
    <p>Two clicks could place two orders. Turn that bug into a check for every code review.</p>
    <div class="steps">
      <button v-for="([name], i) in steps" :key="name" :aria-pressed="step === i" @click="step = i">{{ name }}</button>
    </div>
    <div class="scene" :class="{ night: step === 2 }" aria-live="polite">
      <article :key="step">
        <div>
          <small>0{{ step + 1 }} / 03</small>
          <h3>{{ steps[step]![1] }}</h3>
          <p>{{ steps[step]![2] }}</p>
        </div>
        <div v-if="step === 0" class="sample">
          <img width="26" src="/horizon/chatgpt.svg" alt="">
          <p class="prompt">Turn this checkout review into a checklist I can reuse.</p>
          <b>Checkout review</b>
          <p>✓ Two clicks create one order.<br>✓ A retry never charges twice.</p>
        </div>
        <div v-else-if="step === 1" class="sample">
          <b>Everyplace / Work</b>
          <p class="entry">Skills <strong>Checkout review</strong></p>
          <p class="entry">Instructions <code>pnpm test</code></p>
          <p class="entry">Connections <strong>Linear</strong></p>
        </div>
        <div v-else class="sample terminal">
          <img width="26" src="/horizon/claude.svg" alt="">
          <code>› Review SHOP-42 using my checkout checklist.</code>
          <p>✓ Read SHOP-42 in Linear<br>✓ Applied Checkout review<br>✓ Ran pnpm test</p>
          <b>Missing test for a second click.</b>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.walk { scroll-margin-top: 40px; }
.walk > p,article,small,.sample,.prompt { transition: background-color var(--fade),color var(--text-fade); }
.sample:not(.terminal) img { filter: var(--mono); }
.walk > p { max-width: 46ch; margin: 22px auto 28px; color: var(--muted); text-wrap: balance; }
.steps { display: inline-flex; color: #1d1b19; background: var(--honey); padding: 4px; border-radius: 30px; }
.steps button { padding: 9px 18px; border-radius: 24px; font-size: 15px; font-weight: 550; }
.steps button[aria-pressed=true] { background: white; }
.scene { padding: clamp(24px,5vw,80px); border-radius: 20px; margin-top: 40px; background: var(--scene) center / cover; }
.scene.night { background-image: url('/horizon/lake.webp'); }
article { background: var(--surface); border-radius: 14px; display: grid; align-items: center; grid-template-columns: 39% 55%; gap: 6%; padding: 5%; text-align: left; }
small { font: 13px monospace; color: var(--accent); }
h3 { font-size: clamp(24px,2.4vw,36px); letter-spacing: -.05em; font-weight: 550; line-height: 1.1; margin: 18px 0; }
.sample { background: var(--paper); padding: 28px; border-radius: 13px; font-size: 15px; min-height: 272px; display: grid; align-content: center; gap: 13px; }
.prompt { background: var(--soft); margin-left: 12%; padding: 12px 18px; border-radius: 18px; }
.entry { display: flex; justify-content: space-between; border-top: 1px solid var(--edge); padding-top: 12px; }
.terminal { background: #202127; color: white; font: 14px/1.65 monospace; }
@media (max-width: 820px) {
  article { grid-template-columns: 1fr; gap: 18px; padding: 22px; }
  .sample { padding: 18px; min-height: 230px; }
  .steps button { padding: 8px 11px; font-size: clamp(11px,3.2vw,14px); }
  .scene { padding: 24px 12px; margin-top: 24px; }
  .entry { flex-direction: column; }
  .sample { font-size: 14px; }
}
</style>
