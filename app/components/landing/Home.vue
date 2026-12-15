<script setup lang="ts">
import { useElementVisibility, useMounted } from "@vueuse/core"
import { computed, ref, shallowRef, useTemplateRef } from "vue"
import { useClock } from "../../composables/useClock"
import Sky from "./Sky.vue"
import Walkthrough from "./Walkthrough.vue"

const mounted = useMounted()
const now = useClock(60_000)
const choice = ref<boolean>()
const night = computed(() => {
  const hour = now.value.getHours()
  return choice.value ?? (mounted.value && (hour < 7 || hour >= 17))
})
const routesEntered = useElementVisibility(useTemplateRef<HTMLDivElement>("routes"), { once: true })
const workspaces = [
  { name: "Work", skill: "Review a PR", instruction: "Run tests first", connection: "GitHub", access: "Read only" },
  { name: "Personal", skill: "Plan a trip", instruction: "Use kilometers", connection: "Calendar", access: "Read and publish" },
] as const
const workspace = shallowRef<(typeof workspaces)[number]>(workspaces[0])
const sources = [
  "M310 0C310 24 478 12 478 100", "M690 0C690 24 522 12 522 100",
  "M130 50C130 85 420 72 440 100", "M870 50C870 85 580 72 560 100",
]
const agents = [
  ["Claude Code", "claude.svg", "M500 0C412 50 100 8 100 100"],
  ["Codex", "codex.webp", "M500 0C457 60 300 43 300 100"],
  ["ChatGPT", "chatgpt.svg", "M500 0V100"],
  ["Copilot", "copilot.png", "M500 0C538 57 700 31 700 100"],
  ["Other agents", "mcp.svg", "M500 0C622 39 900 14 900 100"],
]
function pulseTiming() {
  const duration = 2.8 + Math.random() * 1.8
  return { animationDuration: duration + "s", animationDelay: Math.random() * 0.3 + "s" }
}
const pulses = computed(() => routesEntered.value
  ? { incoming: sources.map(pulseTiming), outgoing: agents.map(pulseTiming) }
  : null)
const problems = [
  ["journals.webp", "Same rules, different tools", "You tell every agent how to write in your voice."],
  ["watch.webp", "Skills fall out of sync", "You update a skill on your laptop. Your desktop still has the old one."],
  ["puzzle.webp", "Connecting apps twice", "You set up Notion in ChatGPT, then again in Claude Code."],
  ["signpost.webp", "No shared source for team skills", "You can send a skill to your team, but edits don’t sync."],
]
const features = [
  ["Skills", "Save how you write a weekly update so each agent can follow the same steps."],
  ["Instructions", "Set your tone and preferred format once for the agents you use."],
  ["Connections", "Save app addresses once. Sync them to linked projects and sign in to each app yourself."],
  ["Agent settings", "Choose whether agents can read your skills or publish changes too. Access starts off."],
]
const questions = [
  ["What syncs automatically?", "Turn on automatic sync on each paired computer to get published changes. Offline machines catch up when they reconnect. Web chats don’t refresh automatically."],
  ["What can my agents see?", "Every agent you authorize through the Everyplace connector can read published skills, instructions and connection names in every workspace you enable, including workspaces you enable later. Copilot sees only what you paste."],
  ["Can agents edit my skills?", "Access starts off. Choose Read only or allow Read and publish. Published edits can reach all paired computers."],
  ["Do I still sign in to each app?", "Yes. Everyplace syncs connection details. You still decide which apps each agent can access."],
  ["What does Google sign-in share?", "Everyplace uses your Google profile and email address to sign you in. You can separately let an agent list your Gmail labels or calendars without giving it access to messages or events."],
  ["How can my team use one source for a skill?", "Create an organization, invite teammates and publish a skill. Each member chooses a version and which computers receive it."],
  ["What if a teammate updates a skill on GitHub?", "GitHub import and refresh only work with public repositories. Open the imported skill’s Source tab to review what changed, then decide when to publish the update to your paired computers."],
]

useHead({
  title: "Everyplace · One setup. Any agent.",
  meta: [{ name: "description", content: "Keep skills, instructions and app connections in sync across AI agents and computers." }],
  link: [{ rel: "preload", as: "font", type: "font/woff2", href: "/horizon/fraunces.woff2", crossorigin: "anonymous" }],
})
</script>

