import { existsSync, globSync } from "node:fs"
import tailwindcss from "@tailwindcss/vite"
import evlog from "evlog/nitro/v3"
import { env } from "vite-hub/env"

const hosted = process.env.EVERYPLACE_HOST === "cloudflare"
const provider = (name: string) => ({
  clientId: env({ secret: true, source: env.source(name + "_CLIENT_ID"), default: "" }),
  clientSecret: env({ secret: true, source: env.source(name + "_CLIENT_SECRET"), default: "" }),
})

export default defineNuxtConfig({
  modules: ["@nuxt/icon", "@nuxtjs/color-mode", "@vueuse/nuxt", "vite-hub/nuxt"],
  compatibilityDate: "2026-07-17",
  devtools: { enabled: false },
  buildId: process.env.EVERYPLACE_BUILD_ID || process.env.GITHUB_SHA?.slice(0, 7),
  runtimeConfig: {
    public: { everyplaceCliArchive: globSync("everyplace-cli/*.tgz", { cwd: "public" })[0] ?? "" },
  },
  experimental: { emitRouteChunkError: "manual", checkOutdatedBuildInterval: 300_000 },
  colorMode: { classSuffix: "" },
  icon: { serverBundle: { collections: ["lucide", "simple-icons", "mingcute"] } },
  vite: { plugins: [tailwindcss()] },
  css: ["@fontsource-variable/geist", "@fontsource-variable/geist-mono", "~/assets/css/main.css"],
  app: {
    head: {
      title: "Everyplace",
      link: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
      htmlAttrs: { lang: "en" },
      meta: [{ name: "robots", content: "noindex,nofollow" }],
    },
  },
  vitehub: {
    host: hosted ? "cloudflare" : "node",
    // A self-hosted build reads its origin from VITEHUB_PUBLIC_URL when it starts.
    publicUrl: hosted ? "https://everyplace.dev" : undefined,
    // Mount the SQLite directory as a persistent volume in the generated Docker image.
    dataDir: hosted ? undefined : "/app/.data",
    health: !hosted,
    database: hosted ? {
      driver: "cloudflare",
      databaseName: "wwa-loadout",
      databaseId: "3c1e7cc6-0763-40f5-bae7-2121d7f4ed9d",
      migrateOnDeploy: true,
    } : {
      connection: { url: existsSync(".data/loadout.db") ? "file:.data/loadout.db" : "file:.data/everyplace.db" },
      migrateOnStart: { backup: true },
    },
    auth: true,
    console: true,
    comments: { overlay: { presence: false } },
    rateLimit: true,
    sameOriginWrites: { exclude: ["/mcp", "/api/device/pair", "/api/device/sync", "/api/device/unpair", "/api/device/tailscale"] },
    env: {
      server: {
        auth: {
          secret: env({ secret: true, source: env.source("BETTER_AUTH_SECRET") }),
          github: provider("GITHUB"),
          google: provider("GOOGLE"),
        },
        everyplace: {
          teleproxyUsers: env({ secret: true, source: env.source(["EVERYPLACE_TELEPROXY_USERS", "LOADOUT_TELEPROXY_USERS"]), default: "" }),
          members: env({ secret: true, source: env.source(["EVERYPLACE_MEMBERS", "LOADOUT_MEMBERS"]), default: "" }),
        },
      },
    },
  },
  nitro: {
    modules: [evlog({
      env: { service: "everyplace" },
      include: ["/", "/api/**"],
      pretty: false,
      errorHandler: false,
    })],
    cloudflare: {
      wrangler: {
        name: "wwa-loadout",
        workers_dev: false,
        observability: { enabled: true, head_sampling_rate: 1, logs: { enabled: true, invocation_logs: false } },
        preview_urls: false,
        routes: [
          { pattern: "everyplace.dev", custom_domain: true },
          { pattern: "loadout.wordswithagents.com", custom_domain: true },
        ],
      },
    },
  },
  routeRules: {
    "/oauth": { headers: { "cache-control": "private, no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } },
    "/mcp": { headers: { "cache-control": "private, no-store" } },
    "/api/**": { headers: { "cache-control": "private, no-store" } },
    "/": { headers: { "cache-control": "private, no-store", "x-frame-options": "DENY" } },
  },
})
