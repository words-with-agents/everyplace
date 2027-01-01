import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { build, transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as linkStatus from "../app/utils/link-status.ts"
import { jobUsage, type MachineJobs } from "../shared/jobs.ts"
import * as usageView from "../shared/usage-view.ts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))

class Node {
  props: Record<string, unknown> = {}
  children: Node[] = []
  parent: Node | null = null
  options: Node[] = []
  tag: string
  text: string
  constructor(tag: string, text = "") {
    this.tag = tag
    this.text = text
    vue.markRaw(this)
  }
  get nextElementSibling() {
    const siblings = this.parent!.children
    return siblings.slice(siblings.indexOf(this) + 1).find(node => !node.tag.startsWith("#")) ?? null
  }
  getBoundingClientRect() { return { top: 0 } }
  focus() { focused.push(this) }
  addEventListener() {}
  querySelectorAll() { return all(this, node => "tabindex" in node.props) }
}
const focused: Node[] = []

function detach(node: Node) {
  if (!node.parent) return
  node.parent.children.splice(node.parent.children.indexOf(node), 1)
  node.parent = null
}
const renderer = vue.createRenderer<Node, Node>({
  createElement: tag => new Node(tag),
  createText: text => new Node("#text", text),
  createComment: text => new Node("#comment", text),
  setText(node, text) { node.text = text },
  setElementText(node, text) { node.children = []; node.text = text },
  patchProp(node, key, _, next) { node.props[key] = next },
  insert(node, parent, anchor) {
    detach(node)
    node.parent = parent
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node)
  },
  remove: detach,
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
})
const all = (node: Node, match: (node: Node) => boolean): Node[] => [...match(node) ? [node] : [], ...node.children.flatMap(child => all(child, match))]
const tags = (node: Node, tag: string) => all(node, item => item.tag === tag)
const textOf = (node: Node): string => node.tag === "#comment" ? "" : node.text + node.children.map(textOf).join("")
const button = (root: Node, label: RegExp) => tags(root, "button").find(node => label.test(textOf(node)))
const settle = () => new Promise(resolve => setImmediate(resolve))
async function fire(node: Node, name: string) {
  for (const handler of [node.props[name]].flat() as ((event: unknown) => void)[]) handler({ currentTarget: node, target: node })
  await settle()
}

const AUTO_IMPORTS = ["computed", "nextTick", "onMounted", "ref", "shallowRef", "toRef", "useTemplateRef", "watch"]
const compileSfc = (path: string) => compileScript(parse(readFileSync(path, "utf8"), { filename: path }).descriptor, { id: path, inlineTemplate: true }).content
/** The names a file takes from Nuxt's auto-imports, as imports of `from`. */
const autoImport = (code: string, names: string[], from: string) => `import { ${names.filter(name => !new RegExp(`import \\{[^}]*\\b${name}\\b`).test(code)).join(", ")} } from "${from}"\n`

function compile(path: string, globals: Record<string, unknown>, modules: Record<string, unknown>) {
  const content = compileSfc(join(ROOT, "app/components/everyplace", path))
  const { code } = transformSync(autoImport(content, AUTO_IMPORTS, "vue") + content, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } })
  const module: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (name: string) => name === "vue" ? vue : modules[name] ?? { render: () => null }
  new Function("require", "module", ...Object.keys(globals), code)(load, module, ...Object.values(globals))
  return module.exports.default!
}

function mount(t: TestContext, component: vue.Component, props: () => Record<string, unknown>) {
  const root = new Node("root")
  const app = renderer.createApp({ render: () => vue.h(component, props()) })
  app.config.warnHandler = () => {}
  app.component("UiButton", vue.defineComponent({ props: ["label", "icon", "variant", "size"], setup: props => () => vue.h("button", props.label as string) }))
  app.mount(root)
  t.after(() => app.unmount())
  return root
}

/* Embedded live session */

const row = (index: number) => ({ key: `r${index}`, index })