<template>
  <main class="landing" :class="night ? 'dark' : 'light'">
    <div class="hero">
      <Sky :night="night" />
      <header>
        <b class="brand"><span class="everyplace-mark" />Everyplace</b>
        <nav>
          <a href="#how-it-works">How it works</a>
          <a href="/docs">Docs</a>
          <button type="button" :aria-label="night ? 'Switch to light mode' : 'Switch to dark mode'" @click="choice = !night">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path v-if="night" d="M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"/>
              <path v-else d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z"/>
            </svg>
          </button>
        </nav>
      </header>
      <div class="intro">
        <h1>One setup. <br>Any agent.</h1>
        <p>Keep skills, instructions and app connections in sync across agents and computers.</p>
        <a class="pill" href="/dashboard">Open dashboard <span aria-hidden="true">↗</span></a>
      </div>
    </div>

    <div class="wrap">
      <div ref="routes" class="routes">
        <div class="sources">
          <svg class="branches" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
            <g v-for="(route, index) in sources" :key="route">
              <path :d="route" vector-effect="non-scaling-stroke" />
              <path v-if="pulses" class="pulse" :d="route" pathLength="100" :style="pulses.incoming[index]" />
            </g>
          </svg>
          <ul :aria-label="workspace.name + ' workspace example'" aria-live="polite" aria-atomic="true">
            <li>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 22H6a3 3 0 0 1-3-3V5a3 3 0 0 1 3-3h14v16H6a2 2 0 0 0 0 4M18 18v4M8 7h7m-7 4h4" /></svg>
              <span>Skills<small>{{ workspace.skill }}</small></span>
            </li>
            <li>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H5v20h14V7zm0 0v6h5M9 12h6m-6 4h4" /></svg>
              <span>Instructions<small>{{ workspace.instruction }}</small></span>
            </li>
            <li>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5a2.5 2.5 0 1 1 5 0h4a1 1 0 0 1 1 1v4a2.5 2.5 0 1 1 0 5v4a1 1 0 0 1-1 1h-4a2.5 2.5 0 1 0-5 0H5a1 1 0 0 1-1-1v-4a2.5 2.5 0 1 0 0-5V6a1 1 0 0 1 1-1z" /></svg>
              <span>Connections<small>{{ workspace.connection }}</small></span>
            </li>
            <li>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h3m5 0h10M3 17h10m5 0h3"/><circle cx="8.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/></svg>
              <span>Agent settings<small>{{ workspace.access }}</small></span>
            </li>
          </ul>
        </div>
        <svg aria-hidden="true" viewBox="0 0 1000 100" preserveAspectRatio="none">
          <g v-for="([name, , route], index) in agents" :key="name">
            <path :d="route" vector-effect="non-scaling-stroke" />
            <path v-if="pulses" class="pulse" :d="route" pathLength="100" :style="pulses.outgoing[index]" />
          </g>
        </svg>
        <div class="workspace" role="group" aria-label="Example workspace">
          <span class="coin" aria-hidden="true"><i class="everyplace-mark" /></span>
          <span class="workspace-label">Example workspace</span>
          <button v-for="example in workspaces" :key="example.name" type="button"
            :aria-pressed="workspace === example" @click="workspace = example">
            {{ example.name }}
          </button>
        </div>
        <ul class="agents" aria-label="Agents and clients for your Everyplace setup">
          <li v-for="[name, icon] in agents" :key="name"><img :src="'/horizon/' + icon" :class="{ mono: name === 'ChatGPT' || name === 'Other agents' }" alt="" width="26" height="26">{{ name }}</li>
        </ul>
      </div>
      <section class="problems">
        <h2>What breaks when you switch agents</h2>
        <div class="cards">
          <article v-for="[icon, title, text] in problems" :key="title">
            <img :src="'/horizon/' + icon" alt="" loading="lazy" width="112" height="112">
            <div><h3>{{ title }}</h3><p>{{ text }}</p></div>
          </article>
        </div>
      </section>
      <Walkthrough />
      <section class="features">
        <img src="/horizon/kit.webp" alt="" width="1080" height="720" loading="lazy">
        <div>
          <h2>What goes with you</h2>
          <article v-for="[title, text] in features" :key="title"><h3>{{ title }}</h3><p>{{ text }}</p></article>
        </div>
      </section>
      <section class="faq">
        <h2>Questions before you start</h2>
        <div>
          <details v-for="[question, answer] in questions" :key="question">
            <summary>{{ question }}</summary><p>{{ answer }}</p>
          </details>
        </div>
      </section>
    </div>
    <footer>
      <div><a href="/docs" class="pill">Read the setup guide <span aria-hidden="true">→</span></a></div>
      <nav>
        <b class="brand"><span class="everyplace-mark" />Everyplace</b>
        <a href="/docs">Docs</a><a href="/privacy">Privacy policy</a><a href="/terms">Terms</a><a href="/dashboard">Dashboard ↗</a>
      </nav>
    </footer>
  </main>
