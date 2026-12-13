<script setup lang="ts">
import { useElementVisibility, useMounted } from "@vueuse/core"
import { computed, ref, useTemplateRef } from "vue"
import { useClock } from "../../composables/useClock"
import ProblemArt from "./ProblemArt.vue"
import Sky from "./Sky.vue"
import Walkthrough from "./Walkthrough.vue"

const mounted = useMounted()
const now = useClock(60_000)
const choice = ref<boolean>()
const personal = computed(() => {
  const hour = now.value.getHours()
  return choice.value ?? (mounted.value && (hour < 7 || hour >= 19))
})
const routesEntered = useElementVisibility(useTemplateRef<HTMLDivElement>("routes"), { once: true })
const sources = [
  "M310 0C310 52 500 44 500 100", "M690 0C690 58 500 38 500 100",
  "M130 42C130 85 436 72 500 100", "M870 42C870 89 580 66 500 100",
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
  ["Same rules, different tools", "You write instructions for Claude Code, copy them into Codex, then paste them into chat."],
  ["Skills fall out of sync", "You update a skill on your laptop. Your desktop still runs the old copy."],
  ["Setting up connections again", "You already connected Notion and Slack to one agent. Now you have to find the same settings for the next one."],
  ["No shared source for team skills", "Send a skill in Slack and everyone gets a copy. Where do you edit it so the whole team stays in sync?"],
]
const features = [
  ["Bring your own skills", "Write in Markdown or import a SKILL.md from a public GitHub repository, npm, a file or a website."],
  ["Work and Personal", "Each workspace has its own skills, agent permissions and paired computers."],
  ["Which computer is up to date?", "Open Computers to see which revision each machine has applied."],
  ["Connections", "Save the addresses for apps like Notion and Linear once. Sync them to linked projects and sign in to each app separately."],
]
const questions = [
  ["What syncs automatically?", "Run everyplace sync --watch on each paired computer to fetch published changes. Offline machines catch up when they reconnect. Web chats don’t refresh automatically."],
  ["What can my agents see?", "Every agent you authorize through the Everyplace connector can read published skills, instructions and connection names in every workspace you enable, including workspaces you enable later. Copilot sees only what you paste."],
  ["Can agents edit my skills?", "Access starts off. Choose Read only or allow Read and publish. Published edits can reach all paired computers."],
  ["Do I still sign in to each app?", "Yes. Everyplace syncs connection details. You still decide which apps each agent can access."],
  ["How can my team use one source for a skill?", "Publish a skill once and invite your teammates. Each person can follow updates or keep a specific version on their computers."],
  ["What if a teammate updates a skill on GitHub?", "GitHub import and refresh only work with public repositories. Open the imported skill’s Source tab to review what changed, then decide when to publish the update to your paired computers."],
]

useHead({
  title: "Everyplace · One setup. Any agent.",
  meta: [{ name: "description", content: "Keep skills, instructions and app connections in sync across AI agents and computers." }],
  link: [{ rel: "preload", as: "font", type: "font/woff2", href: "/horizon/fraunces.woff2", crossorigin: "anonymous" }],
})
</script>