function embedPage(t: TestContext, count: number) {
  const frame = { scrollTop: 0, scrollHeight: 9000, clientHeight: 480, scrollTo({ top }: { top: number }) { frame.scrollTop = top - frame.clientHeight } }
  Object.assign(globalThis, { document: { scrollingElement: frame } })
  t.after(() => Reflect.deleteProperty(globalThis, "document"))
  const rows = vue.shallowRef({ items: Array.from({ length: count }, (_, index) => row(index)) })
  let onScroll = () => {}
  const LinkLive = compile("link/LinkLive.vue", {
    useLinkMachines: () => ({ machines: vue.ref([]) }),
    useLinkTraces: () => ({ items: vue.ref([]) }),
    useLinkSession: () => ({ transcript: vue.ref({ seq: 1 }), rows, waiting: vue.ref([]), send() {} }),
  }, {
    "@vueuse/core": { useEventListener(name: string, handler: () => void) { assert.equal(name, "scroll"); onScroll = handler } },
    "../../../utils/link-status": linkStatus,
    "./LinkLiveRow.vue": { props: ["row"], setup: (props: { row: { index: number } }) => () => vue.h("article", String(props.row.index)) },
  })
  const root = mount(t, LinkLive, () => ({ target: { machineId: "m1", sessionId: "s1" }, session: null, embedded: true }))
  return {
    root,
    frame,
    shown: () => tags(root, "article").map(node => Number(textOf(node))),
    scroll(top: number) { frame.scrollTop = top; onScroll() },
    async append() {
      rows.value = { items: [...rows.value.items, row(rows.value.items.length)] }
      frame.scrollHeight += 60
      await settle()
    },
  }
}

test("an embedded session keeps its newest 150 rows and goes on following the newest one", async (t) => {
  const page = embedPage(t, 400)
  assert.deepEqual([page.shown().length, page.shown()[0]], [150, 250])
  for (let index = 400; index < 420; index++) {
    await page.append()
    assert.equal(page.frame.scrollTop, page.frame.scrollHeight - page.frame.clientHeight, "the frame is at its end")
    page.scroll(page.frame.scrollTop)
  }
  assert.deepEqual([page.shown().length, page.shown()[0], page.shown().at(-1)], [150, 270, 419])
})

test("an embedded session leaves a reader who scrolled up where they are, with no button over the text", async (t) => {
  const page = embedPage(t, 400)
  page.scroll(8520)
  page.scroll(3000)
  for (let index = 0; index < 5; index++) await page.append()
  assert.equal(page.frame.scrollTop, 3000)
  assert.deepEqual([page.shown().length, page.shown()[0], page.shown().at(-1)], [155, 250, 404])
  assert.equal(button(page.root, /new message/), undefined)

  // Back at the end, the next row takes the old ones away.
  page.scroll(page.frame.scrollHeight - page.frame.clientHeight)
  await page.append()
  assert.deepEqual([page.shown().length, page.shown().at(-1)], [150, 405])
})

test("showing earlier rows moves the frame by what they add", async (t) => {
  const page = embedPage(t, 400)
  page.scroll(8520)
  page.scroll(20)
  let measured = 0
  tags(page.root, "article")[0]!.getBoundingClientRect = () => ({ top: measured++ ? 6020 : 20 })
  await fire(button(page.root, /^Show earlier \(250\)$/)!, "onClick")
  assert.equal(page.shown().length, 300)
  assert.equal(page.frame.scrollTop, 6020)
})

/* Jobs */

const NOW = Date.UTC(2026, 11, 31, 10)
type Job = MachineJobs["queue"][number]
const queued = (index: number, extra: Partial<Job> = {}): Job => ({ project: `job-${index}`, lane: "heavy", submittedAt: NOW - 7_200_000 + index, remote: false, ...extra } as Job)
const machines = [{ id: "m1", name: "Studio" }, { id: "m2", name: "Laptop" }]

