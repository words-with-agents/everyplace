<script setup lang="ts">
import { ref } from "vue"

const useSkill = ref(true)
const instructions = "Write a project update in two bullets. Start with what’s done, then say what’s next. Use plain English."
</script>

<template>
  <section id="how-it-works" class="walk">
    <h2>From ChatGPT to Claude Code</h2>
    <p>Save your ChatGPT prompt as a skill in Everyplace. After it syncs, use it by name in Claude Code.</p>
    <div class="scene">
      <div class="choices" role="group" aria-label="Compare prompts">
        <button type="button" :aria-pressed="!useSkill" @click="useSkill = false">Without Everyplace</button>
        <button type="button" :aria-pressed="useSkill" @click="useSkill = true">With Everyplace</button>
      </div>
      <div class="previews" aria-live="polite">
        <article>
          <h3><img src="/horizon/chatgpt.svg" alt="" width="22" height="22">ChatGPT</h3>
          <p class="prompt">{{ instructions }}</p>
          <div class="saved" :aria-hidden="!useSkill">
            <i class="everyplace-mark" aria-hidden="true" />
            <p>Saved in Everyplace as<strong>Project update</strong></p>
          </div>
          <p class="hint" :aria-hidden="useSkill">You’ll need to copy these instructions into Claude Code.</p>
        </article>
        <article>
          <h3><img src="/horizon/claude.svg" alt="" width="22" height="22">Claude Code</h3>
          <p class="prompt" :aria-hidden="!useSkill">Use <mark>Project update</mark> on today’s changes.</p>
          <p class="prompt" :aria-hidden="useSkill">{{ instructions }} Use today’s changes.</p>
          <ul>
            <li><b>Done</b> Added Google sign-in.</li>
            <li><b>Next</b> Test sign-in on mobile.</li>
          </ul>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.walk { scroll-margin-top: 40px; }
.walk > p { max-width: 57ch; margin: 16px auto 34px; color: var(--muted); text-wrap: balance; transition: color var(--text-fade); }
.scene { padding: clamp(24px,4vw,48px); border-radius: 24px; background: linear-gradient(#1b293322,#141a2955),var(--scene) center 25% / cover; }
.choices,article { background: var(--surface); box-shadow: 0 12px 32px #101c3424; transition: background-color var(--fade); }
.choices,h3,.saved { display: flex; align-items: center; }
.choices { width: fit-content; max-width: 100%; padding: 4px; gap: 3px; margin: auto; border-radius: 30px; }
button { padding: 10px 18px; border-radius: inherit; font-size: 14px; font-weight: 600; }
button:hover { background: var(--soft); }
button[aria-pressed="true"] { background: var(--ink); color: var(--sand); }
.previews { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 22px; margin-top: 28px; }
article { display: grid; align-content: start; align-items: start; padding: clamp(20px,2.4vw,32px); gap: 22px; text-align: left; border-radius: 18px; font-size: 16px; }
h3 { gap: 9px; font-size: 17px; font-weight: 600; letter-spacing: -.04em; }
article:first-child img { filter: var(--mono); transition: filter var(--text-fade); }
.prompt { grid-area: 2 / 1; background: var(--paper); padding: 14px 18px; border-radius: 16px 16px 3px 16px; margin-left: 6%; transition: background-color var(--fade); }
article > [aria-hidden="true"] { visibility: hidden; }
.saved,.hint { grid-area: 3 / 1; font-size: 14px; color: var(--muted); }
.saved { gap: 12px; }
.everyplace-mark { width: 26px; height: 26px; background: var(--ink); }
.saved strong { display: block; font-size: 16px; }
.saved strong,mark { font-weight: 650; color: var(--accent); }
mark { background: none; }
ul { grid-area: 3 / 1; padding-left: 1.15em; list-style: disc; }
li + li { margin-top: 5px; }
b { margin-right: 5px; }
@media (max-width: 800px) {
  .scene { padding: 16px; }
  .previews { grid-template-columns: 1fr; gap: 16px; margin-top: 16px; }
  button { padding: 10px 9px; font-size: 13px; }
  article { gap: 16px; font-size: 15px; }
  .prompt { padding: 12px 14px; margin-left: 0; }
}
</style>
