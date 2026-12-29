<script setup lang="ts">
import { useClipboard, useEventListener, useMounted, useResizeObserver } from "@vueuse/core"
import { computed, onMounted, reactive, ref, useTemplateRef } from "vue"
import { useClock } from "../../composables/useClock"
import { objects, questions, repeats, skills, ways } from "./copy"
import Table, { type Scene } from "./Table.vue"

const mounted = useMounted()
const now = useClock(60_000)
const choice = ref<boolean>()
// The words change colour together with the picture behind them.
const dark = ref<boolean>()
// The page opens on the visitor's own part of the day.
const night = computed(() => {
  const hour = now.value.getHours()
  return choice.value ?? (mounted.value && (hour < 7 || hour >= 18))
})
let audio: AudioContext | undefined
function turn(value: boolean) {
  if (value === night.value) return
  choice.value = value
  // The soft click of a lamp switch.
  audio ??= new AudioContext()
  const tone = audio.createOscillator(), volume = audio.createGain(), at = audio.currentTime
  tone.type = "triangle"
  tone.frequency.setValueAtTime(value ? 1900 : 1300, at)
  tone.frequency.exponentialRampToValueAtTime(180, at + 0.03)
  volume.gain.setValueAtTime(0.05, at)
  volume.gain.exponentialRampToValueAtTime(0.0001, at + 0.05)
  tone.connect(volume).connect(audio.destination)
  tone.start(at)
  tone.stop(at + 0.06)
}

const table = useTemplateRef<InstanceType<typeof Table>>("table")
function prefetchTheme(value: boolean) {
  if (value !== night.value) table.value?.prefetchOpposite()
}

// Sections overlap by one screen, so each stays put while it is read and the table changes underneath.
const names = ["hero", "repeat", "demo", "drawers", "ways", "sheet", "close"] as const
type Name = (typeof names)[number]
interface SectionMetric {
  el: HTMLElement
  name: Name
  top: number
  height: number
}
function isName(value: string | undefined): value is Name {
  return names.some(name => name === value)
}
const main = useTemplateRef<HTMLElement>("main")
const sheetRef = useTemplateRef<HTMLElement>("sheetEl")
const active = ref<Name>("hero")
const step = ref(0)
// How the sheet with the details lies over the table: over all of it, over the header, or past the top of the screen.
const sheet = reactive({ covers: false, header: false, passed: false })
const picked = reactive<{ step?: number, app?: number }>({})
let sheetEl: HTMLElement | null = null
let sectionEls: HTMLElement[] = []
let sheetBox = { top: 0, bottom: 0 }
let sections: SectionMetric[] = []
function measureLayout() {
  if (!main.value) return
  sheetEl ??= sheetRef.value ?? main.value.querySelector<HTMLElement>(".sheet")
  if (!sectionEls.length) sectionEls = [...main.value.querySelectorAll<HTMLElement>("[data-section]")]
  if (sheetEl) {
    const rect = sheetEl.getBoundingClientRect()
    sheetBox = { top: rect.top + scrollY, bottom: rect.bottom + scrollY }
  }
  sections = []
  for (const el of sectionEls) {
    const name = el.dataset.section
    if (!isName(name)) continue
    sections.push({ el, name, top: el.offsetTop, height: el.offsetHeight })
  }
}
function follow() {
  // A frame asked for just before leaving the page still runs.
  if (!main.value) return
  if (!sheetEl && !sections.length) measureLayout()
  const height = innerHeight
  if (sheetEl) {
    const top = sheetBox.top - scrollY
    const bottom = sheetBox.bottom - scrollY
    Object.assign(sheet, { covers: top <= 0 && bottom >= height, header: top < 48 && bottom > 48, passed: top <= 0 })
  }
  let current: SectionMetric | undefined
  for (const section of sections) {
    if (section.top - height * 0.01 <= scrollY) current = section
  }
  if (!current) return
  if (current.name !== active.value) Object.assign(picked, { step: undefined, app: undefined })
  active.value = current.name
  const dwell = Math.max(height * 0.5, current.height - height * 2)
  step.value = Math.max(0, Math.min(2, Math.floor((scrollY - current.top) / dwell * 3)))
}
let queued = false
let layoutDirty = false
function scheduleFollow(recompute = false) {
  if (recompute) layoutDirty = true
  if (queued) return
  queued = true
  requestAnimationFrame(() => {
    queued = false
    if (layoutDirty) {
      layoutDirty = false
      measureLayout()
    }
    follow()
  })
}
useEventListener("scroll", () => scheduleFollow(false), { passive: true })
useEventListener("resize", () => scheduleFollow(true), { passive: true })
let lastSheetHeight = -1
useResizeObserver(sheetRef, ([entry]) => {
  const height = entry?.contentRect.height
  if (height !== undefined && height === lastSheetHeight) return
  if (height !== undefined) lastSheetHeight = height
  scheduleFollow(true)
})
let lastMainHeight = -1
useResizeObserver(main, ([entry]) => {
  const height = entry?.contentRect.height
  if (height !== undefined && height === lastMainHeight) return
  if (height !== undefined) lastMainHeight = height
  scheduleFollow(true)
})
onMounted(() => {
  measureLayout()
  if (sheetEl) lastSheetHeight = sheetBox.bottom - sheetBox.top
  if (main.value && typeof main.value.offsetHeight === "number") lastMainHeight = main.value.offsetHeight
  follow()
})
// The keyboard can reach a section before the page has scrolled to it.
function reach(event: FocusEvent) {
  if (!(event.target instanceof HTMLElement)) return
  const target = event.target
  const section = target.closest<HTMLElement>("section[data-section]")
  if (!section || section.dataset.section === active.value) return
  const cached = sections.find(item => item.el === section)
  const top = cached ? cached.top : section.offsetTop
  scrollTo({ top: top + innerHeight * 0.1, behavior: "instant" })
  target.scrollIntoView({ block: "nearest", behavior: "instant" })
  follow()
}