function jobsPage(t: TestContext, queue: Job[]) {
  focused.length = 0
  t.mock.timers.enable({ apis: ["Date"], now: NOW })
  const report = (jobs: Job[]) => [{ machineId: "m1", reportedAt: NOW, liveCount: jobs.length, queue: jobs, recent: [], days: [], projects: [] }]
  const reports = vue.shallowRef(report(queue))
  const machineId = vue.ref<string>()
  const formatted: (number | null)[] = []
  let dials: { computers: { jobs: unknown[] }[], active?: string } | undefined
  let tick = () => {}
  const FleetJobs = compile("FleetJobs.vue", {
    useComputerJobs: () => ({ reports, history: vue.shallowRef([]), links: vue.ref(new Map()), loaded: vue.ref(true), status: vue.ref("success"), refresh() {} }),
    useClock: () => vue.ref(new Date(NOW)),
    useComputerScope: () => vue.ref(""),
  }, {
    "@vueuse/core": { useDocumentVisibility: () => vue.ref("visible"), useIntervalFn: (callback: () => void) => { tick = callback; return { pause() {}, resume() {} } } },
    "../../../shared/jobs": { jobUsage },
    "../../../shared/usage-view": { ...usageView, formatDuration: (ms: number | null) => { formatted.push(ms); return usageView.formatDuration(ms) } },
    "./JobDials.vue": { props: ["computers", "now", "active"], setup: (props: typeof dials) => () => { dials = { ...props! }; return null } },
  })
  const root = mount(t, FleetJobs, () => ({ workspace: { id: "w1", machines }, machineId: machineId.value }))
  const rows = () => all(root, node => "onMouseenter" in node.props)
  return {
    root, machineId, formatted, rows,
    dials: () => dials!,
    async report(jobs: Job[]) { reports.value = report(jobs); await settle() },
    async wait(ms: number) { formatted.length = 0; t.mock.timers.tick(ms); tick(); await settle() },
  }
}
const names = (rows: Node[]) => rows.map(node => /job-\d+/.exec(textOf(node))![0])
const jobs = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => `job-${from + index}`)

test("a long queue shows its first 50 jobs and counts them all", async (t) => {
  const page = jobsPage(t, Array.from({ length: 100 }, (_, index) => queued(index, index < 4 ? { startedAt: NOW - 5000 } : {})))
  assert.deepEqual(names(page.rows()), jobs(0, 50))
  assert.match(textOf(page.root), /4 running · 96 queued/)
  assert.equal(page.dials().computers[0]!.jobs.length, 100)
  await fire(page.rows()[7]!, "onMouseenter")
  assert.equal(page.dials().active, "m1:7")
})

test("showing all jobs reveals the rest, moves the focus to the first new one and starts over on another computer", async (t) => {
  const queue = Array.from({ length: 80 }, (_, index) => queued(index))
  const page = jobsPage(t, queue)
  const before = page.rows()
  await fire(button(page.root, /^Show all 80 jobs$/)!, "onClick")
  assert.deepEqual(names(page.rows()), jobs(0, 80))
  assert.equal(button(page.root, /^Show all/), undefined)
  assert.ok(focused.length === 1 && focused[0] === page.rows()[50], "the first new row has the focus")
  assert.ok(before.every((node, index) => node === page.rows()[index]), "the rows on screen stay")

  await page.report([...queue, queued(80)])
  assert.equal(page.rows().length, 81, "a new report keeps the queue open")
  page.machineId.value = "m1"
  await settle()
  assert.equal(page.rows().length, 50)
})

test("a queue of 50 jobs has no button", (t) => {
  const page = jobsPage(t, Array.from({ length: 50 }, (_, index) => queued(index)))
  assert.equal(page.rows().length, 50)
  assert.equal(button(page.root, /^Show all/), undefined)
})

