import { strict as assert } from "node:assert"
import { existsSync, readFileSync, statSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import sharp from "sharp"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as landingCopy from "../app/components/landing/copy.ts"

const SCENES = ["desk", "empty", "work", "personal", "both", "closed", "box"] as const

interface WebpDimensions {
  width: number
  height: number
}

function parseWebpHeader(buf: Buffer): WebpDimensions {
  assert.ok(buf.length >= 30, "webp file must be at least 30 bytes")
  assert.equal(buf.subarray(0, 4).toString("ascii"), "RIFF", "missing RIFF header")
  assert.equal(buf.subarray(8, 12).toString("ascii"), "WEBP", "missing WEBP signature")
  const chunk = buf.subarray(12, 16).toString("ascii")
  if (chunk === "VP8X") {
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16))
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16))
    return { width, height }
  }
  if (chunk === "VP8 ") {
    const width = buf.readUInt16LE(26) & 0x3fff
    const height = buf.readUInt16LE(28) & 0x3fff
    return { width, height }
  }
  if (chunk === "VP8L") {
    const bits = buf.readUInt32LE(21)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >> 14) & 0x3fff) + 1
    return { width, height }
  }
  assert.fail(`unexpected WebP chunk type: ${chunk}`)
}

test("all 28 public/table scene WebP files have valid RIFF/WEBP headers, exact dimensions, and meet byte budgets", async () => {
  let totalBytes = 0
  let deskDayBytes = 0
  let count = 0

  for (const scene of SCENES) {
    for (const theme of ["day", "night"] as const) {
      const variants = [
        { file: `${scene}-${theme}.webp`, width: 1920, height: 1566 },
        { file: `${scene}-${theme}-s.webp`, width: 800, height: 1305 },
      ]
      for (const variant of variants) {
        const fileUrl = new URL(`../public/table/${variant.file}`, import.meta.url)
        assert.equal(existsSync(fileUrl), true, `missing ${variant.file}`)
        const buf = readFileSync(fileUrl)
        const size = statSync(fileUrl).size
        assert.ok(size > 0, `${variant.file} must be non-empty`)
        assert.equal(buf.length, size)

        const header = parseWebpHeader(buf)
        assert.equal(header.width, variant.width, `${variant.file} header width`)
        assert.equal(header.height, variant.height, `${variant.file} header height`)

        const meta = await sharp(buf).metadata()
        assert.equal(meta.format, "webp", `${variant.file} sharp format`)
        assert.equal(meta.width, variant.width, `${variant.file} decoded width`)
        assert.equal(meta.height, variant.height, `${variant.file} decoded height`)

        totalBytes += size
        if (variant.file === "desk-day.webp") deskDayBytes = size
        count++
      }
    }
  }

  assert.equal(count, 28, "expected exactly 28 scene WebP assets")
  assert.ok(totalBytes < 850_000, `total scene WebP bytes (${totalBytes}) must be < 850,000`)
  assert.ok(deskDayBytes < 55_000, `desk-day.webp (${deskDayBytes}) must be < 55,000`)

  // Codex logo icon in public/table/ must remain untouched at 72x72.
  const codexMeta = await sharp(readFileSync(new URL("../public/table/codex.webp", import.meta.url))).metadata()
  assert.equal(codexMeta.width, 72)
  assert.equal(codexMeta.height, 72)
})

interface VNodeStub {
  tag?: string
  props: Record<string, unknown>
  children: VNodeStub[]
  parent: VNodeStub | null
}

function collectByTag(root: VNodeStub, tag: string, out: VNodeStub[] = []): VNodeStub[] {
  if (root.tag === tag) out.push(root)
  for (const child of root.children) collectByTag(child, tag, out)
  return out
}