const object = ref<string>()
const card = computed(() => objects.find(({ id }) => id === (object.value ?? (night.value ? "recipes" : "notebook")))!)

const tab = ref(0)
const skill = computed(() => skills[tab.value]!)
const rule = computed(() => picked.step ?? step.value)

const apps = reactive([
  { name: "Claude", logo: "claude.svg", work: true, personal: false },
  { name: "ChatGPT", logo: "chatgpt.svg", work: false, personal: true },
  { name: "Claude Code", logo: "claude.svg", work: true, personal: true },
  { name: "Codex", logo: "codex.webp", work: true, personal: false },
])
// Work opens on an app that sees Work, Personal on one that sees Personal.
const offered = computed(() => picked.app ?? (night.value ? [1, 0, 2] : [0, 1, 2])[step.value]!)
const app = computed(() => apps[offered.value]!)
const drawers = [["work", "Work"], ["personal", "Personal"]] as const
function pull(drawer: "work" | "personal") {
  picked.app = offered.value
  app.value[drawer] = !app.value[drawer]
}

const scene = computed<Scene>(() => {
  if (active.value === "hero" || active.value === "close" || sheet.passed) return "desk"
  if (active.value === "repeat" || active.value === "demo") return "empty"
  if (active.value !== "drawers") return "box"
  if (app.value.work) return app.value.personal ? "both" : "work"
  return app.value.personal ? "personal" : "closed"
})

const command = "claude mcp add --transport http everyplace https://everyplace.dev/mcp"
const { copy, copied } = useClipboard({ legacy: true })

const title = "Everyplace: set up AI once for work and home"
const description = "Keep your AI skills in one library for Claude, ChatGPT, Claude Code and Codex. Save instructions for a task once and use them at work and home."
useHead({
  title,
  meta: [
    { name: "description", content: description },
    { property: "og:title", content: "Set up AI once for work and home" },
    { property: "og:description", content: description },
    { property: "og:image", content: "https://everyplace.dev/table/share.jpg" },
    { property: "og:image:width", content: "1200" },
    { property: "og:image:height", content: "630" },
    { property: "og:image:alt", content: "An oak table in the evening, lit by a red desk lamp" },
    { name: "twitter:card", content: "summary_large_image" },
  ],
  link: [
    { rel: "preload", as: "font", type: "font/woff2", href: "/table/familjen-grotesk.woff2", crossorigin: "anonymous" },
    { rel: "preload", as: "image", href: "/table/desk-day-s.webp", media: "(max-width: 430px) and (min-height: 700px)", fetchpriority: "high" },
    { rel: "preload", as: "image", href: "/table/desk-day.webp", media: "not all and (max-width: 430px) and (min-height: 700px)", fetchpriority: "high" },
  ],
})
if (import.meta.server) prioritizeText(injectHead())
</script>

