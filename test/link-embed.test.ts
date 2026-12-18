import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as serverRenderer from "vue/server-renderer"
import * as linkResume from "../app/utils/link-resume.ts"
import * as linkStatus from "../app/utils/link-status.ts"
import * as transcript from "../app/utils/link-transcript.ts"
import * as linkEmbed from "../shared/link-embed.ts"

Object.assign(globalThis, { defineNuxtConfig: (config: unknown) => config })
const { default: config } = await import("../nuxt.config.ts") as { default: { routeRules: Record<string, { headers?: Record<string, string> }>, runtimeConfig: { public: { linkEmbedOrigins: string } } } }

test("only the embed route may be framed, and only by the configured Drop origins", () => {
  assert.equal(config.runtimeConfig.public.linkEmbedOrigins, "https://drop.vitehub.dev")
  const headers = linkEmbed.linkEmbedHeaders(config.runtimeConfig.public.linkEmbedOrigins)
  assert.equal(headers["content-security-policy"], "frame-ancestors https://drop.vitehub.dev")
  assert.equal("x-frame-options" in headers, false)
  assert.equal(linkEmbed.linkEmbedHeaders("https://drop.vitehub.dev https://drop.example")["content-security-policy"], "frame-ancestors https://drop.vitehub.dev https://drop.example")

  assert.equal(config.routeRules["/link"]?.headers?.["x-frame-options"], "DENY")
  assert.equal(config.routeRules[linkEmbed.LINK_EMBED_PATH], undefined, "no route rule sends x-frame-options to the embed")
  assert.ok(Object.keys(config.routeRules).every(path => !path.includes("*") || !linkEmbed.LINK_EMBED_PATH.startsWith(path.replace(/\*.*$/, ""))))
})

const stub = (name: string) => ({ inheritAttrs: false, props: ["target", "embedded"], render(this: { target?: { sessionId: string } }) { return vue.h("div", { "data-stub": name, "data-target": this.target?.sessionId }) } })
const ui = (tag: string) => ({ render() { return vue.h(tag) } })

function component(filename: string, globals: Record<string, unknown>, modules: Record<string, unknown>, inlineTemplate = true): unknown {
  const source = readFileSync(new URL(`../app/components/everyplace/${filename}`, import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename }).descriptor, { id: filename, inlineTemplate, templateOptions: { ssr: true } })
  const { code } = transformSync(`import { computed, ref, toRef, watch, onMounted, useTemplateRef } from "vue";\n${script.content}`, { loader: "ts", format: "cjs" })
  const module = { exports: {} as { default?: unknown } }
  const load = (name: string) => name === "vue" ? vue : name === "vue/server-renderer" ? serverRenderer : modules[name] ?? (name.endsWith(".vue") ? stub(name) : {})
  new Function("require", "module", ...Object.keys(globals), code)(load, module, ...Object.values(globals))
  return module.exports.default
}

async function render(root: unknown) {
  const app = vue.createSSRApp(root as vue.Component)
  app.config.warnHandler = () => {}
  for (const [name, tag] of [["UiInput", "input"], ["UiButton", "button"], ["UiSkeleton", "span"], ["UiCopyButton", "button"]] as const) app.component(name, ui(tag))
  return serverRenderer.renderToString(app)
}

