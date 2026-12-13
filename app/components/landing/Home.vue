<script setup lang="ts">
import { ref } from "vue"
import Sky from "./Sky.vue"
import Preview from "./Preview.vue"
import Walkthrough from "./Walkthrough.vue"

const personal = ref(false)
const agents = [
  ["Claude Code", "claude.svg"], ["Codex", "codex.webp"], ["ChatGPT", "chatgpt.svg"],
  ["Copilot", "copilot.png"], ["MCP clients", "mcp.svg"],
]
const problems = [
  ["Same rules, different tools", "You symlink skills into Claude Code and Codex, then paste the same rules into chat."],
  ["Skills fall out of sync", "You update a skill on your laptop. Your desktop still runs the old copy."],
  ["Setting up MCP again", "You dig through config files to find each server address and add it to another agent."],
]
const features = [
  ["Bring your own skills", "Write in Markdown or import a SKILL.md from GitHub, npm, a file or a website."],
  ["Work and Personal", "Each workspace has its own skills, agent permissions and paired computers."],
  ["Which computer is up to date?", "Open Computers to see which revision each machine has applied."],
  ["Project settings", "Link AGENTS.md, CLAUDE.md and MCP addresses to a trusted project. Existing settings take precedence."],
]
const questions = [
  ["What syncs automatically?", "Run everyplace sync --watch on each paired computer to fetch published changes. Offline machines catch up when they reconnect. Web chats don’t refresh automatically."],
  ["What can my agents see?", "Copilot sees only what you paste. With permission, Claude, ChatGPT and other MCP clients can read published skills, instructions and app names in every workspace you enable, including ones you enable later."],
  ["Can agents edit my skills?", "Access starts off. Choose Read only or allow Read and publish. Published edits can reach all paired computers."],
  ["Do I still sign in to each app?", "Yes. Everyplace syncs MCP addresses. Each agent needs its own sign-in and permissions for each app."],
  ["Can I share a workspace?", "Each workspace belongs to one account. Direct skill sharing with coworkers is planned."],
]

useHead({
  title: "Everyplace · One setup. Any agent.",
  meta: [{ name: "description", content: "Keep skills, instructions and app connections in sync across AI agents and computers." }],
  link: [{ rel: "preload", as: "font", type: "font/woff2", href: "/horizon/fraunces.woff2", crossorigin: "anonymous" }],
})
</script>

<template>
  <main class="landing" :class="{ personal }">
    <div class="hero">
      <Sky :night="personal" />
      <header>
        <b class="brand"><span class="everyplace-mark" />Everyplace</b>
        <nav><a href="/docs">Docs</a><a href="/dashboard" class="pill">Dashboard ↗</a></nav>
      </header>
      <div class="intro">
        <h1>One setup. <br>Any agent.</h1>
        <p>Keep your skills, instructions and app connections in one place, even when you switch agents or computers.</p>
        <a class="pill" href="#how-it-works">See how it works <span aria-hidden="true">↓</span></a>
      </div>
      <Preview v-model="personal" />
    </div>

    <div class="wrap">
      <div class="routes" aria-hidden="true">
        <svg viewBox="0 0 1000 100" preserveAspectRatio="none">
          <path d="M500 14C420 60 100 8 100 97M500 14C450 69 300 48 300 97M500 14V97M500 14C545 58 700 40 700 97M500 14C610 47 900 14 900 97"/>
        </svg>
        <span class="everyplace-mark" />
      </div>
      <ul class="agents">
        <li v-for="[name, icon] in agents" :key="name"><img :src="'/horizon/' + icon" alt="" width="26" height="26">{{ name }}</li>
      </ul>
      <section class="problems">
        <h2>What breaks when you switch agents</h2>
        <div class="cards">
          <article v-for="([title, text], i) in problems" :key="title">
            <code>0{{ i + 1 }}</code><h3>{{ title }}</h3><p>{{ text }}</p>
          </article>
        </div>
      </section>
      <section class="sharing">
        <img src="/horizon/hikers.webp" alt="" loading="lazy" width="800" height="1000">
        <div>
          <small>Planned</small>
          <h2>Share skills with your team</h2>
          <p>A coworker improves the checkout review skill. We’re working on a way to share it directly so nobody has to hunt through Slack for the latest copy.</p>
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
      <nav><b class="brand"><span class="everyplace-mark" />Everyplace</b><a href="/docs">Docs</a><a href="/dashboard">Dashboard ↗</a></nav>
    </footer>
  </main>