</template>

<style scoped>
@font-face { font-family: Horizon; src: url('/horizon/fraunces.woff2') format('woff2'); font-weight: 100 900; font-display: swap; }
.landing { color: var(--ink); background: var(--canvas); }
.landing.dark { --mono: invert(1); }
header,.wrap,footer { width: min(100% - 40px, 72rem); margin: auto; }
.hero { position: relative; isolation: isolate; text-align: center; color: white; padding-bottom: 280px; }
.hero .everyplace-mark { background: currentColor; }
.hero :focus-visible { outline-color: white; }
.intro { margin: clamp(40px, 5vw, 88px) auto 0; padding: 0 20px; }
header,nav,.brand,.pill,.workspace,.sources li { display: flex; align-items: center; }
header { justify-content: space-between; padding-top: 24px; }
.brand { gap: 8px; font-size: var(--text-xl); letter-spacing: -.04em; }
.brand .everyplace-mark { width: 24px; height: 24px; }
nav { gap: 24px; font-size: var(--text-sm); font-weight: 500; }
nav button { display: grid; place-items: center; width: 44px; height: 44px; margin: -7px -12px -7px 0; border-radius: 50%; }
nav button:hover { background: #ffffff24; }
footer nav a:hover,summary:hover { color: var(--accent-ink); }
nav a:hover,summary:hover { text-decoration: underline; text-underline-offset: 4px; }
h1,h2,.walk :deep(h2) { font-family: Horizon, serif; font-weight: 500; line-height: 1.1; letter-spacing: -.04em; }
h1 { font-size: var(--text-7xl); line-height: 1; }
h2,.walk :deep(h2) { font-size: var(--text-4xl); }
h3 { font-weight: 600; font-size: var(--text-lg); letter-spacing: -.02em; }
p { color: var(--quiet); margin-top: 8px; }
.intro p { color: inherit; margin: 20px auto 24px; font-size: var(--text-lg); max-width: 44ch; text-wrap: balance; }
.intro .pill { background: white; color: #172b26; }
.intro .pill:hover { background: #e8eeeb; }
.pill { display: inline-flex; gap: 12px; padding: 12px 20px; font-weight: 550; border-radius: 999px; background: var(--ink); color: var(--canvas); }
.pill:hover { background: var(--accent-ink); }
.wrap { text-align: center; }
.routes { --height: 176px; position: relative; max-width: 56rem; margin: calc(-1 * var(--height)) auto 0; }
.sources { height: var(--height); position: relative; }
.branches,.routes > svg { width: 100%; height: 100%; stroke: var(--quiet); fill: none; }
.routes > svg { height: 80px; }
.branches { stroke: var(--ink); filter: drop-shadow(0 1px 1px var(--canvas)); }
.sources li { position: absolute; translate: -50% -50%; gap: 8px; padding: 8px 12px; font-weight: 500; font-size: var(--text-sm); text-align: left; color: white; background: #101f2eed; border: 1px solid #ffffff52; border-radius: 12px; white-space: nowrap; }
.sources small { display: block; font-size: var(--text-xs); color: #d3e1ee; }
.sources svg:not(.branches) { width: 16px; height: 16px; stroke: #ffba91; stroke-width: 2; stroke-linejoin: round; fill: none; }
.sources li:nth-child(1) { left: 31%; top: 0; }
.sources li:nth-child(2) { left: 69%; top: 0; }
.sources li:nth-child(3) { left: 13%; top: 50%; }
.sources li:nth-child(4) { left: 87%; top: 50%; }
.workspace { position: absolute; width: max-content; left: 50%; top: var(--height); translate: -50% -50%; padding: 4px; gap: 4px; font-size: var(--text-sm); font-weight: 500; white-space: nowrap; background: var(--surface); border-radius: 999px; }
.workspace-label { color: var(--quiet); margin: 0 12px 0 4px; }
.workspace button { min-height: 44px; padding: 0 16px; border-radius: 999px; }
.workspace button:hover { color: var(--accent-ink); }
.workspace button[aria-pressed="true"] { background: var(--ink); color: var(--canvas); }
.coin { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; background: var(--ink); }
.coin i { width: 24px; height: 24px; background: var(--canvas); }
.pulse { display: none; }
@media (prefers-reduced-motion: no-preference) {
  .pulse { display: block; vector-effect: non-scaling-stroke; stroke: var(--accent-ink); stroke-width: 3; stroke-linecap: round; stroke-dasharray: 5 110; animation: travel ease-in-out both; }
  .coin { transition: transform .6s; }
  .dark .coin { transform: rotateY(360deg); }
}
@keyframes travel { from { stroke-dashoffset: 5; } to { stroke-dashoffset: -105; } }
.agents { display: grid; grid-template-columns: repeat(5,1fr); font-size: var(--text-sm); font-weight: 500; }
.agents img { margin: 12px auto 8px; }
.agents .mono { filter: var(--mono, none); }
.wrap > section,footer { margin-top: 96px; }
.cards { display: grid; grid-template-columns: repeat(2,1fr); gap: 32px 48px; margin: 40px auto 0; max-width: 64rem; }
.cards article { display: flex; align-items: center; gap: 20px; text-align: left; }
.features,.faq { display: grid; grid-template-columns: repeat(2,1fr); text-align: left; gap: 48px; }
.features { align-items: center; }
.features img { border-radius: 16px; }
.features article { margin-top: 20px; }
details { border-bottom: 1px solid var(--surface); padding: 16px 0; }
details:first-child { padding-top: 0; }
summary { cursor: pointer; font-weight: 550; }
footer > div { display: grid; place-items: center; height: 240px; border-radius: 16px; background: url('/horizon/valley.webp') center 77% / cover; }
footer nav { padding: 32px 0; }
footer b { margin-right: auto; }
@media (max-width: 60rem) {
  h1 { font-size: var(--text-5xl); }
  h2,.walk :deep(h2) { font-size: var(--text-3xl); }
  .intro p { font-size: var(--text-base); margin: 16px auto; }
  .cards,.features,.faq { gap: 24px; }
  .cards img { width: 80px; }
}
@media (max-width: 46rem) {
  .cards,.features,.faq { grid-template-columns: 1fr; }
  .hero { padding-bottom: 256px; }
  header { padding: 16px 0 8px; }
  .intro p { margin: 12px auto 16px; max-width: 40ch; }
  .brand { font-size: var(--text-lg); }
  nav { gap: 12px; }
  .sources li { font-size: var(--text-xs); gap: 4px; padding: 8px; }
  .sources li:nth-child(3) { left: 0; translate: 0 -50%; }
  .sources li:nth-child(4) { left: auto; right: 0; translate: 0 -50%; }
  .workspace { font-size: var(--text-xs); }
  .workspace-label { max-width: 10ch; white-space: normal; line-height: 1.2; margin: 0 4px; }
  .workspace button { padding: 0 10px; }
  .routes > svg { height: 56px; }
  .agents { font-size: var(--text-xs); }
  .agents img { margin: 8px auto 4px; width: 24px; height: 24px; }
  .wrap > section,footer { margin-top: 64px; }
  .cards { margin-top: 24px; }
  .cards article { gap: 12px; }
  footer nav { flex-wrap: wrap; column-gap: 8px; }
  footer b { flex-basis: 100%; }
  footer > div { height: 160px; }
}
@media (max-width: 23rem) {
  .sources svg:not(.branches) { display: none; }
}
@media (max-width: 22rem) {
  header .everyplace-mark { display: none; }
}
</style>