<template>
  <div class="landing" :class="[dark ? 'dark' : 'light', { personal: night, live: mounted, bare: dark === undefined, away: active !== 'hero', solid: sheet.header, flowing: active === 'demo' }]">
    <main ref="main" @focusin="reach">
    <div class="bar"><header>
      <a class="brand" href="#top" aria-label="Everyplace"><span class="mark" /><span>Everyplace</span></a>
      <div class="switch" role="group" aria-label="Work or Personal">
        <button type="button" :aria-pressed="!night" @pointerenter="prefetchTheme(false)" @focus="prefetchTheme(false)" @click="turn(false)">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></svg>Work
        </button>
        <button type="button" :aria-pressed="night" @pointerenter="prefetchTheme(true)" @focus="prefetchTheme(true)" @click="turn(true)">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z" /></svg>Personal
        </button>
      </div>
      <nav>
        <a href="#how">How it works</a><a href="/catalog">Plugins</a><a href="/docs">Docs</a>
        <a class="sign-in" href="/dashboard">Sign in</a>
        <a class="button" href="/dashboard" :tabindex="active === 'hero' ? -1 : undefined" aria-label="Start your library">Start<span>&nbsp;your library</span></a>
      </nav>
    </header></div>

    <Table ref="table" v-model:dark="dark" :scene="scene" :night="night" :covered="sheet.covers" />

    <section id="top" data-section="hero" class="hero" :class="{ on: active === 'hero' }">
      <div class="pin">
        <div class="words">
          <h1>Set up AI once <br>for work and home</h1>
          <p>
            Save how you want a task done, like meeting notes, and use it in
            <span class="with"><img src="/table/claude.svg" alt="" width="20" height="20">Claude</span> or <span class="with"><img class="mono" src="/table/chatgpt.svg" alt="" width="20" height="20">ChatGPT</span>. Everyplace keeps each set of instructions as a skill.
          </p>
          <a class="button big" href="/dashboard">Start your library</a>
          <small>Free to use today with Google, GitHub or a passkey. No card needed.</small>
        </div>
        <div class="frame">
          <button class="lamp" type="button" :aria-label="night ? 'Switch the desk lamp off to see Work' : 'Switch the desk lamp on to see Personal'" @pointerenter="prefetchTheme(!night)" @focus="prefetchTheme(!night)" @click="turn(!night)" />
          <button
            v-for="{ id, name, at } in objects" :key="id" type="button" class="thing" :class="{ held: card.id === id }" :aria-label="name" :aria-pressed="card.id === id"
            :style="{ left: at[0] + '%', top: at[1] + '%', width: at[2] + '%', height: at[3] + '%' }"
            @pointerenter="object = id" @focus="object = id" @click="object = id"
          />
          <Transition name="swap" mode="out-in">
            <div :key="card.id" class="paper note" aria-live="polite"><b>{{ card.name }}</b><p>{{ card.line }}</p></div>
          </Transition>
        </div>
      </div>
    </section>

    <section data-section="repeat" class="repeat" :class="{ on: active === 'repeat' }">
      <div class="pin">
        <div class="words">
          <h2>Every new chat forgets how you like things</h2>
          <p>Start a fresh conversation and it forgets your spelling and how you want notes laid out. So you type the same rules on Monday morning, and again by Friday.</p>
        </div>
        <ol class="tabletop">
          <li v-for="({ when, text }, index) in repeats" :key="when" class="paper" :class="{ down: active === 'repeat' && step >= index }">
            <small>{{ when }}</small>
            <p><template v-for="(part, at) in text.split('*')" :key="at"><mark v-if="at % 2">{{ part }}</mark><template v-else>{{ part }}</template></template></p>
          </li>
        </ol>
      </div>
    </section>

    <section id="how" data-section="demo" class="demo" :class="{ on: active === 'demo' }">
      <div class="pin">
        <div class="words">
          <h2>Write it once, like an index card</h2>
          <p>You can paste a card into any chat, or connect Claude or ChatGPT once and ask for it. Pick an example below to see how it shapes a reply.</p>
          <div class="tabs" role="group" aria-label="Skills">
            <button v-for="(item, index) in skills" :key="item.id" type="button" :aria-pressed="tab === index" @click="tab = index">{{ item.tab }}</button>
          </div>
        </div>
        <div class="tabletop">
          <article class="paper index">
            <h3>{{ skill.task }}</h3>
            <p>{{ skill.when }}</p>
            <ol>
              <li v-for="(text, index) in skill.steps" :key="text">
                <button type="button" :aria-pressed="rule === index" @pointerenter="picked.step = index" @focus="picked.step = index" @click="picked.step = index">{{ text }}</button>
              </li>
            </ol>
          </article>
          <div class="chat">
            <p class="ask">{{ skill.ask }}</p>
            <article class="paper reply" aria-label="Reply">
              <div v-for="(part, index) in skill.reply" :key="index" :class="{ caused: part.by.includes(rule) }">
                <template v-if="part.lines"><b>{{ part.title }}</b><ul><li v-for="line in part.lines" :key="line">{{ line }}</li></ul></template>
                <p v-else>{{ part.text }}</p>
              </div>
              <small>Example reply showing how the card guides the answer.</small>
            </article>
          </div>
        </div>
      </div>
    </section>

    <section data-section="drawers" class="drawers" :class="{ on: active === 'drawers' }">
      <div class="pin">
        <div class="words">
          <h2>Keep work and personal in separate drawers</h2>
          <p>Group your skills into profiles like Work and Personal. You choose which profiles each app or computer can see, so family plans stay out of office chats.</p>
          <div class="apps" role="group" aria-label="Pick an app to see which drawers open.">
            <button v-for="(item, index) in apps" :key="item.name" type="button" :aria-pressed="item === app" @click="picked.app = index">
              <img :src="'/table/' + item.logo" :class="{ mono: item.name === 'ChatGPT' }" alt="" width="24" height="24" loading="lazy" decoding="async">{{ item.name }}
            </button>
          </div>
          <small>Pick an app to see which drawers open.</small>
        </div>
        <div class="frame">
          <button
            v-for="[id, label] in drawers" :key="id" type="button" class="drawer" :class="[id, { open: app[id] }]" :aria-pressed="app[id]"
            :aria-label="`${label}, ${app.name}`" @click="pull(id)"
          ><span>{{ label }}</span></button>
        </div>
      </div>
    </section>

    <section data-section="ways" class="travel" :class="{ on: active === 'ways' }">
      <div class="pin">
        <div class="words">
          <h2>How your skills travel</h2>
          <p>Start by pasting a skill into any chat. When you are tired of copying, connect your chat app or pair your computer.</p>
        </div>
      </div>
    </section>

    <div ref="sheetEl" data-section="sheet" class="sheet">
      <ul class="ways">
        <li v-for="{ name, line, best, logos } in ways" :key="name">
          <div><img v-for="logo in logos" :key="logo" :src="'/table/' + logo" :class="{ mono: logo === 'chatgpt.svg' }" alt="" width="32" height="32" loading="lazy" decoding="async"></div>
          <h3>{{ name }}</h3><p>{{ line }}</p><small>{{ best }}</small>
        </li>
      </ul>
      <section class="developers">
        <div>
          <h2>If you also write code</h2>
          <p>When you pair a computer, Everyplace links your skills into <code>~/.claude/skills</code> and <code>~/.agents/skills</code> for Claude Code and Codex. You can also self-host with Docker, and the source is available under BSL 1.1.</p>
          <nav><a href="/docs">Read the docs</a><a href="https://github.com/words-with-agents/everyplace">View on GitHub</a><a href="/catalog">Browse plugin catalogue</a></nav>
        </div>
        <div>
          <h3>Connect Claude Code to the hosted library without pairing</h3>
          <div class="command"><code>{{ command }}</code><button type="button" @click="copy(command)">{{ copied ? "Copied" : "Copy" }}</button></div>
        </div>
      </section>
      <section class="faq">
        <h2>Questions before you start</h2>
        <div><details v-for="[question, answer] in questions" :key="question"><summary>{{ question }}</summary><p>{{ answer }}</p></details></div>
      </section>
    </div>

    <section data-section="close" class="close" :class="{ on: active === 'close' }">
      <div class="pin">
        <div class="words">
          <h2>Save a skill once, use it in any chat</h2>
          <p>Start with one instruction you are tired of repeating, and keep it ready for work and home.</p>
          <a class="button big" href="/dashboard">Start your library</a>
        </div>
      </div>
    </section>
    </main>
    <footer>
      <span class="brand"><span class="mark" /><span>Everyplace</span></span>
      <p>One place for the instructions you give AI.</p>
      <nav><a href="/catalog">Plugins</a><a href="/docs">Docs</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a></nav>
    </footer>
  </div>