const machine = { id: "m1", label: "Studio", scopes: ["read"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0 }
const listed = { id: "claude:abc", tool: "claude", title: "Fix the build", folder: "/work/demo", lastActivity: 0 }

function links({ machines = [machine], sessions = [listed], query = {} as Record<string, string>, ready = true, pairing = null as unknown, networkAccess = null as string | null } = {}) {
  const selectedId = vue.ref(machines[0]?.id ?? null)
  return {
    useRoute: () => ({ query }),
    useRuntimeConfig: () => ({ public: { linkEmbedOrigins: "https://drop.vitehub.dev" } }),
    useLinkMachines: () => ({ machines: vue.ref(machines), ready: vue.ref(ready), selectedId, selected: vue.computed(() => machines.find(item => item.id === selectedId.value) ?? null), pairing: vue.ref(pairing), networkAccess: vue.ref(networkAccess), load: async () => {}, connection: () => undefined }),
    useLinkSessionList: () => ({ sessions: vue.ref(sessions), cachedAt: vue.ref(1), loading: vue.ref(false), error: vue.ref(null), stale: () => false, refresh: async () => {} }),
    useLinkTraces: () => ({ selectedId: vue.ref(null), selected: vue.ref(null), load: async () => {} }),
  }
}

const embedModules = {
  "@vueuse/core": { useResizeObserver() {}, useEventListener() {}, formatTimeAgo: () => "just now" },
  "../../../../shared/link-embed": linkEmbed,
  "../../../utils/link-resume": linkResume,
  "../../../utils/link-status": linkStatus,
}

test("the embed keeps one subscription across stream answers and list refreshes", async (t) => {
  const globals = links({ query: { session: listed.id } })
  const list = globals.useLinkSessionList()
  const selected = vue.ref({ ...machine, lastAnsweredAt: 0 })
  let subscriptions = 0
  let receive!: (message: unknown) => void
  const connection = {
    subscribe(topic: string, callback: typeof receive) {
      assert.equal(topic, `session:${listed.id}`)
      subscriptions++
      receive = callback
      return () => {}
    },
    cursor: () => null,
  }
  const link = {
    ...globals.useLinkMachines(), selected, connection: () => connection,
    answered() { selected.value = { ...selected.value, lastAnsweredAt: Date.now() } },
  }
  const mocks = { ...globals, useLinkMachines: () => link, useLinkSessionList: () => list }
  const embed = component("link/LinkEmbed.vue", mocks, embedModules, false) as vue.ComponentOptions
  const source = readFileSync(new URL("../app/composables/useLinkSession.ts", import.meta.url), "utf8")
  const { code } = transformSync(source, { loader: "ts", format: "cjs" })
  const module = { exports: {} as typeof import("../app/composables/useLinkSession.ts") }
  new Function("require", "module", "ref", "shallowRef", "watch", code)((name: string) => name === "../utils/link-transcript" ? transcript : mocks, module, vue.ref, vue.shallowRef, vue.watch)
  const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {} })
  const app = renderer.createApp({ ...embed, render: () => null })
  const view = app.mount({}).$.setupState
  const scope = vue.effectScope()
  t.after(() => { scope.stop(); app.unmount() })
  scope.run(() => module.exports.useLinkSession(vue.computed(() => view.target)))
  receive({ kind: "snapshot", seq: 1, data: { messages: [] } })
  await vue.nextTick()
  for (const seq of [2, 3]) {
    receive({ kind: "event", seq, data: { type: "reset", messages: [] } })
    await vue.nextTick()
  }
  list.sessions.value = [{ ...listed }]
  await vue.nextTick()
  assert.equal(subscriptions, 1)
})

test("the embed offers recovery for a blocked pairing or failed lookup", async () => {
  const blocked = links({ machines: [{ ...machine, status: { state: "blocked" } }] })
  assert.match(await render(component("link/LinkEmbed.vue", blocked, embedModules)), /Forget this computer and pair again/)
  const globals = links({ sessions: [] })
  const useLinkSessionList = () => ({ ...globals.useLinkSessionList(), cachedAt: vue.ref(null), error: vue.ref(new Error()) })
  const html = await render(component("link/LinkEmbed.vue", { ...globals, useLinkSessionList }, embedModules))
  assert.match(html, /Retry/)
  assert.doesNotMatch(html, /Loading the session|LinkLive/)
})

test("the embed shows only a paste field until this frame has a pairing", async () => {
  const html = await render(component("link/LinkEmbed.vue", links({ machines: [], query: { session: "claude:abc" } }), embedModules))
  assert.match(html, /<form[^>]*>/)
  assert.match(html, /Paste a pairing link/)
  assert.match(html, /<input/)
  assert.doesNotMatch(html, /LinkLive|LinkSessions|textarea|Send/)
})