<template>
  <main class="landing" :class="{ personal, manual: choice !== undefined }">
    <div class="hero">
      <Sky :night="personal" />
      <header>
        <b class="brand"><span class="everyplace-mark" />Everyplace</b>
        <nav><a href="#how-it-works">How it works</a><a href="/docs">Docs</a></nav>
      </header>
      <div class="intro">
        <h1>One setup. <br>Any agent.</h1>
        <p>Keep your skills, instructions and connections in one place. Use them across agents and computers.</p>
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
          <ul aria-label="Your Everyplace setup">
            <li>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 22H6a3 3 0 0 1-3-3V5a3 3 0 0 1 3-3h14v16H6a2 2 0 0 0 0 4M18 18v4M8 7h7m-7 4h4" /></svg>
              Skills
            </li>
            <li>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H5v20h14V7zm0 0v6h5M9 12h6m-6 4h4" /></svg>
              Instructions
            </li>
            <li>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5a2.5 2.5 0 1 1 5 0h4a1 1 0 0 1 1 1v4a2.5 2.5 0 1 1 0 5v4a1 1 0 0 1-1 1h-4a2.5 2.5 0 1 0-5 0H5a1 1 0 0 1-1-1v-4a2.5 2.5 0 1 0 0-5V6a1 1 0 0 1 1-1z" /></svg>
              Connections
            </li>
            <li>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h3m5 0h10M3 17h10m5 0h3"/><circle cx="8.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/></svg>
              Agent settings
            </li>
          </ul>
        </div>
        <svg aria-hidden="true" viewBox="0 0 1000 100" preserveAspectRatio="none">
          <g v-for="([name, , route], index) in agents" :key="name">
            <path :d="route" vector-effect="non-scaling-stroke" />
            <path v-if="pulses" class="pulse" :d="route" pathLength="100" :style="pulses.outgoing[index]" />
          </g>
        </svg>
        <button type="button" class="switch"
          :aria-label="personal ? 'Switch to Work workspace' : 'Switch to Personal workspace'" @click="choice = !personal">
          <span :key="`tab-${personal}`" class="tab-slot" aria-hidden="true">
            <span class="switch-tab">
              <span>{{ personal ? "Work" : "Personal" }}</span>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path v-if="personal" d="M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"/>
                <path v-else d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z"/>
              </svg>
            </span>
          </span>
          <span :key="`coin-${personal}`" class="toss" aria-hidden="true">
            <span class="coin">
              <i v-for="i in 48" :key="i" class="reed" :style="{ rotate: i * 7.5 + 'deg' }" />
              <span class="face"><i class="everyplace-mark" /></span>
              <span class="face reverse"><i class="everyplace-mark" /></span>
            </span>
          </span>
        </button>
        <ul class="agents" aria-label="Agents and clients for your Everyplace setup">
          <li v-for="[name, icon] in agents" :key="name"><img :src="'/horizon/' + icon" :class="{ mono: name === 'ChatGPT' || name === 'Other agents' }" alt="" width="26" height="26">{{ name }}</li>
        </ul>
      </div>
      <section class="problems">
        <h2>What breaks when you switch agents</h2>
        <div class="cards">
          <article v-for="([title, text], i) in problems" :key="title">
            <ProblemArt :index="i" />
            <h3>{{ title }}</h3><p>{{ text }}</p>
          </article>
        </div>
      </section>
      <Walkthrough />
      <section class="features">
        <h2>What goes with you</h2>
        <div class="folder" aria-hidden="true">
          <span v-for="file in ['SKILL.md', 'AGENTS.md', 'CLAUDE.md']" :key="file">{{ file }}</span>
          <b class="brand"><i class="everyplace-mark" />Everyplace</b>
        </div>
        <div class="cards">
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
        <a href="/docs">Docs</a><a href="/dashboard">Dashboard ↗</a>
      </nav>
    </footer>
  </main>
</template>