function createStubRenderer(onPatch?: (el: VNodeStub, key: string, next: unknown) => void) {
  const make = (tag?: string): VNodeStub => {
    const node: VNodeStub = { tag, props: {}, children: [], parent: null }
    if (tag === "canvas") {
      Object.assign(node, {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }),
      })
    }
    return node
  }
  const insert = (child: VNodeStub, parent: VNodeStub, anchor?: VNodeStub | null) => {
    if (child.parent) {
      const i = child.parent.children.indexOf(child)
      if (i >= 0) child.parent.children.splice(i, 1)
    }
    child.parent = parent
    const idx = anchor ? parent.children.indexOf(anchor) : -1
    if (idx >= 0) parent.children.splice(idx, 0, child)
    else parent.children.push(child)
  }
  return vue.createRenderer<VNodeStub, VNodeStub>({
    createElement: (tag: string) => make(tag),
    createText: () => make(),
    createComment: () => make(),
    setText() {},
    setElementText() {},
    patchProp(el, key, _prev, next) {
      el.props[key] = next
      onPatch?.(el, key, next)
    },
    insert,
    insertStaticContent(_content, parent, anchor) {
      const node = make("static")
      insert(node, parent, anchor)
      return [node, node]
    },
    remove(child) {
      if (!child.parent) return
      const i = child.parent.children.indexOf(child)
      if (i >= 0) child.parent.children.splice(i, 1)
      child.parent = null
    },
    parentNode: node => node.parent,
    nextSibling(node) {
      if (!node.parent) return null
      const i = node.parent.children.indexOf(node)
      return i >= 0 ? (node.parent.children[i + 1] ?? null) : null
    },
  })
}

function compileTable(options: {
  visibility: vue.Ref<DocumentVisibilityState>
  listeners: Map<string, Set<(event: unknown) => void>>
  pauseCalls: boolean[]
  pointCalls: Array<[number, number]>
  showCalls: string[]
}) {
  const source = readFileSync(new URL("../app/components/landing/Table.vue", import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename: "Table.vue" }).descriptor, { id: "Table.vue", inlineTemplate: true })
  const { code } = transformSync(script.content, { loader: "ts", format: "cjs" })
  const mod: { exports: { default?: vue.Component } } = { exports: {} }

  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "@vueuse/core") {
      return {
        useDocumentVisibility: () => options.visibility,
        usePreferredReducedMotion: () => vue.ref("no-preference"),
        useResizeObserver() {},
        useEventListener(targetOrEvent: unknown, eventOrHandler: unknown, maybeHandler?: unknown) {
          const eventName = typeof targetOrEvent === "string" ? targetOrEvent : String(eventOrHandler)
          const handler = typeof targetOrEvent === "string" ? eventOrHandler : maybeHandler
          if (typeof handler !== "function") return
          let set = options.listeners.get(eventName)
          if (!set) {
            set = new Set()
            options.listeners.set(eventName, set)
          }
          set.add(Reflect.get({ handler }, "handler"))
        },
      }
    }
    if (name === "./light") {
      return {
        createLight: () => ({
          show(pic: { key: string }) { options.showCalls.push(pic.key) },
          resize() {},
          point(x: number, y: number) { options.pointCalls.push([x, y]) },
          leave() {},
          pause(value: boolean) { options.pauseCalls.push(value) },
          destroy() {},
        }),
      }
    }
    return {}
  }

  new Function("require", "module", code)(load, mod)
  return mod.exports.default!
}

function makeFakeImageElement(name: string): unknown {
  const FakeImage = Reflect.get(globalThis, "HTMLImageElement")
  const proto = typeof FakeImage === "function" ? FakeImage.prototype : Object.prototype
  const img = Object.create(proto)
  Object.assign(img, {
    currentSrc: `/table/${name}.webp`,
    complete: true,
    naturalWidth: 1920,
    dataset: { name },
  })
  return img
}