</template>

<style scoped>
@font-face { font-family: "Familjen Grotesk"; src: url("/table/familjen-grotesk.woff2") format("woff2"); font-weight: 600; font-display: swap; }

.landing {
  --ink: #13251f; --soft: #283a34; --wall: #b9beb2; --surface: #e8eeeb; --line: #172b2626; --rust: #a43e20; --rust-over: #8c3218;
  --paper: #fcf7ea; --paper-ink: #23302b; --paper-line: #b9c9cf; --mark: #f6cf9b;
  --display: "Familjen Grotesk", "Geist Variable", system-ui, sans-serif;
  /* The picture is 16:9 and stands on the floor of the screen. `--text` is the room kept for words above the lamp. */
  --drop: 0px; --text: 397px;
  --wide: max(100vw, min(300vw, 142svh, (100svh - var(--text)) / .3375)); --tall: calc(var(--wide) * .5625);
  --top: calc(100lvh + var(--drop) - var(--tall));
  position: relative; overflow-x: clip; color: var(--ink); background: var(--wall);
  font-size: 17px; line-height: 1.5; -webkit-font-smoothing: antialiased;
}
.landing.dark {
  --ink: #fff3e0; --soft: #d9d3c4; --wall: #2c3c3e; --surface: #17211f; --line: #fff3e026; --rust: #b9482a; --rust-over: #c24d2c;
  --paper: #f3e6cb;
}
.landing, .landing :is(h1, h2, h3, p, small, a, button, .with) { transition: color .9s ease; }
:deep(.frame), .frame {
  position: absolute; top: var(--top); left: clamp(100vw - var(--wide), 50vw - var(--wide) * .53, 0px); width: var(--wide); height: var(--tall);
}
.landing a:not(.developers a) { text-decoration: none; }
.landing code { padding: 0; border: 0; background: none; color: inherit; }
h1, h2 { font-family: var(--display); font-weight: 600; letter-spacing: -.03em; text-wrap: balance; }
h1 { font-size: clamp(34px, 10.4vw, 72px); line-height: .98; }
h2 { font-size: clamp(31px, 8.6vw, 60px); line-height: 1.02; }
small { font-size: 14px; line-height: 1.4; }
.mono { filter: brightness(0); }
.dark .mono, .light [aria-pressed=true] .mono { filter: brightness(0) invert(1); }
.dark [aria-pressed=true] .mono { filter: brightness(0); }
:is(a, button, summary):focus-visible { outline: 2px solid var(--ink); outline-offset: 3px; }