test("each second redraws only the jobs whose times changed", async (t) => {
  // Waits of 7,001 to 7,003 ms are formatted only when their own row is drawn. The first job has run for
  // hours, so its time changes once a minute. The third has too, but its last seconds count down.
  const old = queued(0, { startedAt: NOW - 7_200_000 + 7001 })
  const recent = queued(1, { submittedAt: NOW - 27_002, startedAt: NOW - 20_000, estimateMs: 22_000 })
  const ending = queued(2, { startedAt: NOW - 7_200_000 + 7005, estimateMs: 7_200_000 + 20_000 })
  const page = jobsPage(t, [old, ending, recent])
  const drawn = () => [7001, 7002, 7003].map(wait => page.formatted.filter(ms => ms === wait).length)
  const text = () => textOf(page.rows()[2]!)
  assert.deepEqual(drawn(), [1, 1, 1])
  assert.match(textOf(page.rows()[1]!), /About 27 s left/)
  assert.match(text(), /Running · 20 s.*About 2 s left/)

  await page.wait(1000)
  assert.deepEqual(drawn(), [0, 1, 1])
  assert.match(textOf(page.rows()[1]!), /About 26 s left/)
  assert.match(text(), /Running · 21 s.*About 1 s left/)
  await page.wait(1000)
  assert.match(text(), /Running · 22 s.*Est\. run 22 s/)
  await page.wait(60_000)
  assert.deepEqual(drawn(), [1, 1, 1], "a new minute redraws the first job")

  await page.report([{ ...old, project: "job-9" }, ending, recent])
  assert.deepEqual(names(page.rows()), ["job-9", "job-2", "job-1"])
})

/* The embed in a real browser */

const chrome = process.env.CHROME_PATH
  ?? globSync(join(homedir(), ".cache/ms-playwright/chromium_headless_shell-*/*/{chrome-headless-shell,headless_shell}")).filter(existsSync).sort().at(-1)

// What Nuxt gives the embed, with one paired computer. `push` streams to the open session.
const NUXT = `
import { ref, computed } from "vue"
const machine = { id: "m1", label: "Studio", scopes: ["read"], status: { state: "open" }, lastAnsweredAt: null }
export const link = { push: null }
const connection = { subscribe(_, handler) { link.push = handler; return () => {} }, cursor: () => null }
const machines = { machines: ref([machine]), ready: ref(true), selectedId: ref("m1"), selected: computed(() => machine), pairing: ref(null), networkAccess: ref(null), checks: { writtenToShownMs: [] }, load: async () => {}, answered() {}, connection: () => connection }
export const useLinkMachines = () => machines
export const useLinkSessionList = () => ({ sessions: ref([{ id: "claude:abc", tool: "claude", lastActivity: 0 }]), cachedAt: ref(1), error: ref(null), loading: ref(false), refresh() {} })
export const useLinkTraces = () => ({ items: ref([]) })
export const useRoute = () => ({ query: { session: "claude:abc" } })
export const useRuntimeConfig = () => ({ public: { linkEmbedOrigins: "https://drop.example" } })
export { useLinkSession } from "${join(ROOT, "app/composables/useLinkSession.ts")}"
`
const PAGE = `
import { createApp } from "vue"
import { link } from "test:nuxt"
import LinkEmbed from "${join(ROOT, "app/components/everyplace/link/LinkEmbed.vue")}"
const report = result => fetch("/result", { method: "POST", body: JSON.stringify(result) })
addEventListener("error", event => report({ error: event.message + String(event.error?.stack) }))
const frames = async n => { while (n--) await new Promise(done => requestAnimationFrame(() => setTimeout(done))) }
const message = i => ({ role: "assistant", at: 1e12 + i, text: "Row " + i + ". " + "Some text that wraps. ".repeat(i % 5 * 6), tools: [], results: [] })
let seq = 0
async function stream(count) {
  while (count--) {
    link.push({ kind: "event", seq: ++seq, data: { type: "message", message: message(49 + seq) } })
    if (count % 5 === 0) await frames(1)
  }
  await frames(3)
}
const rows = () => [...document.querySelectorAll("article")]
const number = row => Number(/Row (\\d+)/.exec(row.textContent)[1])
function look() {
  const first = rows().find(row => row.getBoundingClientRect().bottom > 0)
  return { rows: rows().length, last: number(rows().at(-1)), fromEnd: Math.round(document.documentElement.scrollHeight - innerHeight - scrollY), reading: number(first), at: Math.round(first.getBoundingClientRect().top), button: /new message/.test(document.body.innerText) }
}
async function run() {
  createApp(LinkEmbed).component("UiIcon", { render: () => null }).component("UiButton", { props: ["label"], template: "", render() { return this.label } }).mount("#app")
  await frames(2)
  link.push({ kind: "snapshot", seq: 0, data: { messages: Array.from({ length: 50 }, (_, i) => message(i)) } })
  await stream(300)
  const following = look()
  scrollBy(0, -3000)
  await frames(3)
  const before = look()
  await stream(60)
  const after = look()
  scrollTo(0, document.documentElement.scrollHeight)
  await frames(3)
  await stream(20)
  const back = look()
  const earlier = []
  for (const top of [0, 12]) {
    scrollTo(0, top)
    await frames(3)
    const row = rows()[0], was = row.getBoundingClientRect().top
    ;[...document.querySelectorAll("button")].find(item => /^Show earlier/.test(item.textContent)).click()
    await frames(3)
    earlier.push({ rows: rows().length, moved: Math.round(row.getBoundingClientRect().top - was) })
  }
  return { following, before, after, back, earlier }
}
run().catch(error => ({ error: String(error.stack) })).then(report)
`

