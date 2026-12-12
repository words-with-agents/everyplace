import { env } from "vite-hub/env"

const hosted = process.env.LOADOUT_HOST === "cloudflare"
const provider = (name: string) => ({
  clientId: env({ secret: true, source: env.source(name + "_CLIENT_ID"), default: "" }),
  clientSecret: env({ secret: true, source: env.source(name + "_CLIENT_SECRET"), default: "" }),
})

export default defineNuxtConfig({
  modules: ["@nuxt/ui", "@vueuse/nuxt", "vite-hub/nuxt"],
  compatibilityDate: "2026-07-17",
  devtools: { enabled: false },
  ui: { fonts: false },
  css: ["@fontsource-variable/geist", "@fontsource-variable/geist-mono", "~/assets/css/main.css"],
  app: {
    head: {
      title: "Loadout · Words With Agents",
      link: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
      htmlAttrs: { lang: "en" },
      meta: [{ name: "robots", content: "noindex,nofollow" }],
    },
  },
  vitehub: {
    host: hosted ? "cloudflare" : "node",
    publicUrl: hosted ? "https://loadout.wordswithagents.com" : undefined,
    database: hosted ? {
      driver: "cloudflare",
      databaseName: "wwa-loadout",
      databaseId: "3c1e7cc6-0763-40f5-bae7-2121d7f4ed9d",
      migrateOnDeploy: true,
    } : {
      connection: { url: "file:.data/loadout.db" },
      migrateOnStart: { backup: true },
    },
    auth: true,
    console: true,
    comments: { overlay: { presence: false } },
    rateLimit: true,
    sameOriginWrites: { exclude: ["/api/device/pair", "/api/device/sync", "/api/device/unpair"] },
    env: {
      server: {
        auth: {
          secret: env({ secret: true, source: env.source("BETTER_AUTH_SECRET") }),
          github: provider("GITHUB"),
          google: provider("GOOGLE"),
        },
        loadout: {
          members: env({ secret: true, source: env.source("LOADOUT_MEMBERS"), default: "" }),
        },
      },
    },
  },
  nitro: {
    cloudflare: {
      wrangler: {
        name: "wwa-loadout",
        workers_dev: false,
        preview_urls: false,
        routes: [{ pattern: "loadout.wordswithagents.com", custom_domain: true }],
      },
    },
  },
  routeRules: {
    "/api/**": { headers: { "cache-control": "private, no-store" } },
    "/": { headers: { "cache-control": "private, no-store", "x-frame-options": "DENY" } },
  },
})