function mountTableFixture(t: test.TestContext, initial: {
  scene?: (typeof SCENES)[number]
  night?: boolean
  covered?: boolean
  visibility?: DocumentVisibilityState
} = {}) {
  const prevHtmlImage = Reflect.get(globalThis, "HTMLImageElement")
  if (typeof prevHtmlImage !== "function") {
    class FakeHTMLImageElement {}
    Reflect.set(globalThis, "HTMLImageElement", FakeHTMLImageElement)
    t.after(() => { Reflect.set(globalThis, "HTMLImageElement", prevHtmlImage) })
  }

  const visibility = vue.ref<DocumentVisibilityState>(initial.visibility ?? "visible")
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const pauseCalls: boolean[] = []
  const pointCalls: Array<[number, number]> = []
  const showCalls: string[] = []
  const TableComp = compileTable({ visibility, listeners, pauseCalls, pointCalls, showCalls })

  const scene = vue.ref<(typeof SCENES)[number]>(initial.scene ?? "desk")
  const night = vue.ref(initial.night ?? false)
  const covered = vue.ref(initial.covered ?? false)
  const dark = vue.ref<boolean | undefined>(undefined)
  let exposed: { prefetchOpposite?: () => void } | null = null

  const root: VNodeStub = { tag: "root", props: {}, children: [], parent: null }
  const renderer = createStubRenderer((el, key, next) => {
    if (key === "class" && next === "frame") {
      Object.assign(el, {
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }),
      })
    }
    if (el.tag === "canvas" && !Reflect.has(el, "getBoundingClientRect")) {
      Object.assign(el, {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }),
      })
    }
  })

  const app = renderer.createApp({
    render: () => vue.h(TableComp, {
      ref(inst: unknown) {
        if (inst && typeof inst === "object") exposed = Reflect.get({ inst }, "inst")
      },
      scene: scene.value,
      night: night.value,
      covered: covered.value,
      dark: dark.value,
      "onUpdate:dark"(value: boolean) { dark.value = value },
    }),
  })
  app.config.warnHandler = () => {}
  app.mount(root)
  t.after(() => app.unmount())

  const requestedNames = () => collectByTag(root, "img").map(img => String(img.props["data-name"]))
  const emitLoad = async (name: string) => {
    const img = collectByTag(root, "img").find(node => node.props["data-name"] === name)
    assert.ok(img, `expected img[data-name="${name}"] to be rendered`)
    const onLoad = img.props.onLoad
    assert.equal(typeof onLoad, "function")
    if (typeof onLoad === "function") onLoad({ target: makeFakeImageElement(name) })
    await vue.nextTick()
  }
  const emitEvent = (name: string, payload: unknown = {}) => {
    for (const fn of listeners.get(name) ?? []) fn(payload)
  }

  return {
    scene,
    night,
    covered,
    dark,
    visibility,
    pauseCalls,
    pointCalls,
    showCalls,
    getExposed: () => exposed,
    requestedNames,
    emitLoad,
    emitEvent,
  }
}

test("Table.vue defers opposite-theme and next-scene fetch on hero load, prefetches on demand, and scrolls active theme only", async (t) => {
  const fx = mountTableFixture(t)
  await vue.nextTick()

  // Initial hero renders ONLY desk-day.
  assert.deepEqual(fx.requestedNames(), ["desk-day"])

  // After desk-day finishes loading, STILL only 1 image (no eager desk-night or empty-day).
  await fx.emitLoad("desk-day")
  assert.deepEqual(fx.requestedNames(), ["desk-day"])
  assert.equal(fx.dark.value, false)

  // Calling exposed prefetchOpposite() lazily requests desk-night without touching empty-day.
  const exposed = fx.getExposed()
  assert.equal(typeof exposed?.prefetchOpposite, "function")
  exposed?.prefetchOpposite?.()
  await vue.nextTick()
  assert.deepEqual(fx.requestedNames(), ["desk-day", "desk-night"])

  // Starting scroll prefetches 1-ahead active theme (empty-day), never empty-night.
  fx.emitEvent("scroll")
  await vue.nextTick()
  assert.deepEqual(fx.requestedNames(), ["desk-day", "desk-night", "empty-day"])
})

test("Table.vue loads opposite theme immediately on toggle without hover and downloads only 7 active-theme scenes on full scroll", async (t) => {
  // Toggle without prior hover/prefetch.
  const toggleFx = mountTableFixture(t)
  await vue.nextTick()
  await toggleFx.emitLoad("desk-day")
  assert.deepEqual(toggleFx.requestedNames(), ["desk-day"])

  toggleFx.night.value = true
  await vue.nextTick()
  assert.deepEqual(toggleFx.requestedNames(), ["desk-day", "desk-night"])
  assert.equal(toggleFx.dark.value, false, "dark waits until desk-night finishes loading")

  await toggleFx.emitLoad("desk-night")
  assert.equal(toggleFx.dark.value, true, "dark switches once desk-night loads")
  assert.deepEqual(toggleFx.requestedNames(), ["desk-day", "desk-night"], "hero toggle without scroll does not prefetch empty-night")

  // Full scroll through all 7 scenes stays strictly on active theme (7 images, 0 night images).
  const scrollFx = mountTableFixture(t)
  await vue.nextTick()
  await scrollFx.emitLoad("desk-day")
  scrollFx.emitEvent("scroll")
  await vue.nextTick()

  for (const nextScene of SCENES.slice(1)) {
    scrollFx.scene.value = nextScene
    await vue.nextTick()
    await scrollFx.emitLoad(`${nextScene}-day`)
  }
  const names = scrollFx.requestedNames()
  assert.deepEqual(names, SCENES.map(s => `${s}-day`))
  assert.equal(names.some(name => name.endsWith("-night")), false, "scrolling must never eagerly fetch opposite-theme scenes")
})