test("a reloaded frame shows nothing, and tells the parent nothing, until it has read its stored pairings", async () => {
  const html = await render(component("link/LinkEmbed.vue", links({ machines: [], ready: false, query: { session: "claude:abc" } }), embedModules))
  assert.doesNotMatch(html, /<main|<form|Paste a pairing link/)
})

test("the embed streams the session read-only, with no composer or session list", async () => {
  const html = await render(component("link/LinkEmbed.vue", links({ query: { session: "claude:abc" } }), embedModules))
  assert.match(html, /data-stub="\.\/LinkLive\.vue" data-target="claude:abc"/)
  assert.doesNotMatch(html, /LinkSessions|<form|<input|textarea/)
})

/** The embed mounted for `session`, with a machine that answers `sessions.list` by id with `answer`. */
async function lookUp(t: { after: (fn: () => void) => void }, session: string, answer: typeof listed[]) {
  const globals = links({ query: { session } })
  const asked: unknown[][] = []
  const request = async (...args: unknown[]) => { asked.push(args); return { result: { sessions: answer } } }
  const page = { scrollTo() {}, parent: {}, window: {}, document: { documentElement: { scrollHeight: 0 } } }
  const embed = component("link/LinkEmbed.vue", { ...globals, ...page, useLinkMachines: () => ({ ...globals.useLinkMachines(), request }) }, embedModules, false) as vue.ComponentOptions
  const app = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {} }).createApp({ ...embed, render: () => null })
  const view = app.mount({}).$.setupState
  t.after(() => app.unmount())
  await new Promise(resolve => setTimeout(resolve))
  return { view, asked }
}

test("a session older than the machine's list is asked for by id and streams", async t => {
  const older = { ...listed, id: "claude:older" }
  const { view, asked } = await lookUp(t, older.id, [older])
  assert.deepEqual(asked, [["m1", "sessions.list", { ids: [older.id] }]])
  assert.equal(view.state, "live")
  assert.equal(view.target.sessionId, older.id)
})

test("a machine that ignores ids answers with its list, and the session is gone", async t => {
  const { view, asked } = await lookUp(t, "claude:old", [listed])
  assert.equal(asked.length, 1)
  assert.equal(view.state, "gone")
  assert.equal(view.target, null)
})

test("an id with no known prefix is not sent to the machine and the session is gone", async t => {
  const { view, asked } = await lookUp(t, "mystery:1", [])
  assert.equal(asked.length, 0)
  assert.equal(view.state, "gone")
})

const threadSessions = [
  { ...listed, id: "codex:new", t3: { environmentId: "env", threadId: "thr-1", title: "Demo", current: true } },
  { ...listed, t3: { environmentId: "env", threadId: "thr-1", title: "Demo", current: false } },
]

test("both T3 id forms stream the session the thread's latest run uses", async () => {
  for (const session of ["t3:thr-1", "t3-thread://v2/env/thr-1"]) {
    const globals = { query: { session }, sessions: [...threadSessions].reverse() }
    assert.match(await render(component("link/LinkEmbed.vue", links(globals), embedModules)), /data-target="codex:new"/)
    const page = await render(linkView({ session }, globals.sessions))
    assert.match(page, /data-target="codex:new"/)
    assert.match(page, /Studio/)
    assert.doesNotMatch(page, /another app|no longer|resume/)
  }
  assert.equal(linkResume.findSession(threadSessions, "t3-thread://v2/other/thr-1"), null)
  const encoded = [
    { ...listed, id: "codex:literal", t3: { environmentId: "env", threadId: "mcp%3Athr-1", title: "Literal", current: true } },
    { ...listed, t3: { environmentId: "env", threadId: "mcp:thr-1", title: "Demo", current: true } },
  ]
  for (const id of ["mcp%3Athr-1", "mcp%3athr-1", "mcp:thr-1"])
    assert.match(await render(component("link/LinkEmbed.vue", links({ query: { session: `t3-thread://v2/env/${id}` }, sessions: encoded }), embedModules)), /data-target="claude:abc"/)
  for (const session of ["t3:mcp%3Athr-1", "t3-thread://v2/env/mcp%253Athr-1"])
    assert.match(await render(component("link/LinkEmbed.vue", links({ query: { session }, sessions: encoded }), embedModules)), /data-target="codex:literal"/)
  assert.match(await render(component("link/LinkEmbed.vue", links({ query: { session: "t3:thr-2" }, sessions: threadSessions }), embedModules)), /This session is no longer on this computer\./)
})