async function bundle() {
  const nuxt = [...NUXT.matchAll(/export (?:const|\{) (use\w+)/g)].map(match => match[1]!)
  const { outputFiles } = await build({
    stdin: { contents: PAGE, resolveDir: ROOT }, bundle: true, write: false, format: "iife", logLevel: "error",
    define: { "import.meta.server": "false", "import.meta.client": "true", "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "nuxt", setup(api) {
      api.onResolve({ filter: /^test:nuxt$|\/useLinkMachines$/ }, () => ({ path: "nuxt", namespace: "test" }))
      api.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: NUXT, resolveDir: ROOT }))
      api.onLoad({ filter: /\/app\/.*\.(vue|ts)$/ }, ({ path }) => {
        const code = path.endsWith(".vue") ? compileSfc(path) : readFileSync(path, "utf8")
        const own = (name: string) => !code.includes(`function ${name}(`)
        return { contents: autoImport(code, AUTO_IMPORTS, "vue") + autoImport(code, nuxt.filter(own), "test:nuxt") + code, loader: "ts", resolveDir: dirname(path) }
      })
    } }],
  })
  return outputFiles[0]!.text
}

type Look = { rows: number, last: number, fromEnd: number, reading: number, at: number, button: boolean }
type Result = { error?: string, following: Look, before: Look, after: Look, back: Look, earlier: { rows: number, moved: number }[] }

test("in Chromium the embed follows after rows leave, and holds a reader's place", { skip: !chrome && "no Chromium on this computer", timeout: 30_000 }, async (t) => {
  const script = await bundle()
  const { promise, resolve } = Promise.withResolvers<Result>()
  const server = createServer((request, response) => {
    if (request.method === "POST") {
      let body = ""
      request.on("data", (chunk) => { body += chunk }).on("end", () => { response.end(); resolve(JSON.parse(body) as Result) })
    } else if (request.url === "/page.js") response.setHeader("content-type", "text/javascript").end(script)
    else response.setHeader("content-type", "text/html").end('<!doctype html><meta charset="utf-8"><div id="app"></div><script src="/page.js"></script>')
  })
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready))
  const profile = mkdtempSync(join(tmpdir(), "everyplace-chromium-"))
  const browser = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-gpu", "--password-store=basic", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=600,480", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`], { stdio: "ignore" })
  const closed = new Promise(done => browser.once("close", done))
  t.after(async () => {
    browser.kill("SIGKILL")
    await closed
    server.closeAllConnections()
    server.close()
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const { error, following, before, after, back, earlier } = await promise
  assert.equal(error, undefined)
  assert.deepEqual([following.rows, following.last, following.fromEnd], [150, 349, 0], "it follows the newest row")
  assert.ok(before.fromEnd > 2000, "the reader scrolled up")
  assert.deepEqual([after.rows, after.last], [210, 409], "no row leaves under the reader")
  assert.deepEqual([after.reading, after.at], [before.reading, before.at], "the reader's row stays in place")
  assert.equal(after.button, false)
  assert.deepEqual([back.rows, back.last, back.fromEnd], [150, 429, 0], "at the end it follows again")
  assert.deepEqual(earlier, [{ rows: 300, moved: 0 }, { rows: 430, moved: 0 }])
})
