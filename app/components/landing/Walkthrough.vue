<script setup lang="ts">
import { ref } from "vue"

const offers = [
  { name: "Free breakfast", email: "Breakfast is on us both mornings.", website: "Breakfast included with every stay" },
  { name: "Late checkout", email: "You can keep your room until 2 pm on Sunday.", website: "Sleep in with free 2 pm checkout" },
] as const
const selected = ref<typeof offers[number]>(offers[0])
</script>

<template>
  <section id="how-it-works" class="walk">
    <h2>From ChatGPT to Claude Code</h2>
    <p>Pick a perk for the hotel. Both agents use the same skill.</p>
    <div class="scene">
      <fieldset>
        <legend><i class="everyplace-mark" />Everyplace</legend>
        <p>Hotel booking skill</p>
        <div class="choices">
          <button v-for="offer in offers" :key="offer.name" type="button" :aria-pressed="selected.name === offer.name" @click="selected = offer">
            {{ offer.name }}
          </button>
        </div>
      </fieldset>
      <div class="previews" aria-live="polite">
        <article>
          <h3><img src="/horizon/chatgpt.svg" alt="" width="22" height="22">ChatGPT <span>Guest email</span></h3>
          <div class="email">
            <strong>Your weekend at Pine Lodge</strong>
            <p>Hi Sam,</p>
            <p>Your room is ready for Friday. <mark :key="selected.name">{{ selected.email }}</mark></p>
            <p>See you soon,<br>Mia at Pine Lodge</p>
          </div>
        </article>
        <article>
          <h3><img src="/horizon/claude.svg" alt="" width="22" height="22">Claude Code <span>Hotel website</span></h3>
          <div class="postcard">
            <svg viewBox="0 0 52 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
              <path d="M2 22 17 4l8 10L35 2l15 20H2Zm16 0 7-8m3-4 5 2 3-4 5 2"/>
            </svg>
            <strong>Pine Lodge</strong>
            <p :key="selected.name">{{ selected.website }}</p>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.walk { scroll-margin-top: 40px; }
.walk > p { margin: 16px auto 34px; color: var(--muted); text-wrap: balance; transition: color var(--text-fade); }
.scene { padding: clamp(24px,4vw,48px); border-radius: 24px; background: linear-gradient(#1b293322,#141a2955),var(--scene) center 30% / cover; }
fieldset,article { background: var(--surface); box-shadow: 0 12px 32px #101c3424; border-radius: 18px; transition: background-color var(--fade); }
fieldset { position: relative; margin: auto; width: fit-content; max-width: 100%; min-width: 0; border: 0; padding: 21px 24px; }
legend,h3,.choices { display: flex; align-items: center; }
legend { float: left; width: 100%; justify-content: center; gap: 6px; font-size: 15px; font-weight: 650; letter-spacing: -.05em; }
.everyplace-mark { width: 20px; height: 20px; background: currentColor; }
fieldset p { clear: both; padding: 6px 0 14px; font-size: 23px; font-weight: 550; letter-spacing: -.05em; }
.choices { border-radius: 24px; background: var(--paper); padding: 4px; gap: 3px; }
button { flex: 1; padding: 10px 18px; border-radius: inherit; font-size: 14px; font-weight: 600; white-space: nowrap; }
button:hover { background: var(--soft); }
button[aria-pressed="true"] { background: var(--ink); color: var(--sand); }
.previews { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 22px; margin-top: 28px; }
article { display: flex; flex-direction: column; padding: 12px; }
h3 { gap: 9px; font-size: 16px; font-weight: 600; padding: 6px 9px 16px; letter-spacing: -.04em; }
article:first-child img { filter: var(--mono); transition: filter var(--text-fade); }
h3 span { margin-left: auto; font-size: 13px; font-weight: 450; color: var(--muted); letter-spacing: -.02em; }
.email,.postcard { flex: 1; border-radius: 10px; padding: clamp(18px,2.1vw,32px); }
.email { text-align: left; font-size: 15px; background: var(--paper); transition: background-color var(--fade); }
.email strong { display: block; padding-bottom: 12px; border-bottom: 1px solid var(--edge); font-size: 17px; font-weight: 600; }
.email p { margin-top: 12px; }
mark { color: inherit; background: color-mix(in srgb,var(--honey) 38%,var(--paper)); box-decoration-break: clone; }
.postcard {
  display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 225px; color: #fff;
  background: linear-gradient(#0b203356,#0b2033a6),url('/horizon/valley.webp') center / cover; text-shadow: 0 1px 5px #14263c80;
}
.postcard svg { width: 46px; }
.postcard strong { font: 400 clamp(38px,4vw,62px)/1.2 Horizon,Georgia,serif; letter-spacing: -.055em; margin: 6px 0; }
.postcard p { font-size: 16px; font-weight: 550; text-wrap: balance; }
@media (prefers-reduced-motion: no-preference) {
  mark,.postcard p { animation: update .45s ease-out; }
  @keyframes update { from { opacity: .3; } }
}
@media (max-width: 800px) {
  .scene { padding: 16px; }
  .previews { grid-template-columns: 1fr; gap: 16px; margin-top: 16px; }
  fieldset { width: 100%; padding: 18px 10px; }
  button { padding: 10px 3px; white-space: normal; font-size: 13px; }
  h3 { flex-wrap: wrap; padding-inline: 3px; }
  .email,.postcard { font-size: 14px; }
}
</style>