main { position: relative; }
.bar { position: absolute; z-index: 4; inset: 0; pointer-events: none; }
/* As tall as the screen, so it leaves together with the last picture instead of sliding over the footer. */
header { position: sticky; top: 0; display: grid; grid-template: 68px / 1fr auto 1fr; align-items: center; height: 100svh; padding: 0 20px; }
header > * { pointer-events: auto; }
header::before { content: ""; position: absolute; z-index: -1; inset: 0 0 auto; height: 68px; background: var(--surface); opacity: 0; transition: opacity .3s ease; }
.solid header::before { opacity: 1; }
.brand { display: flex; align-items: center; gap: 9px; justify-self: start; font-weight: 600; font-size: 18px; letter-spacing: -.03em; }
.mark { width: 24px; height: 24px; background: currentcolor; mask: url("/favicon.svg") center / contain no-repeat; }
header nav { display: flex; align-items: center; justify-self: end; gap: 26px; font-size: 15px; font-weight: 500; }
header nav a:not(.button) { padding: 10px 0; }
header nav a:not(.button, .sign-in) { display: none; }
header .button { display: none; }
.away header .sign-in { display: none; }
.switch { position: relative; display: flex; padding: 3px; border-radius: 99px; background: color-mix(in srgb, var(--ink) 11%, transparent); }
.switch::before {
  content: ""; position: absolute; inset: 3px 50% 3px 3px; border-radius: 99px; background: var(--ink);
  transition: translate .5s cubic-bezier(.3, 1.3, .5, 1), background-color .5s;
}
.personal .switch::before { translate: 100%; }
.switch button { position: relative; display: flex; align-items: center; justify-content: center; gap: 6px; width: 98px; height: 38px; border-radius: 99px; font-size: 14px; font-weight: 500; }
.switch button[aria-pressed=true] { color: var(--wall); }
svg { width: 16px; height: 16px; fill: none; stroke: currentcolor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }

.button { display: inline-flex; align-items: center; height: 40px; padding: 0 18px; border-radius: 99px; background: var(--rust); color: #fff; font-size: 15px; font-weight: 500; white-space: nowrap; transition: background-color .2s, scale .15s; }
.button:hover { background: var(--rust-over); }
.button:active { scale: .97; }
.button.big { height: 52px; padding: 0 28px; font-size: 17px; }

section[data-section] { position: relative; z-index: 1; height: 230svh; margin-top: -100svh; pointer-events: none; }
section.hero { height: 170svh; margin-top: 0; }
section.travel { height: 230svh; }
section.close { height: 225svh; }
.pin { position: sticky; top: 0; height: 100svh; }
.live section[data-section] .pin { opacity: 0; transition: opacity .25s ease; }
.live section[data-section].on .pin { opacity: 1; transition: opacity .5s ease .15s; }
.on { z-index: 2 !important; }
.on :is(a, button, .paper) { pointer-events: auto; }
.words { position: relative; z-index: 1; display: flex; flex-direction: column; align-items: center; padding: 80px 20px 0; text-align: center; }
.hero .words { padding-top: max(92px, 12svh); }
.words > p { max-width: 38em; margin-top: 14px; color: var(--soft); text-wrap: pretty; }
:is(.hero, .close) .words > p { text-wrap: balance; }
.words > small { max-width: 24em; margin-top: 10px; text-wrap: balance; color: var(--soft); }
.words > .button { margin-top: 16px; }
.with { white-space: nowrap; color: var(--ink); font-weight: 500; }
.with img { display: inline; width: 1.05em; height: 1.05em; margin: -.15em .28em 0 .1em; vertical-align: middle; }
.paper { background: var(--paper); color: var(--paper-ink); border-radius: 3px; box-shadow: 0 1px 1px #0003, 0 10px 24px -8px #0005; transition: background-color .9s ease; }

.hero .frame { transition: opacity .5s ease; }
.bare .hero .frame { opacity: 0; }
.lamp { position: absolute; left: 44.6%; top: 39.6%; width: 9%; height: 16%; border-radius: 40% 40% 50% 50%; cursor: pointer; }
.thing { position: absolute; cursor: pointer; }
.thing::after {
  content: ""; position: absolute; top: 34%; left: 50%; width: 10px; height: 10px; margin: -5px; border-radius: 50%; background: var(--paper);
  box-shadow: 0 0 0 1px #0004, 0 1px 4px #0006; transition: scale .25s, box-shadow .25s;
}
.thing.held::after { scale: 1.25; box-shadow: 0 0 0 4px var(--rust), 0 2px 8px #0008; }
.note { position: absolute; left: 54.6%; top: 44%; width: 170px; padding: 11px 13px 13px; font-size: 13px; line-height: 1.38; text-align: left; }
.note b { font: 600 15px/1.2 var(--display); }
.note p { margin-top: 4px; text-wrap: pretty; }
.swap-enter-active, .swap-leave-active { transition: opacity .16s ease, translate .22s cubic-bezier(.2, .8, .3, 1); }
.swap-enter-from { opacity: 0; translate: 0 6px; }
.swap-leave-to { opacity: 0; }

.repeat .tabletop { position: absolute; inset: auto 0 max(20px, 100svh - var(--top) - var(--tall) * .83); display: grid; gap: 8px; width: min(100% - 40px, 440px); margin: auto; }
.repeat li { padding: 11px 15px 13px; opacity: 0; translate: 0 -28px; transition: opacity .3s, translate .55s cubic-bezier(.2, .9, .3, 1), background-color .9s; }
.repeat li.down { opacity: 1; translate: 0; }
.repeat li small { font-size: 12.5px; color: #6a6f62; }
.repeat li p { font-size: 14px; line-height: 1.42; }
mark { padding: 1px 0; color: inherit; background: var(--mark); }

.demo.demo { height: auto; padding-bottom: 60svh; }
.demo .pin { position: static; height: auto; min-height: 100svh; }
.demo .tabletop { display: grid; gap: 18px; width: min(100% - 40px, 460px); margin: 22px auto 0; font-size: 15px; }
.tabs, .apps { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin-top: 18px; }
.tabs button, .apps button { display: flex; align-items: center; gap: 9px; height: 44px; padding: 0 16px; border-radius: 99px; font-size: 15px; font-weight: 500; background: color-mix(in srgb, var(--ink) 9%, transparent); transition: background-color .2s, color .2s; }
.tabs button:hover, .apps button:hover { background: color-mix(in srgb, var(--ink) 17%, transparent); }
.tabs button[aria-pressed=true], .apps button[aria-pressed=true] { background: var(--ink); color: var(--wall); }
.index { padding: 16px 18px 14px; }
.index h3 { padding-bottom: 9px; border-bottom: 2px solid #d9785a; font: 600 1.4em/1.15 var(--display); letter-spacing: -.02em; }
.index > p { padding: 8px 0; border-bottom: 1px solid var(--paper-line); font-size: .94em; color: #5b6259; }
.index ol { counter-reset: step; }
.index li { border-bottom: 1px solid var(--paper-line); }
.index li button { position: relative; width: calc(100% + 16px); margin: 0 -8px; padding: .6em 8px .6em 32px; font-size: 1em; line-height: 1.35; text-align: left; cursor: pointer; transition: background-color .25s; }
.index li button::before { counter-increment: step; content: counter(step); position: absolute; left: 10px; font-weight: 600; color: var(--rust); }
.index li button[aria-pressed=true], .reply .caused { background: var(--mark); }
.chat { display: grid; gap: 10px; }
.ask { justify-self: end; max-width: 88%; padding: 10px 15px; border-radius: 18px 18px 4px; background: #172b26; color: #fff3e0; font-size: .97em; line-height: 1.42; }
.dark .ask { background: #0d1615; }
.reply { padding: 11px 10px; line-height: 1.45; }
.reply > div { padding: 5px 9px; transition: background-color .25s; }
.reply ul { padding-left: 17px; list-style: disc; }
.reply small { display: block; margin: 6px 9px 2px; font-size: 13px; color: #5b6259; }

.drawer { position: absolute; left: 41%; width: 18%; cursor: pointer; }
.drawer.work { top: 54%; height: 15.5%; }
.drawer.personal { top: 69.5%; height: 15%; }
.drawer span { position: absolute; left: 103%; top: 50%; translate: 0 -50%; font: 600 clamp(17px, 1.7vw, 26px)/1 var(--display); letter-spacing: -.02em; opacity: .84; transition: opacity .3s, color .9s; }
.drawer.open span { opacity: 1; }

/* Slides over the picture and its words, which stay where they are, and uncovers the last ones the same way. */
.sheet { position: relative; margin-top: -100svh; z-index: 3; background: var(--surface); transition: background-color .9s ease; }
.sheet > * { width: min(100% - 40px, 1160px); margin: auto; padding: 64px 0; }
.sheet > * + * { border-top: 1px solid var(--line); }
.sheet p, .sheet small { color: var(--soft); }
.ways { display: grid; gap: 44px; }
.ways div { display: flex; gap: 10px; }
.ways h3 { margin: 16px 0 6px; font: 600 26px/1.1 var(--display); letter-spacing: -.02em; }
.ways small { display: block; margin-top: 12px; color: var(--ink); font-weight: 500; }
.developers { display: grid; gap: 28px; }
.developers p { max-width: 34em; margin-top: 14px; }
.developers code, .command { font-family: "Geist Mono Variable", ui-monospace, monospace; font-size: .88em; }
.developers h3 { margin-bottom: 12px; font-weight: 500; text-wrap: balance; }
.developers nav { display: flex; flex-wrap: wrap; gap: 4px 22px; margin-top: 14px; }
.developers nav a { padding: 8px 0; font-weight: 500; text-decoration: underline; text-decoration-color: var(--rust); text-decoration-thickness: 2px; text-underline-offset: 5px; }
.command { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px 20px; border-radius: 10px; background: #172b26; color: #fff3e0; overflow-wrap: anywhere; }
.dark .command { background: #0d1615; }
.command button { flex: none; min-height: 40px; padding: 0 14px; border-radius: 99px; background: #fff3e01f; font: 500 14px/1 "Geist Variable", sans-serif; }
.command button:hover { background: #fff3e033; }
.command button:focus-visible { outline-color: #fff3e0; }
.faq { display: grid; gap: 24px; }
details { border-bottom: 1px solid var(--line); }
summary { display: flex; justify-content: space-between; gap: 16px; padding: 17px 0; font-size: 18px; font-weight: 500; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary::after { content: "+"; font: 400 24px/1 var(--display); transition: rotate .25s; }
[open] summary::after { rotate: 45deg; }
details p { max-width: 40em; padding-bottom: 20px; }

footer { position: relative; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 12px 32px; padding: 26px 20px; background: var(--surface); font-size: 15px; transition: background-color .9s ease; }
footer nav { display: flex; gap: 22px; }
footer nav a { padding: 8px 0; }
footer p { color: var(--soft); }

@media (max-width: 599px) {
  .landing { font-size: 16px; }
  header .brand span + span { display: none; }
  .away header .button { display: flex; padding: 0 16px; }
  header .button span { display: none; }
  .away .switch button { width: 78px; }
  .away .switch svg { display: none; }
}
@media (min-width: 600px) {
  .landing { font-size: 18px; }
  header { padding: 0 32px; }
  .away header .button { display: flex; }
  .words { padding-top: max(80px, 15svh - 24px); }
  .hero .words { padding-top: max(100px, 15svh); }
  .words > p { font-size: 18px; }
  .words > small { max-width: none; }
  .note { left: 57%; width: max(230px, 18%); padding: 1.1em 1.3em 1.2em; font-size: clamp(14px, 1.12vw, 20px); }
  .note b { font-size: 1.3em; }
}
@media (max-width: 959px) {
  .flowing header::before { height: 84px; background: linear-gradient(var(--wall) 75%, transparent); opacity: 1; }
}
@media (min-width: 960px) {
  .landing { --text: 392px; --drop: max(var(--tall) * .07, min(var(--tall) * .2, var(--text) - 100lvh + var(--tall) * .6)); }
  .repeat .tabletop { grid-template-columns: repeat(3, 1fr); align-items: end; gap: 22px; width: min(84vw, 1500px); }
  .repeat li { padding: 1.4vw 1.6vw 1.8vw; }
  .repeat li:nth-child(1) { rotate: -1.2deg; }
  .repeat li:nth-child(3) { rotate: .9deg; }
  .repeat li p { margin-top: 8px; font-size: clamp(15px, 1.42vw, 26px); line-height: 1.45; }
  .demo.demo { height: 230svh; padding: 0; }
  .demo .pin { position: sticky; height: 100svh; }
  .demo .tabletop { position: absolute; inset: auto 0 max(28px, 100svh - var(--top) - var(--tall) * .85); grid-template-columns: 5fr 6fr; align-items: end; gap: 2vw; width: min(80vw, 1440px); font-size: clamp(15px, min(1.2vw, 2.1svh), 22px); }
  .sheet > * { width: min(100% - 96px, 1160px); padding: 96px 0; }
  .ways { grid-template-columns: repeat(3, 1fr); gap: 56px; }
  .developers { grid-template-columns: 1fr 1fr; align-items: center; gap: 72px; }
  .faq { grid-template-columns: 1fr 1.7fr; gap: 72px; }
  footer { padding: 26px 48px; }
  footer nav { margin-left: auto; }
}
@media (min-width: 1080px) {
  header nav a:not(.button, .sign-in) { display: block; }
}
@media (min-width: 960px) and (min-aspect-ratio: 14/10) {
  h1 { font-size: min(5.4vw, 9.4svh, 108px); }
  h1 br { display: none; }
  h2 { font-size: min(4vw, 72px); }
}
/* A phone held sideways or a zoomed-in laptop: the words stand on the left and the table moves to the right of them. */
@media (max-height: 560px) and (min-aspect-ratio: 14/10) {
  .landing { --wide: max(100vw, min(130vw, 285svh)); --drop: calc(var(--tall) * .1); font-size: 16px; }
  .landing .frame, .landing :deep(.frame) { left: 0; }
  h1 { font-size: min(4.9vw, 13svh); }
  h2 { font-size: min(3.7vw, 11svh); }
  h1 br { display: block; }
  section:not(.demo) > .pin > .words { align-items: flex-start; width: 45vw; padding: 76px 0 0 32px; text-align: left; }
  .words > p { font-size: 15px; }
  .words > .button.big { height: 46px; }
  .words > small { font-size: 13px; }
  .apps { justify-content: flex-start; margin-top: 14px; }
  .apps button { height: 40px; padding: 0 14px; font-size: 14px; background: color-mix(in srgb, var(--ink) 9%, var(--wall)); }
  .note { left: 57%; width: 20vw; min-width: 160px; padding: 10px 13px 12px; font-size: 13px; }
  .repeat.repeat { height: auto; padding-bottom: 60svh; }
  .repeat .pin { position: static; display: flex; justify-content: space-between; height: auto; min-height: 100svh; padding-right: 32px; }
  .repeat .tabletop { position: static; padding: 68px 0 12px; grid-template-columns: 1fr; align-content: center; gap: 8px; width: 43vw; margin: 0; }
  .repeat li { padding: 9px 14px 10px; opacity: 1; translate: 0; }
  .repeat li p { margin-top: 0; font-size: 13.5px; line-height: 1.4; }
  .demo.demo { height: auto; padding-bottom: 60svh; }
  .demo .pin { position: static; height: auto; }
  .demo .tabletop { position: static; grid-template-columns: 5fr 6fr; align-items: start; gap: 16px; width: min(100% - 64px, 960px); margin: 20px auto 0; font-size: 14px; }
  .landing:has(.repeat.on) header::before, .flowing header::before { height: 68px; background: var(--wall); opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .landing, .landing *, .landing *::before { transition-duration: .01s !important; transition-delay: 0s !important; }
}
</style>