<style scoped>
@font-face { font-family: Horizon; src: url('/horizon/fraunces.woff2') format('woff2'); font-weight: 100 900; font-display: swap; }
@font-face { font-family: Meadow; src: url('/horizon/dm-sans.woff2') format('woff2'); font-weight: 100 900; font-display: swap; }
.landing {
  --sand: #fff2df;
  --surface: #fff;
  --muted: #565047;
  --accent: #90582c;
  --paper: #f8f6f1;
  --soft: #ebe6da;
  --fade: 0s;
  --text-fade: 0s;
  --scene: url('/horizon/hikers.webp');
  --mono: invert(0);
  --ink: #1d1b19;
  --honey: #ffd08d;
  --edge: #39291524;
  --gutter: clamp(80px,9vw,156px);
  color-scheme: light;
  color: var(--ink);
  background: var(--sand);
  font: 400 16px/1.5 Meadow,sans-serif;
  letter-spacing: -.024em;
  overflow: clip;
}
.landing.personal {
  color-scheme: dark;
  --sand: #0c1529;
  --scene: url('/horizon/lake.webp');
  --mono: invert(1);
  --surface: #16223a;
  --ink: #f4f4f8;
  --muted: #c0cbdf;
  --edge: #c9d4f330;
  --accent: #ffcd91;
  --paper: #0e192c;
  --soft: #223253;
}
@media (prefers-reduced-motion: no-preference) {
  .landing.manual { --fade: 2.2s cubic-bezier(.53,0,.33,1) .65s; --text-fade: .16s ease 1.56s; }
}
.landing:not(.manual) :deep(.sky),.landing:not(.manual) :deep(.sky *) { transition: none; }
.landing,.cards article,details,.wrap p,footer {
  transition: background-color var(--fade),color var(--text-fade),border-color var(--fade);
}
.landing :deep(:focus-visible) { outline: 3px solid var(--accent); outline-offset: 3px; }
.hero { position: relative; isolation: isolate; text-align: center; min-height: clamp(690px,60vw,1050px); padding-bottom: clamp(304px,27vw,400px); }
header,nav,.brand,.pill,.agents li { display: flex; align-items: center; }
header { width: min(91%,1420px); margin: auto; padding: 24px 0; justify-content: space-between; }
.brand { font-weight: 670; font-size: 23px; letter-spacing: -.06em; gap: 8px; }
.brand .everyplace-mark { display: block; width: 1.15em; height: 1.15em; background: currentColor; }
header,.intro { color: white; text-shadow: 0 1px 5px #00356445; }
header::before { content: ''; position: absolute; inset: 0 0 auto; height: 64%; background: linear-gradient(#11345c42,transparent 58%),radial-gradient(ellipse 42% 52% at 50% 66%,#06305a63,transparent); z-index: -1; }
nav { font-size: 15px; font-weight: 550; gap: 28px; }
nav a:not(.pill):hover { text-decoration: underline; text-underline-offset: 4px; }
.pill { display: inline-flex; gap: 14px; padding: 13px 22px; background: white; color: #1d1b19; text-shadow: none; border-radius: 40px; font-weight: 600; font-size: 15px; transition: transform .22s; }
.pill:hover { transform: translateY(-2px); }
.intro { margin: clamp(28px,3.8vw,64px) auto 0; }
.intro p { width: min(85%,440px); margin: 18px auto 20px; font-size: clamp(16px,1.3vw,19px); font-weight: 500; line-height: 1.4; text-wrap: balance; text-shadow: 0 1px 5px #00325c99; }
.intro .pill { min-height: 44px; padding: 10px 18px; font-size: 14px; gap: 9px; }
h1,h2,.landing :deep(.walk h2) { font-family: Horizon,Georgia,serif; font-weight: 400; line-height: .99; letter-spacing: -.068em; text-wrap: balance; }
h1 { font-size: clamp(64px,6vw,98px); line-height: .91; }
.wrap { width: min(86%,1100px); margin: auto; text-align: center; }
.agents,.cards { display: grid; grid-template-columns: repeat(5,1fr); }
.routes { --source-height: clamp(180px,16vw,270px); --overlap: clamp(64px,7vw,120px); position: relative; margin-top: calc(-1 * var(--overlap)); }
.routes > svg { width: 100%; height: calc(var(--overlap) + clamp(32px,3vw,52px)); fill: none; stroke: var(--accent); stroke-width: 1.4; transition: stroke var(--fade); }
.routes g path:first-child { opacity: .72; }
.sources { position: absolute; bottom: 100%; left: 50%; translate: -50%; width: min(94%,900px); height: var(--source-height); }
.routes::before { content: ''; position: absolute; inset: auto 0 100%; height: calc(var(--source-height) + 22px); }
.branches { width: 100%; height: 100%; fill: none; stroke: #fff5d8; stroke-width: 1.5; filter: drop-shadow(0 1px 2px #39260d99); }
.sources li { position: absolute; top: 0; left: 31%; width: max-content; translate: -50% -50%; display: flex; align-items: center; gap: 8px; padding: 9px 14px; border-radius: 12px; background: #101f2ed9; color: white; font-size: 15px; font-weight: 550; white-space: nowrap; border: 1px solid #ffffff59; box-shadow: 0 3px 14px #061b3433; backdrop-filter: blur(10px); }
.sources li:nth-child(2) { left: 69%; }
.sources li:nth-child(3) { top: 42%; left: 13%; }
.sources li:nth-child(4) { top: 42%; left: 87%; }
.sources li svg { width: 18px; height: 18px; stroke: var(--honey); fill: none; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.pulse { display: none; }
@media (prefers-reduced-motion: no-preference) {
  .pulse { display: block; stroke: #b3430a; stroke-width: 3.6; stroke-linecap: round; stroke-dasharray: 5 110; animation: travel ease-in-out both; transition: stroke var(--fade); }
  .branches .pulse { stroke: #fff7cf; stroke-width: 2.6; stroke-dasharray: 3 110; }
  .personal .pulse { stroke: #fff3bb; filter: drop-shadow(0 0 3px #ffd08daa); }
}
@keyframes travel {
  from { stroke-dashoffset: 5; opacity: 0; }
  15%,48% { opacity: 1; }
  70%,to { stroke-dashoffset: -101; opacity: 0; }
}
.switch {
  --diameter: clamp(52px,5vw,68px);
  position: absolute; top: 0; left: 50%; translate: -50% -50%;
  width: var(--diameter); height: var(--diameter); border-radius: 50%;
  perspective: 480px; background: transparent; padding: 0;
}
.tab-slot {
  --hide: -100%;
  position: absolute; top: 50%; left: 50%; translate: 0 -50%;
  width: max-content; overflow: hidden; pointer-events: none;
}
.switch-tab {
  display: flex; align-items: center; gap: 5px; height: 44px;
  padding: 0 11px 0 calc(var(--diameter) / 2 + 9px);
  font-size: 13px; font-weight: 600; white-space: nowrap; color: var(--ink);
  position: relative; isolation: isolate;
  pointer-events: auto;
}
.switch-tab::before {
  content: ''; position: absolute; z-index: -1; inset: 8px 0; border-radius: 20px;
  background: var(--sand); opacity: .92;
}
.switch-tab:hover span { text-decoration: underline; text-underline-offset: 3px; }
.personal .tab-slot { --hide: 100%; left: auto; right: 50%; }
.personal .switch-tab { flex-direction: row-reverse; padding: 0 calc(var(--diameter) / 2 + 9px) 0 11px; }
@media (hover: hover) {
  .routes:not(:hover) .switch:not(:focus-visible) .switch-tab {
    pointer-events: none; visibility: hidden; transform: translateX(var(--hide));
  }
}
.toss,.coin,.face { position: absolute; inset: 0; border-radius: inherit; pointer-events: none; }
.toss,.coin { transform-style: preserve-3d; }
.switch::before { content: ''; position: absolute; inset: 0; border-radius: 50%; box-shadow: 0 5px 12px #23170555; }
/* 48 tangent facets close the 7px gap between the two faces. */
.reed {
  position: absolute; inset: 0; margin: auto; width: calc(6.56% + .35px); height: 7px;
  transform: translateY(calc(var(--diameter) / -2)) rotateX(90deg);
  backface-visibility: hidden;
  background: linear-gradient(90deg,#885320,#f5c377 22%,#fff0c3 40%,#ae7435 75%);
}
.personal .coin { transform: rotateY(540deg); }
.face {
  display: grid; place-items: center; background: linear-gradient(140deg,#3b3631,#151412 75%); color: var(--honey);
  backface-visibility: hidden; transform: translateZ(3.5px); border: 1.5px solid var(--honey);
  box-shadow: inset 0 0 0 2px #1d1b19, inset 0 0 0 3px #ffd08d44;
}
.reverse { transform: rotateY(180deg) translateZ(3.5px); background: linear-gradient(145deg,#fff1ce,#f3b564); color: #17233a; box-shadow: inset 0 0 0 2px #ffda9d, inset 0 0 0 3px #80552770; }
.face .everyplace-mark { width: 54%; aspect-ratio: 1; background: linear-gradient(145deg,#fff1bc,#df9e4f); }
.reverse .everyplace-mark { background: #17233a; }
.face::after { content: ''; position: absolute; inset: 0; border-radius: inherit; background: linear-gradient(110deg,transparent 30%,#fff5,transparent 70%) 120% 0 / 300% 100%; }
@media (prefers-reduced-motion: no-preference) {
  .manual .toss { animation: toss 1.45s both; }
  .manual .coin { animation: flip 1.16s .07s cubic-bezier(.36,0,.54,1) both; }
  .landing.manual:not(.personal) .coin { animation-direction: reverse; }
  .manual .face::after { animation: glint .42s .02s 3; }
}
@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  .switch-tab { transition: transform .36s cubic-bezier(.2,.8,.24,1); }
  .routes:not(:hover) .switch:not(:focus-visible) .switch-tab { transition: transform .24s ease-in, visibility 0s .24s; }
  .manual .switch-tab { animation: reveal .36s 1.16s cubic-bezier(.2,.8,.24,1) backwards; }
}
@keyframes reveal { from { transform: translateX(var(--hide)); } }
@keyframes glint { to { background-position: -20% 0; } }
@keyframes flip { from { transform: rotateY(0); } to { transform: rotateY(540deg); } }
@keyframes toss {
  0%,100% { transform: none; }
  7% { transform: translateY(5%) rotateX(12deg); animation-timing-function: ease-out; }
  44% { transform: translate3d(0,-100%,145px) rotateX(-15deg); animation-timing-function: ease-in; }
  84% { transform: translateY(5%) rotateX(6deg); }
  92% { transform: translateY(-6%); }
}
.agents { padding-top: 12px; }
.agents .mono { filter: var(--mono); transition: filter var(--text-fade); }
.agents li { flex-direction: column; gap: 9px; font-size: 16px; font-weight: 600; letter-spacing: -.04em; }
.agents img { height: 26px; object-fit: contain; }
.wrap > section { margin-top: var(--gutter); }
h2,.landing :deep(.walk h2) { font-size: clamp(43px,4.7vw,74px); }
.problems h2 { max-width: 17ch; margin: auto; }
.cards { gap: 14px; grid-template-columns: repeat(2,minmax(0,1fr)); margin-top: 46px; }
.cards article { border-radius: 16px; background: var(--surface); text-align: left; padding: clamp(20px,2.1vw,36px); }
.problems article { display: grid; align-content: center; grid-template-columns: 31% 1fr; column-gap: 6%; }
.problems svg { width: 100%; align-self: center; grid-row: span 2; }
h3 { font-weight: 600; font-size: 21px; line-height: 1.18; letter-spacing: -.044em; text-wrap: balance; }
.wrap p { color: var(--muted); text-wrap: pretty; margin-top: 12px; line-height: 1.55; }
.folder { width: 260px; position: relative; height: 220px; margin: 64px auto 0; }
.folder span { position: absolute; top: 12%; left: 26%; width: 48%; height: 63%; padding: 16px; font: 12px monospace; color: #1d1b19; background: white; border-radius: 6px; box-shadow: 0 4px 26px #6b481624; }
.folder span::after { content: ''; display: block; height: 42px; margin-top: 14px; background: repeating-linear-gradient(#ede9e0 0 4px,transparent 4px 10px); }
.folder span:first-child { transform: translate(-78%,10%) rotate(-12deg); }
.folder span:last-of-type { transform: translate(78%,10%) rotate(12deg); }
.folder b { position: absolute; inset: 46% 0 0; background: #1d1b19; color: var(--honey); justify-content: center; border-radius: 6px 16px 16px 16px; }
.folder b::before { content: ''; position: absolute; background: inherit; top: -12px; left: 0; width: 40%; height: 16px; border-radius: 14px 28px 0 0; }
.faq { text-align: left; display: grid; grid-template-columns: 36% 56%; gap: 8%; margin-bottom: var(--gutter); }
details { border-top: 1px solid var(--edge); }
details:last-child { border-bottom: 1px solid var(--edge); }
summary { display: flex; justify-content: space-between; align-items: center; gap: 15px; padding: 22px 0; cursor: pointer; font-size: 18px; font-weight: 570; }
summary::after { content: '+'; }
details[open] summary::after { content: '−'; }
.faq p { margin: 0 0 20px; }
footer { background: #1d1b19; color: #fff2df; }
.personal footer { background: #091123; color: var(--ink); }
footer > div { position: relative; isolation: isolate; display: grid; place-items: center; height: clamp(360px,39vw,680px); background: url('/horizon/valley.webp') center 77% / cover; }
footer > div::before { content: ''; position: absolute; inset: 0; z-index: -1; background: linear-gradient(#0c1529,#13244d55 45%,#09112399); opacity: 0; transition: opacity var(--fade); }
.personal footer > div::before { opacity: 1; }
footer .pill { background: var(--honey); font-size: clamp(19px,2.3vw,36px); letter-spacing: -.05em; padding: .8em 1.35em; box-shadow: 0 6px 30px #4c280536; }
footer nav { width: 88%; margin: auto; padding: 38px 0; }
footer b { margin-right: auto; }
@media(max-width: 900px) {
  .wrap { width: 90%; }
  .problems article { display: block; }
  .problems svg { width: 132px; margin: 0 auto 15px; }
  .agents li { font-size: 14px; gap: 6px; }
  .faq { grid-template-columns: 1fr; gap: 38px; }
}
@media(max-width: 700px) {
  .hero { min-height: 0; padding-bottom: clamp(292px,58vw,338px); }
  .switch-tab { font-size: 12px; line-height: 1.1; gap: 6px; }
  .intro p { margin: 14px auto 16px; font-size: 15px; }
  header { padding: 16px 0; }
  .brand { font-size: 18px; gap: 5px; }
  nav { gap: 12px; font-size: 13px; }
  h1 { font-size: clamp(44px,13vw,68px); }
  .intro { margin-top: 44px; }
  .routes { --source-height: 150px; }
  .sources { width: 100%; }
  .sources li { font-size: 12px; gap: 5px; padding: 7px 9px; border-radius: 9px; }
  .sources li:nth-child(3) { left: max(13%,54px); }
  .sources li:nth-child(4) { left: min(87%,100% - 60px); }
  .sources li svg { width: 15px; height: 15px; }
  .agents li { font-size: clamp(10px,2.6vw,13px); line-height: 1.12; }
  .agents img { height: 22px; }
  .pulse { stroke-width: 6; }
  .cards { grid-template-columns: 1fr; }
  .cards { margin-top: 30px; }
  .folder { scale: .8; margin-top: 20px; }
  .features .cards { margin-top: 10px; }
  h2,.landing :deep(.walk h2) { font-size: clamp(36px,9vw,48px); }
  footer nav { flex-wrap: wrap; }
}
@media(max-width: 460px) {
  footer b { flex-basis: 100%; }
}
</style>
