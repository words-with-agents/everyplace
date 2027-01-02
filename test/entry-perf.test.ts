import { strict as assert } from "node:assert"
import { existsSync, globSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { createToastBus } from "../app/composables/useToast.ts"
import { createLight, IDLE_FRAME_MS, type Picture } from "../app/components/landing/light.ts"
import { rewriteViteHubUIConfig } from "../scripts/vitehub-ui-defer-motion.ts"

test("entry avoids eager motion, toast, and auth modules", () => {
  assert.equal(existsSync(new URL("../app/plugins/motion.client.ts", import.meta.url)), false)
  assert.equal(existsSync(new URL("../app/plugins/toaster.ts", import.meta.url)), false)

  const appSource = readFileSync(new URL("../app/app.vue", import.meta.url), "utf8")
  assert.ok(appSource.includes("<LazyAccountSignIn"), "app.vue should render LazyAccountSignIn")
  assert.equal(appSource.includes("<AccountSignIn"), false, "app.vue must not eagerly render AccountSignIn")
  assert.equal(/\bconst\s+\$auth\s*=\s*useAuthClient\b/.test(appSource), false, "app.vue must not call useAuthClient eagerly")
  assert.ok(appSource.includes('import("vite-hub/auth/vue")'), "logout should load auth client on demand")

  const uiAppSource = readFileSync(new URL("../app/components/ui/App.vue", import.meta.url), "utf8")
  assert.equal(uiAppSource.includes("@ui-sdk/vue/toast"), false, "UiApp.vue must not statically import @ui-sdk/vue/toast")
  assert.ok(uiAppSource.includes("<LazyUiToastHost"), "UiApp.vue should lazy-mount ToastHost")

  const workspaceSource = readFileSync(new URL("../app/components/Workspace.vue", import.meta.url), "utf8")
  assert.ok(workspaceSource.includes('import("vite-hub/ui/motion/core")'), "Workspace.vue should lazy-load motion core")
  assert.ok(workspaceSource.includes("installMotion(root, { effects: [panelEffect] })"), "Workspace.vue should scope installMotion to the rail root")
  assert.equal(workspaceSource.includes("<UiModal"), false, "Workspace.vue must lazy-load UiModal")
  assert.ok(workspaceSource.includes("<LazyUiModal"), "Workspace.vue should use LazyUiModal")

  assert.match(workspaceSource, /label="Update ready"[^>]*@click="confirmUpdate\(\)"/)
  assert.match(workspaceSource, /if \(window\.confirm\("[^"]*unsaved changes[^"]*"\)\) reloadNuxtApp\(\)/, "reload confirmation must work after lazy chunks expire")

  const copyButtonSource = readFileSync(new URL("../app/components/ui/CopyButton.vue", import.meta.url), "utf8")
  assert.equal(copyButtonSource.includes("<UiModal"), false, "CopyButton.vue must lazy-load UiModal")
  assert.ok(copyButtonSource.includes("<LazyUiModal"), "CopyButton.vue should use LazyUiModal")
})

test("nuxt config swaps @vite-hub/ui eager plugin for deferred motion and strips static motion imports from config chunk", () => {
  const nuxtConfig = readFileSync(new URL("../nuxt.config.ts", import.meta.url), "utf8")
  assert.ok(nuxtConfig.includes("/@vite-hub/ui/dist/runtime/nuxt-plugin.js"), "nuxt.config.ts should match @vite-hub/ui nuxt-plugin")
  assert.ok(nuxtConfig.includes("scripts/vitehub-ui-deferred.ts"), "nuxt.config.ts should swap in vitehub-ui-deferred.ts")
  assert.equal(existsSync(new URL("../app/plugins/vitehub-ui-deferred.ts", import.meta.url)), false, "deferred plugin must live outside app/plugins so Nuxt does not auto-register it twice")
  assert.ok(nuxtConfig.includes('"app:resolve"'), "nuxt.config.ts should perform the plugin swap in app:resolve after modules:done")
  assert.ok(nuxtConfig.includes("viteHubUIDeferMotionPlugin()"), "nuxt.config.ts should register viteHubUIDeferMotionPlugin")

  const pluginSource = readFileSync(new URL("../scripts/vitehub-ui-deferred.ts", import.meta.url), "utf8")
  assert.ok(pluginSource.includes("createViteHubUIWithDeferredMotion"), "deferred plugin should use createViteHubUIWithDeferredMotion")
  assert.equal(/\bcreateViteHubUI\(/.test(pluginSource), false, "deferred plugin must not call eager createViteHubUI")
  assert.ok(pluginSource.includes("motion: false"), "deferred plugin should keep global document motion off by default")
  assert.ok(pluginSource.includes("provideRelativeNow"), "deferred plugin should keep RelativeTime hydration support")

  const configChunks = globSync("node_modules/@vite-hub/ui/dist/config-*.js", { cwd: new URL("..", import.meta.url) })
  assert.ok(configChunks.length >= 1, "expected @vite-hub/ui config chunk in node_modules")
  for (const rel of configChunks) {
    const raw = readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")
    const rewritten = rewriteViteHubUIConfig(raw)
    assert.ok(rewritten, `${rel} should be rewritten by rewriteViteHubUIConfig`)
    assert.equal(/from\s+["']\.\/motion-core-/.test(rewritten), false, "rewritten config chunk must not statically import motion-core")
    assert.equal(/from\s+["']\.\/motion-[^"']+["']/.test(rewritten), false, "rewritten config chunk must not statically import motion")
    assert.equal(/from\s+["']\.\/parts\/components\/motion\.js["']/.test(rewritten), false, "rewritten config chunk must not statically import vRing")
    assert.ok(rewritten.includes("import.meta.server ? Promise.resolve(null)"), "rewritten config chunk should guard dynamic motion import on server")
  }
  assert.equal(rewriteViteHubUIConfig("export function createViteHubUIWithDeferredMotion() {}"), null, "already-clean config chunks pass through unchanged")
})

test("client-only dynamic imports guard on import.meta.server so SSR strips dead bundles while unit tests still run", () => {
  const cases: Array<{ path: string; dynamicImport: string }> = [
    { path: "../app/utils/connection-diagnostics.ts", dynamicImport: 'import("is-mcp-ok")' },
    { path: "../app/components/everyplace/ConnectionDiagnostics.vue", dynamicImport: 'import("is-mcp-ok/console")' },
    { path: "../app/components/everyplace/ItemEditor.vue", dynamicImport: 'import("../../../shared/skill-fields-write")' },
    { path: "../app/composables/useLinkMachines.ts", dynamicImport: 'import("fleetlink/stream")' },
    { path: "../app/components/Workspace.vue", dynamicImport: 'import("vite-hub/ui/motion/core")' },
    { path: "../app/components/ui/InlineEdit.vue", dynamicImport: 'import("vite-hub/ui/motion/core")' },
  ]
  for (const { path, dynamicImport } of cases) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8")
    assert.ok(source.includes(dynamicImport), `${path} should retain ${dynamicImport}`)
    assert.ok(source.includes("import.meta.server"), `${path} should guard ${dynamicImport} with import.meta.server`)
    assert.equal(source.includes("!import.meta.client"), false, `${path} must guard with import.meta.server instead of !import.meta.client so Node tests execute`)
  }
})

test("toast bus queues before mount, flushes in order, and forwards subsequent toasts directly", () => {
  const bus = createToastBus()
  assert.equal(bus.active.value, false)

  bus.add({ title: "First", color: "warning" })
  bus.add({ title: "Second", description: "Details", color: "error", icon: "i-lucide-alert" })
  assert.equal(bus.active.value, true)

  const delivered: string[] = []
  const disconnect = bus.connect(item => {
    delivered.push(`${item.title}:${item.color ?? "default"}:${item.description ?? ""}`)
  })
  assert.deepEqual(delivered, [
    "First:warning:",
    "Second:error:Details",
  ])

  bus.add({ title: "Third" })
  assert.deepEqual(delivered, [
    "First:warning:",
    "Second:error:Details",
    "Third:default:",
  ])

  disconnect()
  bus.add({ title: "Fourth" })
  assert.equal(delivered.length, 3, "disconnected handler stops receiving toasts")

  const secondDelivered: string[] = []
  const disconnectSecond = bus.connect(item => {
    secondDelivered.push(item.title)
  })
  assert.deepEqual(secondDelivered, ["Fourth"], "toasts queued after disconnect flush to next mounted host")
  // Calling the stale disconnect must not clear the newer handler.
  disconnect()
  bus.add({ title: "Fifth" })
  assert.deepEqual(secondDelivered, ["Fourth", "Fifth"])
  disconnectSecond()
})

interface FakeGlState {
  fragmentSource: string
  activeTextureCalls: number[]
  bindTextureCalls: number
  uniform1fCalls: Map<string, number[]>
  drawCalls: number
  lostContext: boolean
}

function createFakeCanvas() {
  const state: FakeGlState = {
    fragmentSource: "",
    activeTextureCalls: [],
    bindTextureCalls: 0,
    uniform1fCalls: new Map(),
    drawCalls: 0,
    lostContext: false,
  }
  const locations = new Map<object, string>()
  let nextTextureId = 1

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_2D: 0x0de1,
    RGB: 0x1907,
    UNSIGNED_BYTE: 0x1401,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MIN_FILTER: 0x2801,
    CLAMP_TO_EDGE: 0x812f,
    LINEAR: 0x2601,
    TRIANGLES: 0x0004,
    createProgram: () => ({}),
    createShader: (type: number) => ({ type }),
    shaderSource(shader: { type: number }, code: string) {
      if (shader.type === gl.FRAGMENT_SHADER) state.fragmentSource = code
    },
    compileShader() {},
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    useProgram() {},
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    enableVertexAttribArray() {},
    bindAttribLocation() {},
    getAttribLocation: () => 0,
    vertexAttribPointer() {},
    getUniformLocation(_program: object, name: string) {
      const loc = { name }
      locations.set(loc, name)
      return loc
    },
    createTexture: () => ({ id: nextTextureId++ }),
    deleteTexture() {},
    activeTexture(unit: number) {
      state.activeTextureCalls.push(unit - gl.TEXTURE0)
    },
    bindTexture() {
      state.bindTextureCalls++
    },
    texImage2D() {},
    texParameteri() {},
    viewport() {},
    uniform1i() {},
    uniform2f() {},
    uniform4f() {},
    uniform1f(loc: object, value: number) {
      const name = locations.get(loc)
      if (!name) return
      let list = state.uniform1fCalls.get(name)
      if (!list) {
        list = []
        state.uniform1fCalls.set(name, list)
      }
      list.push(value)
    },
    drawArrays() {
      state.drawCalls++
    },
    getExtension(name: string) {
      if (name === "WEBGL_lose_context") return { loseContext() { state.lostContext = true } }
      return null
    },
  }

  const canvas = {
    width: 0,
    height: 0,
    clientWidth: 1000,
    clientHeight: 600,
    getContext: () => gl,
  }
  return { canvas, state }
}

function makePicture(key: string, night: boolean): Picture {
  const source: TexImageSource = Reflect.get({ source: {} }, "source")
  return { key, night, source, left: 0, width: 1 }
}

test("light.ts uses single-scene shader path when settled and throttles idle daytime frames", (t) => {
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  const prevDpr = Reflect.get(globalThis, "devicePixelRatio")
  const prevPerfNow = performance.now

  let now = 1000
  let nextRafId = 1
  let nextTimerId = 1
  const rafs = new Map<number, FrameRequestCallback>()
  const timers = new Map<number, { at: number; fn: () => void; delay: number }>()

  Reflect.set(globalThis, "devicePixelRatio", 1)
  performance.now = () => now
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++
    rafs.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id: number) => {
    rafs.delete(id)
  }
  Reflect.set(globalThis, "setTimeout", (fn: () => void, delay = 0) => {
    const id = nextTimerId++
    timers.set(id, { at: now + delay, fn, delay })
    return id
  })
  Reflect.set(globalThis, "clearTimeout", (id: number) => {
    timers.delete(id)
  })

  t.after(() => {
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    Reflect.set(globalThis, "setTimeout", prevSetTimeout)
    Reflect.set(globalThis, "clearTimeout", prevClearTimeout)
    Reflect.set(globalThis, "devicePixelRatio", prevDpr)
    performance.now = prevPerfNow
  })

  function flushRaf(dt = 16) {
    now += dt
    const batch = [...rafs.entries()]
    rafs.clear()
    for (const [, cb] of batch) cb(now)
  }

  function advance(ms: number) {
    const end = now + ms
    while (now < end) {
      const nextTimer = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (rafs.size > 0) {
        flushRaf(16)
        continue
      }
      if (nextTimer && nextTimer[1].at <= end) {
        now = nextTimer[1].at
        timers.delete(nextTimer[0])
        nextTimer[1].fn()
        continue
      }
      now = end
    }
  }

  const { canvas, state } = createFakeCanvas()
  const light = createLight(Reflect.get({ canvas }, "canvas"), false)
  assert.ok(light)
  assert.ok(state.fragmentSource.includes("if (single < .5)"), "fragment shader must branch on single uniform to skip scene(from)")

  const dayDesk = makePicture("desk-day", false)
  const dayEmpty = makePicture("empty-day", false)
  const nightDesk = makePicture("desk-night", true)

  light.resize({ left: 0, top: 0, width: 1000, height: 600 })
  light.show(dayDesk)

  // Initial settled daytime frame: single=1, only TEXTURE0 bound (1 bindTexture on cached frame).
  flushRaf(16)
  assert.equal(state.uniform1fCalls.get("single")?.at(-1), 1)
  assert.equal(rafs.size, 0, "settled idle daytime schedules via timer, not immediate rAF")
  assert.equal(timers.size, 1, "settled idle daytime schedules idle timeout")
  assert.equal([...timers.values()][0]?.delay, IDLE_FRAME_MS)

  // Run one full second of idle daytime: should be ~20-24 draws (not 60).
  const drawsBeforeIdle = state.drawCalls
  const activeUnitsBefore = state.activeTextureCalls.length
  advance(1000)
  const idleDraws = state.drawCalls - drawsBeforeIdle
  const idleTextureUnits = state.activeTextureCalls.slice(activeUnitsBefore)
  assert.ok(idleDraws >= 15 && idleDraws <= 26, `expected throttled ~17-24 idle draws/s, got ${idleDraws}`)
  assert.ok(idleTextureUnits.every(unit => unit === 0), "settled frames only bind TEXTURE0")

  // Interactive pointer move during idle sleep cancels idle timer and switches to full-rate rAF.
  assert.equal(timers.size, 1)
  light.point(0.8, 0.4)
  assert.equal(timers.size, 0, "pointer move cancels pending idle timer immediately")
  assert.equal(rafs.size, 1, "pointer move schedules immediate rAF")
  flushRaf(16)
  assert.equal(rafs.size, 1, "active pointer/gust stays on full-rate rAF")

  // Scene transition runs dual-scene (single=0, both units 0 and 1) at full-rate rAF until settled.
  const activeBeforeTransition = state.activeTextureCalls.length
  light.show(dayEmpty)
  flushRaf(16)
  assert.equal(state.uniform1fCalls.get("single")?.at(-1), 0, "transition evaluates both scenes")
  const transitionUnits = state.activeTextureCalls.slice(activeBeforeTransition)
  assert.ok(transitionUnits.includes(0) && transitionUnits.includes(1), "transition binds both texture units")
  assert.equal(rafs.size, 1, "transition runs unthrottled on rAF")

  // Pause cancels both rAF and idle timer cleanly.
  light.pause(true)
  assert.equal(rafs.size, 0)
  assert.equal(timers.size, 0)

  // Unpause + night settled stops completely (0 rAF, 0 timers).
  light.pause(false)
  light.show(nightDesk)
  advance(3500)
  assert.equal(rafs.size, 0, "settled night scene stops rAF completely")
  assert.equal(timers.size, 0, "settled night scene schedules no idle timer")

  // Destroy cancels pending daytime idle timer and loses WebGL context.
  light.show(dayDesk)
  advance(2000)
  assert.equal(timers.size, 1)
  light.destroy()
  assert.equal(rafs.size, 0)
  assert.equal(timers.size, 0)
  assert.equal(state.lostContext, true)
})

test("Table.vue guards pointermove and reuses cached picture rect instead of reading layout every move", async (t) => {
  const source = readFileSync(new URL("../app/components/landing/Table.vue", import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename: "Table.vue" }).descriptor, { id: "Table.vue", inlineTemplate: true })
  const { code } = transformSync(script.content, { loader: "ts", format: "cjs" })

  const listeners = new Map<string, Set<(event: unknown) => void>>()
  let lightPoints: Array<[number, number]> = []
  let lightResizes = 0
  const mod: { exports: { default?: vue.Component } } = { exports: {} }

  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "@vueuse/core") {
      return {
        usePreferredReducedMotion: () => vue.ref("no-preference"),
        useResizeObserver() {},
        useEventListener(targetOrEvent: unknown, eventOrHandler: unknown, maybeHandler?: unknown) {
          const eventName = typeof targetOrEvent === "string" ? targetOrEvent : String(eventOrHandler)
          const handler = typeof targetOrEvent === "string" ? eventOrHandler : maybeHandler
          if (typeof handler !== "function") return
          let set = listeners.get(eventName)
          if (!set) {
            set = new Set()
            listeners.set(eventName, set)
          }
          set.add(Reflect.get({ handler }, "handler"))
        },
      }
    }
    if (name === "./light") {
      return {
        createLight: () => ({
          show() {},
          resize() { lightResizes++ },
          point(x: number, y: number) { lightPoints.push([x, y]) },
          leave() {},
          pause() {},
          destroy() {},
        }),
      }
    }
    return {}
  }

  new Function("require", "module", code)(load, mod)
  const TableComp = mod.exports.default!

  let rectReads = 0
  let rectTop = 100
  const fakePicture = {
    querySelectorAll: () => [],
    getBoundingClientRect() {
      rectReads++
      return { left: 20, top: rectTop, width: 1000, height: 500, right: 1020, bottom: rectTop + 500, x: 20, y: rectTop, toJSON: () => ({}) }
    },
  }
  const fakeCanvas = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0, toJSON: () => ({}) }),
  }

  const covered = vue.ref(false)
  const renderer = vue.createRenderer<{ tag?: string; children: unknown[]; parent: unknown }, { tag?: string; children: unknown[]; parent: unknown }>({
    createElement(tag: string) {
      if (tag === "canvas") return Object.assign(fakeCanvas, { tag, children: [], parent: null })
      return { tag, children: [], parent: null }
    },
    createText: () => ({ children: [], parent: null }),
    createComment: () => ({ children: [], parent: null }),
    setText() {},
    setElementText() {},
    patchProp(el, key, _prev, next) {
      if (key === "class" && next === "frame") Object.assign(el, fakePicture)
    },
    insert(child, parent) {
      child.parent = parent
      parent.children.push(child)
    },
    remove() {},
    parentNode: node => Reflect.get(node, "parent"),
    nextSibling: () => null,
  })

  const app = renderer.createApp({
    render: () => vue.h(TableComp, { scene: "desk", night: false, covered: covered.value }),
  })
  app.config.warnHandler = () => {}
  app.mount({ tag: "root", children: [], parent: null })
  t.after(() => app.unmount())
  await vue.nextTick()

  assert.equal(lightResizes, 1, "measure() runs on mount")
  assert.equal(rectReads, 1, "picture getBoundingClientRect called once on mount")

  const emitEvent = (name: string, payload: unknown) => {
    for (const fn of listeners.get(name) ?? []) fn(payload)
  }

  // 500 mouse pointermove events should read getBoundingClientRect 0 additional times.
  for (let i = 0; i < 500; i++) {
    emitEvent("pointermove", { pointerType: "mouse", clientX: 520, clientY: 350 })
  }
  assert.equal(rectReads, 1, "500 mousemoves must perform 0 additional getBoundingClientRect reads")
  assert.equal(lightPoints.length, 500)
  assert.deepEqual(lightPoints[0], [0.5, 0.5])

  // Covered table or touch input must skip DOM reads and point() calls.
  lightPoints = []
  covered.value = true
  await vue.nextTick()
  emitEvent("scroll", {})
  emitEvent("pointermove", { pointerType: "mouse", clientX: 520, clientY: 350 })
  assert.equal(rectReads, 1, "covered pointermove must not trigger getBoundingClientRect")
  assert.equal(lightPoints.length, 0)

  covered.value = false
  await vue.nextTick()
  emitEvent("pointermove", { pointerType: "touch", clientX: 520, clientY: 350 })
  assert.equal(rectReads, 1, "touch pointermove must not trigger getBoundingClientRect")
  assert.equal(lightPoints.length, 0)

  // Scroll invalidates cached box lazily (0 reads on scroll, 1 read on next mousemove, 0 after).
  rectTop = 50
  emitEvent("scroll", {})
  assert.equal(rectReads, 1, "scroll itself performs 0 layout reads")
  emitEvent("pointermove", { pointerType: "mouse", clientX: 520, clientY: 300 })
  emitEvent("pointermove", { pointerType: "mouse", clientX: 520, clientY: 300 })
  assert.equal(rectReads, 2, "first mousemove after scroll re-measures once and caches")
  assert.deepEqual(lightPoints, [[0.5, 0.5], [0.5, 0.5]])
})
