import { defineNuxtLink, defineNuxtPlugin, useAppConfig, useRuntimeConfig, useState } from "#app"
import { createViteHubUIWithDeferredMotion, provideRelativeNow, type ViteHubUIOptions } from "vite-hub/ui"
import { defineComponent, h, type App, type Ref } from "vue"

// Built-in MingCute icons from @vite-hub/ui so parts render without depending on the app's client icon bundle.
const FILLED_ICONS = new Map<string, string>([
  ["i-mingcute-add-line", "M13 13v6c-.036.543-.428 1-1 1s-.964-.457-1-1v-6H5c-.543-.036-1-.428-1-1s.457-.964 1-1h6V5c.036-.543.428-1 1-1s.964.457 1 1v6h6c.543.036 1 .428 1 1s-.457.964-1 1Z"],
  ["i-mingcute-arrow-up-line", "m11 6.757l-3.95 3.95c-.481.423-1.233.381-1.573-.207c-.235-.407-.139-.867.159-1.207l5.657-5.657c.149-.131.254-.207.448-.259c.36-.096.695.021.966.259l5.657 5.657c.298.34.394.8.159 1.207c-.34.588-1.092.63-1.573.207L13 6.757V20c-.036.543-.428 1-1 1s-.964-.457-1-1Z"],
  ["i-mingcute-chat-1-line", "M9.741 15.966c-.842-.226-.996-1.396-.241-1.832c.175-.101.302-.121.5-.134h2c.36.024.68.178.866.5c.132.228.168.504.1.759c-.122.453-.515.711-.966.741h-2Zm0-4c-.842-.226-.996-1.396-.241-1.832c.175-.101.302-.121.5-.134h5c.451.03.844.288.966.741c.176.656-.327 1.217-.966 1.259h-5ZM5.92 21.997C4.253 21.885 3.051 20.684 3 19v-6.5c.017-.987.146-1.962.453-2.903c1.359-4.17 5.432-6.945 9.827-6.565a9.5 9.5 0 0 1 4.634 1.661c5.681 3.984 5.369 12.434-.587 15.99c-1.465.875-3.129 1.288-4.827 1.317H6Zm5.993-16.974c-3.01.233-5.655 2.334-6.565 5.213c-.235.744-.333 1.505-.348 2.283v6.441c.016.389.184.741.542.926c.159.082.321.107.498.114h6.441c1.155-.022 2.274-.252 3.317-.762a7.57 7.57 0 0 0 3.178-2.954c3.055-5.216-1.053-11.724-7.063-11.261"],
])

const DrawnFilledIcon = defineComponent({
  name: "ViteHubDrawnFilledIcon",
  inheritAttrs: false,
  props: { name: { default: "", type: String } },
  setup(props, { attrs }) {
    return () => {
      const path = FILLED_ICONS.get(props.name)
      return h("svg", {
        fill: "currentColor",
        "aria-hidden": "true",
        ...attrs,
        height: "1em",
        viewBox: "0 0 24 24",
        width: "1em",
      }, path ? h("path", { d: path }) : undefined)
    }
  },
})

function nuxtIconComponent(app: App) {
  return defineComponent({
    name: "ViteHubNuxtIcon",
    inheritAttrs: false,
    props: { name: { default: "", type: String } },
    setup(props, { attrs }) {
      return () => {
        const icon = FILLED_ICONS.has(props.name) ? DrawnFilledIcon : app.component("Icon") ?? DrawnFilledIcon
        return h(icon, { ...attrs, name: props.name })
      }
    },
  })
}

const RELATIVE_NOW_INTERVAL = 30_000

function startRelativeClock(now: Ref<number>) {
  let timer: ReturnType<typeof setInterval> | undefined
  const tick = () => { now.value = Date.now() }
  const pause = () => clearInterval(timer)
  const resume = () => {
    pause()
    tick()
    timer = setInterval(tick, RELATIVE_NOW_INTERVAL)
  }
  const onVisibility = () => {
    if (document.visibilityState === "hidden") pause()
    else resume()
  }
  document.addEventListener("visibilitychange", onVisibility)
  onVisibility()
  return () => {
    pause()
    document.removeEventListener("visibilitychange", onVisibility)
  }
}

function iconsIn(appConfig: Record<string, unknown>, key: string): Record<string, string> | undefined {
  const config = Reflect.get(appConfig, key)
  if (typeof config !== "object" || config === null || !("icons" in config)) return undefined
  const icons = Reflect.get(config, "icons")
  if (typeof icons !== "object" || icons === null) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(icons)) {
    if (typeof v === "string") out[k] = v
  }
  return out
}

function readOptions(raw: unknown): ViteHubUIOptions {
  if (typeof raw !== "object" || raw === null) return {}
  const motion = Reflect.get(raw, "motion")
  if (typeof motion === "boolean") return { motion }
  if (typeof motion === "object" && motion !== null) {
    const press = Reflect.get(motion, "press")
    if (press === "buttons" || press === "opt-in" || press === "all") return { motion: { press } }
    return { motion: {} }
  }
  return {}
}

export default defineNuxtPlugin((nuxtApp) => {
  const options = readOptions(Reflect.get(useRuntimeConfig().public, "viteHubUI"))
  const appConfig = useAppConfig()
  const icons = () => ({
    ...iconsIn(appConfig, "ui"),
    ...iconsIn(appConfig, "viteHubUI"),
  })
  // Keep global document motion off by default: Workspace scopes panel motion to the rail and InlineEdit lazy-loads shake.
  nuxtApp.vueApp.use(createViteHubUIWithDeferredMotion({
    motion: false,
    ...options,
    iconComponent: nuxtIconComponent(nuxtApp.vueApp),
    icons,
    linkComponent: defineNuxtLink({}),
  }))
  const now = useState("vite-hub-ui:now", () => Date.now())
  provideRelativeNow(now, nuxtApp.vueApp)
  if (import.meta.client) {
    nuxtApp.hooks.hookOnce("app:suspense:resolve", () => {
      startRelativeClock(now)
    })
  }
})