test("Table.vue pauses WebGL light when document is hidden or table is covered and resumes cleanly on visible", async (t) => {
  const fx = mountTableFixture(t)
  await vue.nextTick()
  assert.deepEqual(fx.pauseCalls, [])

  // Tab hidden pauses WebGL and ignores pointermove.
  fx.visibility.value = "hidden"
  await vue.nextTick()
  assert.deepEqual(fx.pauseCalls, [true])
  fx.emitEvent("pointermove", { pointerType: "mouse", clientX: 500, clientY: 300 })
  assert.equal(fx.pointCalls.length, 0)

  // Tab visible resumes WebGL cleanly.
  fx.visibility.value = "visible"
  await vue.nextTick()
  assert.deepEqual(fx.pauseCalls, [true, false])
  fx.emitEvent("pointermove", { pointerType: "mouse", clientX: 500, clientY: 300 })
  assert.equal(fx.pointCalls.length, 1)

  // Covered pauses; visibility flapping while covered must not resume WebGL prematurely.
  fx.covered.value = true
  await vue.nextTick()
  assert.deepEqual(fx.pauseCalls, [true, false, true])

  fx.visibility.value = "hidden"
  await vue.nextTick()
  fx.visibility.value = "visible"
  await vue.nextTick()
  assert.deepEqual(fx.pauseCalls, [true, false, true], "must remain paused while covered")

  // Uncovering while visible resumes.
  fx.covered.value = false
  await vue.nextTick()
  assert.deepEqual(fx.pauseCalls, [true, false, true, false])

  // Opening directly in a hidden background tab pauses immediately on mount.
  const hiddenFx = mountTableFixture(t, { visibility: "hidden" })
  await vue.nextTick()
  assert.deepEqual(hiddenFx.pauseCalls, [true])
  hiddenFx.visibility.value = "visible"
  await vue.nextTick()
  assert.deepEqual(hiddenFx.pauseCalls, [true, false])
})