test("a manual choice survives a gap in the requested thread's provider sessions", async t => {
  const globals = links({ query: { session: "t3:thr-1" }, sessions: threadSessions })
  const list = globals.useLinkSessionList()
  const page = component("LinkView.vue", { ...globals, useLinkSessionList: () => list }, { "../../utils/link-resume": linkResume }, false) as vue.ComponentOptions
  const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {} })
  const app = renderer.createApp({ ...page, render: () => null })
  const view = app.mount({}).$.setupState
  t.after(() => app.unmount())
  assert.equal(view.target.sessionId, "codex:new")
  view.open(listed)
  list.sessions.value = [listed]
  await vue.nextTick()
  list.sessions.value = threadSessions
  await vue.nextTick()
  assert.equal(view.target.sessionId, listed.id)
})

function linkView(query: Record<string, string>, sessions = [listed]) {
  const globals = links({ query, sessions })
  const resume = component("link/LinkResume.vue", globals, { "../../../utils/link-resume": linkResume })
  return component("LinkView.vue", globals, { "./link/LinkResume.vue": resume, "../../utils/link-resume": linkResume })
}

test("/link?session= selects that session and shows where it runs and how to resume it", async () => {
  const html = await render(linkView({ session: "claude:abc" }))
  assert.match(html, /data-stub="\.\/link\/LinkLive\.vue" data-target="claude:abc"/)
  assert.match(html, /Studio/)
  assert.match(html, /\/work\/demo/)
  assert.match(html, /cd \/work\/demo &amp;&amp; claude --resume abc/)
})

test("/link?session= says when the computer no longer lists the session, or when another app runs it", async () => {
  const gone = await render(linkView({ session: "codex:old" }))
  assert.match(gone, /This session is no longer on this computer\./)
  assert.doesNotMatch(gone, /data-target="codex:old"/)
  for (const id of ["t3:thread-1", "t3-thread://thread-1"]) {
    const other = await render(linkView({ session: id }))
    assert.match(other, /runs in another app/)
    assert.ok(other.includes(id))
    assert.doesNotMatch(other, /resume|<a /)
  }
})

test("resume commands match the session's tool", () => {
  const { resumeCommand } = linkResume
  assert.equal(resumeCommand("claude:abc", null), "claude --resume abc")
  assert.equal(resumeCommand("codex:019a", "/work/my app"), "cd '/work/my app' && codex resume 019a")
  assert.equal(resumeCommand("t3:thread", null), null)
})

const waiting = { label: null, steps: [], failure: null }

test("while pairing waits, the embed says what the browser's local network question means", async () => {
  const embed = (options: Parameters<typeof links>[0]) => render(component("link/LinkEmbed.vue", links({ machines: [], query: { session: "claude:abc" }, ...options }), embedModules))
  assert.match(await embed({ pairing: waiting, networkAccess: "prompt" }), /Choose Allow/)
  assert.match(await embed({ pairing: waiting, networkAccess: "denied" }), /site&#39;s settings/)
  assert.doesNotMatch(await embed({ pairing: waiting, networkAccess: "granted" }), /Choose Allow|settings/)
  assert.doesNotMatch(await embed({ networkAccess: "prompt" }), /Choose Allow/, "nothing is pairing")
})

test("a pairing that reached no route fails in plain words", async () => {
  const failure = { code: "no_route", message: "no route reached the machine (loopback: probe_failed, tailscale: timeout)", traceId: null, host: false }
  const html = await render(component("link/LinkEmbed.vue", links({ machines: [], query: { session: "claude:abc" }, pairing: { ...waiting, failure } }), embedModules))
  assert.match(html, /Couldn’t reach your computer\. Check that Everyplace is running on it and that this device is on the same Tailscale network\./)
  assert.doesNotMatch(html, /probe_failed|loopback/)
})