</template>

<style scoped>
@font-face { font-family: Horizon; src: url('/horizon/fraunces.woff2') format('woff2'); font-weight: 100 900; font-display: swap; }
@font-face { font-family: Meadow; src: url('/horizon/dm-sans.woff2') format('woff2'); font-weight: 100 900; font-display: swap; }
.landing {
  --sand: #fff2df;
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
.landing :deep(:focus-visible) { outline: 3px solid #995021; outline-offset: 3px; }
.hero { position: relative; isolation: isolate; text-align: center; padding-bottom: 48px; }
.hero::after { content: ''; pointer-events: none; position: absolute; inset: auto 0 0; height: 150px; background: linear-gradient(transparent,var(--sand) 94%); }
header,nav,.brand,.pill,.agents li { display: flex; align-items: center; }
header { width: min(91%,1420px); margin: auto; padding: 24px 0; justify-content: space-between; }
.brand { font-weight: 670; font-size: 23px; letter-spacing: -.06em; gap: 8px; }
.brand .everyplace-mark,.routes .everyplace-mark { display: block; width: 1.15em; height: 1.15em; background: currentColor; }
header,.intro { color: white; text-shadow: 0 1px 5px #00356445; }
header::before { content: ''; position: absolute; inset: 0 0 auto; height: 52%; background: linear-gradient(#11345c42,#153f6c38 68%,transparent); z-index: -1; }
nav { font-size: 15px; font-weight: 550; gap: 28px; }
nav a:not(.pill):hover { text-decoration: underline; text-underline-offset: 4px; }
.pill { display: inline-flex; gap: 14px; padding: 13px 22px; background: white; color: var(--ink); text-shadow: none; border-radius: 40px; font-weight: 600; font-size: 15px; transition: transform .22s; }
.pill:hover { transform: translateY(-2px); }
nav .pill { font-size: 14px; padding: 10px 18px; }
.intro { margin: clamp(20px,2.4vw,48px) auto 0; }
h1,h2,.landing :deep(.walk h2) { font-family: Horizon,Georgia,serif; font-weight: 400; line-height: .99; letter-spacing: -.068em; text-wrap: balance; }
h1 { font-size: clamp(72px,6.6vw,112px); line-height: .91; }
.intro p { width: min(465px,80%); margin: 22px auto 24px; font-size: clamp(16px,1.3vw,20px); line-height: 1.42; font-weight: 500; text-wrap: balance; text-shadow: 0 1px 6px #00376790; }
.wrap { width: min(86%,1100px); margin: auto; text-align: center; }
.routes { width: 100%; position: relative; margin: -20px 0 10px; }
.routes svg { width: 100%; height: clamp(62px,7vw,100px); fill: none; stroke: #b49b78; stroke-width: 1.2; }
.routes::after { content: ''; position: absolute; width: 50px; height: 44px; left: 50%; top: 0; translate: -50% -23%; border-radius: 50%; background: var(--sand); }
.routes .everyplace-mark { z-index: 1; position: absolute; top: 0; left: 50%; translate: -50% -23%; width: 44px; height: 44px; }
.agents,.cards { display: grid; grid-template-columns: repeat(5,1fr); }
.agents li { justify-content: center; gap: 9px; font-size: 17px; font-weight: 600; letter-spacing: -.04em; }
.agents img { height: 26px; object-fit: contain; }
.wrap > section { margin-top: var(--gutter); }
h2,.landing :deep(.walk h2) { font-size: clamp(43px,4.7vw,74px); }
.problems h2 { max-width: 17ch; margin: auto; }
.cards { gap: 12px; grid-template-columns: repeat(3,minmax(0,1fr)); margin-top: 46px; }
.cards article,.sharing { border-radius: 16px; background: white; }
.cards article { text-align: left; padding: clamp(20px,2.1vw,36px); }
.cards code { font-size: 13px; color: #966339; display: block; margin-bottom: 38px; }
h3 { font-weight: 600; font-size: 21px; line-height: 1.18; letter-spacing: -.044em; text-wrap: balance; }
.wrap p { color: #565047; text-wrap: pretty; margin-top: 12px; line-height: 1.55; }
.sharing { display: grid; grid-template-columns: 39% 61%; align-items: center; padding: 18px; }
.sharing img { border-radius: 9px; width: 100%; }
.sharing > div { padding: 32px 9%; }
.sharing small { text-transform: uppercase; letter-spacing: .12em; font-size: 12px; }
.sharing h2 { margin: 22px auto; }
.sharing p { max-width: 38ch; margin: auto; text-wrap: balance; }
.folder { width: 260px; position: relative; height: 220px; margin: 64px auto 0; }
.folder span { position: absolute; top: 12%; left: 26%; width: 48%; height: 63%; padding: 16px; font: 12px monospace; background: white; border-radius: 6px; box-shadow: 0 4px 26px #6b481624; }
.folder span::after { content: ''; display: block; height: 42px; margin-top: 14px; background: repeating-linear-gradient(#ede9e0 0 4px,transparent 4px 10px); }
.folder span:first-child { transform: translate(-78%,10%) rotate(-12deg); }
.folder span:last-of-type { transform: translate(78%,10%) rotate(12deg); }
.folder b { position: absolute; inset: 46% 0 0; background: var(--ink); color: var(--honey); justify-content: center; border-radius: 6px 16px 16px 16px; }
.folder b::before { content: ''; position: absolute; background: inherit; top: -12px; left: 0; width: 40%; height: 16px; border-radius: 14px 28px 0 0; }
.features .cards { grid-template-columns: repeat(2,1fr); }
.faq { text-align: left; display: grid; grid-template-columns: 36% 56%; gap: 8%; margin-bottom: var(--gutter); }
details { border-top: 1px solid var(--edge); }
details:last-child { border-bottom: 1px solid var(--edge); }
summary { display: flex; justify-content: space-between; align-items: center; gap: 15px; padding: 22px 0; cursor: pointer; font-size: 18px; font-weight: 570; }
summary::after { content: '+'; }
details[open] summary::after { content: '−'; }
.faq p { margin: 0 0 20px; }
footer { background: var(--ink); color: var(--sand); }
footer > div { display: grid; place-items: center; height: clamp(360px,39vw,680px); background: url('/horizon/valley.webp') center 77% / cover; }
footer .pill { background: var(--honey); font-size: clamp(19px,2.3vw,36px); letter-spacing: -.05em; padding: .8em 1.35em; box-shadow: 0 6px 30px #4c280536; }
footer nav { width: 88%; margin: auto; padding: 38px 0; }
footer b { margin-right: auto; }
@media(max-width: 900px) {
  .wrap { width: 90%; }
  .agents li { font-size: 14px; gap: 6px; }
  .sharing > div { padding: 24px 5%; }
  .sharing img { object-fit: cover; height: 100%; }
  .intro p { width: 56%; }
  .faq { grid-template-columns: 1fr; gap: 38px; }
}
@media(max-width: 700px) {
  .hero { padding-bottom: 32px; }
  .hero::after { height: 85px; }
  header { padding: 16px 0; }
  .brand { font-size: 18px; gap: 5px; }
  nav { gap: 12px; font-size: 13px; }
  nav .pill { font-size: 12px; padding: 9px 12px; }
  h1 { font-size: clamp(46px,14vw,76px); }
  .intro { margin-top: 36px; }
  .intro p { width: min(86%,380px); margin: 18px auto 22px; font-size: 16px; }
  .routes { margin-top: -6px; }
  .routes::after,.routes .everyplace-mark { width: 32px; height: 32px; }
  .agents li { flex-direction: column; font-size: clamp(10px,2.6vw,13px); line-height: 1.12; justify-content: start; }
  .agents img { height: 22px; }
  .cards,.features .cards,.sharing { grid-template-columns: 1fr; }
  .cards { margin-top: 30px; }
  .cards code { margin-bottom: 16px; }
  .sharing { padding: 12px; }
  .sharing img { height: 280px; object-position: center 70%; }
  .sharing > div { padding: 27px 12px; }
  .sharing h2 { margin: 12px 0 18px; }
  .folder { scale: .8; margin-top: 20px; }
  .features .cards { margin-top: 10px; }
  h2,.landing :deep(.walk h2) { font-size: clamp(36px,9vw,48px); }
  footer nav { flex-wrap: wrap; }
}
</style>