test("Home.vue caches sheet and section offsets across scroll ticks, recomputes on resize/ResizeObserver, and triggers opposite-theme prefetch", async (t) => {
  const prevRaf = globalThis.requestAnimationFrame
  const prevInnerHeight = Reflect.get(globalThis, "innerHeight")
  const prevScrollY = Reflect.get(globalThis, "scrollY")
  const prevScrollTo = Reflect.get(globalThis, "scrollTo")

  let rafQueue: Array<FrameRequestCallback> = []
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  }
  const flushRaf = () => {
    const batch = rafQueue
    rafQueue = []
    for (const cb of batch) cb(performance.now())
  }

  let currentScrollY = 0
  let currentInnerHeight = 1000
  Object.defineProperty(globalThis, "innerHeight", { configurable: true, get: () => currentInnerHeight })
  Object.defineProperty(globalThis, "scrollY", { configurable: true, get: () => currentScrollY })
  Reflect.set(globalThis, "scrollTo", (opts: { top?: number }) => {
    if (typeof opts?.top === "number") currentScrollY = opts.top
  })

  t.after(() => {
    globalThis.requestAnimationFrame = prevRaf
    if (prevInnerHeight === undefined) Reflect.deleteProperty(globalThis, "innerHeight")
    else Object.defineProperty(globalThis, "innerHeight", { configurable: true, value: prevInnerHeight, writable: true })
    if (prevScrollY === undefined) Reflect.deleteProperty(globalThis, "scrollY")
    else Object.defineProperty(globalThis, "scrollY", { configurable: true, value: prevScrollY, writable: true })
    Reflect.set(globalThis, "scrollTo", prevScrollTo)
  })

  const source = readFileSync(new URL("../app/components/landing/Home.vue", import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename: "Home.vue" }).descriptor, { id: "Home.vue", inlineTemplate: true })
  const { code } = transformSync(script.content, { loader: "ts", format: "cjs" })
  const mod: { exports: { default?: vue.Component } } = { exports: {} }

  const listeners = new Map<string, Set<() => void>>()
  const resizeObservers: Array<{ target: unknown; cb: (entries: Array<{ contentRect: { height: number } }>) => void }> = []
  let prefetchOppositeCalls = 0
  let lastTableProps: { scene?: string; night?: boolean; covered?: boolean } = {}

  const FakeTable = vue.defineComponent({
    name: "Table",
    props: ["scene", "night", "covered", "dark"],
    emits: ["update:dark"],
    setup(props, { expose }) {
      expose({
        prefetchOpposite() {
          prefetchOppositeCalls++
        },
      })
      return () => {
        lastTableProps = { scene: props.scene, night: props.night, covered: props.covered }
        return null
      }
    },
  })

  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "./copy") return landingCopy
    if (name === "./Table.vue") return { __esModule: true, default: FakeTable }
    if (name === "../../composables/useClock") {
      return { useClock: () => vue.ref(new Date(2026, 5, 1, 12, 0, 0)) }
    }
    if (name === "@vueuse/core") {
      return {
        useClipboard: () => ({ copy() {}, copied: vue.ref(false) }),
        useMounted: () => vue.ref(true),
        useEventListener(event: string | string[], handler: () => void) {
          const list = Array.isArray(event) ? event : [event]
          for (const item of list) {
            let set = listeners.get(item)
            if (!set) {
              set = new Set()
              listeners.set(item, set)
            }
            set.add(handler)
          }
        },
        useResizeObserver(target: unknown, cb: (entries: Array<{ contentRect: { height: number } }>) => void) {
          resizeObservers.push({ target, cb })
        },
      }
    }
    return {}
  }

  const globals: Record<string, unknown> = {
    useRequestURL: () => new URL("https://everyplace.example"),
    useHead() {},
    prioritizeText() {},
    injectHead: () => ({}),
  }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  const HomeComp = mod.exports.default!

  // Track layout reads on fake DOM nodes.
  const counts = {
    querySelector: 0,
    querySelectorAll: 0,
    sheetRect: 0,
    offsetTop: 0,
    offsetHeight: 0,
  }
  let layout = {
    hero: { top: 0, height: 1700 },
    repeat: { top: 700, height: 2300 },
    demo: { top: 2000, height: 2300 },
    drawers: { top: 3300, height: 2300 },
    ways: { top: 4600, height: 2300 },
    sheet: { top: 5900, height: 1500 },
    close: { top: 7400, height: 2250 },
  }

  const sectionNodes: VNodeStub[] = []
  let sheetNode: VNodeStub | null = null
  const root: VNodeStub = { tag: "root", props: {}, children: [], parent: null }

  const renderer = createStubRenderer((el, key, next) => {
    if (key === "data-section" && typeof next === "string") {
      sectionNodes.push(el)
      Object.defineProperty(el, "dataset", { configurable: true, value: { section: next } })
      Object.defineProperty(el, "offsetTop", {
        configurable: true,
        get() {
          counts.offsetTop++
          const entry = Reflect.get(layout, next)
          return entry ? entry.top : 0
        },
      })
      Object.defineProperty(el, "offsetHeight", {
        configurable: true,
        get() {
          counts.offsetHeight++
          const entry = Reflect.get(layout, next)
          return entry ? entry.height : 0
        },
      })
      if (next === "sheet") {
        sheetNode = el
        Object.assign(el, {
          getBoundingClientRect() {
            counts.sheetRect++
            const top = layout.sheet.top - currentScrollY
            const bottom = top + layout.sheet.height
            return { top, bottom, left: 0, right: 1200, width: 1200, height: layout.sheet.height, x: 0, y: top, toJSON: () => ({}) }
          },
        })
      }
    }
    if (el.tag === "main" && !Reflect.has(el, "querySelector")) {
      Object.assign(el, {
        offsetHeight: 9650,
        querySelector(selector: string) {
          counts.querySelector++
          return selector === ".sheet" ? sheetNode : null
        },
        querySelectorAll(selector: string) {
          counts.querySelectorAll++
          return selector === "[data-section]" ? sectionNodes : []
        },
      })
    }
  })

  const app = renderer.createApp({ render: () => vue.h(HomeComp) })
  app.config.warnHandler = () => {}
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  assert.equal(counts.querySelectorAll, 1, "sections queried once on mount")
  assert.equal(counts.sheetRect, 1, "sheet rect measured once on mount")
  assert.equal(counts.offsetTop, 7, "7 section offsetTop reads on mount")
  assert.equal(counts.offsetHeight, 7, "7 section offsetHeight reads on mount")
  assert.equal(lastTableProps.scene, "desk")
  assert.equal(lastTableProps.covered, false)

  const emitWindow = (name: string) => {
    for (const fn of listeners.get(name) ?? []) fn()
  }

  const mountQuerySelector = counts.querySelector
  assert.ok(mountQuerySelector <= 1, "at most 1 querySelector call on mount")

  // 100 scroll ticks across the full page must perform ZERO additional DOM queries or layout reads.
  const scrollPositions = [0, 750, 2100, 3400, 4700, 6100, 7600]
  for (let i = 0; i < 100; i++) {
    currentScrollY = scrollPositions[i % scrollPositions.length]!
    emitWindow("scroll")
    flushRaf()
  }
  await vue.nextTick()

  assert.equal(counts.querySelector, mountQuerySelector, "0 extra querySelector calls across 100 scroll ticks")
  assert.equal(counts.querySelectorAll, 1, "0 extra querySelectorAll calls across 100 scroll ticks")
  assert.equal(counts.sheetRect, 1, "0 extra getBoundingClientRect calls across 100 scroll ticks")
  assert.equal(counts.offsetTop, 7, "0 extra offsetTop reads across 100 scroll ticks")
  assert.equal(counts.offsetHeight, 7, "0 extra offsetHeight reads across 100 scroll ticks")

  // Verify scroll transitions update Table props accurately from cached offsets.
  currentScrollY = 2100
  emitWindow("scroll")
  flushRaf()
  await vue.nextTick()
  assert.equal(lastTableProps.scene, "empty")
  assert.equal(lastTableProps.covered, false)

  currentScrollY = 6100
  emitWindow("scroll")
  flushRaf()
  await vue.nextTick()
  assert.equal(lastTableProps.covered, true, "sheet covers viewport at scrollY=6100")

  // Resize recomputes cached offsets once; subsequent scroll ticks perform 0 extra reads.
  layout = {
    ...layout,
    sheet: { top: 6200, height: 1800 },
    close: { top: 8000, height: 2250 },
  }
  emitWindow("resize")
  flushRaf()
  await vue.nextTick()

  assert.equal(counts.sheetRect, 2, "resize recomputes sheet rect once")
  assert.equal(counts.offsetTop, 14, "resize recomputes all 7 section offsetTop values")
  assert.equal(counts.offsetHeight, 14, "resize recomputes all 7 section offsetHeight values")

  // At scrollY=6100 with sheet now starting at 6200, sheet no longer covers viewport.
  assert.equal(lastTableProps.covered, false)

  // Scroll after resize uses cached values with 0 additional layout reads.
  currentScrollY = 6300
  emitWindow("scroll")
  flushRaf()
  await vue.nextTick()
  assert.equal(lastTableProps.covered, true)
  assert.equal(counts.sheetRect, 2)
  assert.equal(counts.offsetTop, 14)

  // ResizeObserver height change on .sheet (e.g. FAQ <details> toggle) recomputes layout metrics.
  layout = {
    ...layout,
    sheet: { top: 6200, height: 2200 },
    close: { top: 8400, height: 2250 },
  }
  const sheetObserver = resizeObservers[0]
  assert.ok(sheetObserver, "expected ResizeObserver on sheet")
  sheetObserver.cb([{ contentRect: { height: 2200 } }])
  flushRaf()
  await vue.nextTick()
  assert.equal(counts.sheetRect, 3, "ResizeObserver recomputes sheet rect when height changes")
  assert.equal(counts.offsetTop, 21, "ResizeObserver recomputes section offsets when height changes")

  // Hovering/focusing Personal switch or lamp triggers Table.prefetchOpposite(); hovering active Work does not.
  const buttons = collectByTag(root, "button")
  const workBtn = buttons[0]
  const personalBtn = buttons[1]
  const lampBtn = buttons.find(btn => btn.props.class === "lamp")
  assert.ok(workBtn && personalBtn && lampBtn, "expected Work, Personal, and lamp buttons")

  const callHandler = (btn: VNodeStub, prop: string) => {
    const fn = btn.props[prop]
    assert.equal(typeof fn, "function", `expected ${prop} handler`)
    if (typeof fn === "function") fn()
  }

  // Already in Work (night=false): hovering/focusing Work does not call prefetchOpposite.
  callHandler(workBtn, "onPointerenter")
  callHandler(workBtn, "onFocus")
  assert.equal(prefetchOppositeCalls, 0)

  // Hovering/focusing Personal calls prefetchOpposite.
  callHandler(personalBtn, "onPointerenter")
  callHandler(personalBtn, "onFocus")
  assert.equal(prefetchOppositeCalls, 2)

  // Hovering/focusing desk lamp calls prefetchOpposite.
  callHandler(lampBtn, "onPointerenter")
  callHandler(lampBtn, "onFocus")
  assert.equal(prefetchOppositeCalls, 4)
})
