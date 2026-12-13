import { globSync } from "node:fs"
import tailwindcss from "@tailwindcss/vite"
import evlog from "evlog/nitro/v3"
import { env } from "vite-hub/env"
import { viewPath, workspaceViews } from "./shared/workspace-routes.ts"

const workspacePaths = workspaceViews.map(viewPath)

const hosted = process.env.LOADOUT_HOST === "cloudflare"
const provider = (name: string) => ({
  clientId: env({ secret: true, source: env.source(name + "_CLIENT_ID"), default: "" }),
  clientSecret: env({ secret: true, source: env.source(name + "_CLIENT_SECRET"), default: "" }),
})

export default defineNuxtConfig({
  modules: ["@nuxt/icon", "@nuxtjs/color-mode", "@vueuse/nuxt", "vite-hub/nuxt"],
  compatibilityDate: "2026-07-17",
  devtools: { enabled: false },
  buildId: process.env.LOADOUT_BUILD_ID || process.env.GITHUB_SHA?.slice(0, 7),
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
      title: "Loadout · Words With Agents",
      link: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
      htmlAttrs: { lang: "en" },
      meta: [{ name: "robots", content: "noindex,nofollow" }],
    },
  },
  vitehub: {
    host: hosted ? "cloudflare" : "node",
    // A self-hosted build reads its origin from VITEHUB_PUBLIC_URL when it starts.
    publicUrl: hosted ? "https://loadout.wordswithagents.com" : undefined,
    // The generated .output/Dockerfile runs in /app, where the database below is /app/.data/loadout.db. dataDir makes
    // that folder a volume the node user owns. Loadout keeps no KV or Blob, so dev and other paths are unaffected.
    dataDir: hosted ? undefined : "/app/.data",
    health: !hosted,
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
    sameOriginWrites: { exclude: ["/mcp", "/api/device/pair", "/api/device/sync", "/api/device/unpair", "/api/device/tailscale", "/api/device/usage", "/api/device/activity", "/api/device/answer"] },
    env: {
      server: {
        auth: {
          secret: env({ secret: true, source: env.source("BETTER_AUTH_SECRET") }),
          github: provider("GITHUB"),
          google: provider("GOOGLE"),
        },
        loadout: {
          teleproxyUsers: env({ secret: true, source: env.source("LOADOUT_TELEPROXY_USERS"), default: "" }),
          members: env({ secret: true, source: env.source("LOADOUT_MEMBERS"), default: "" }),
        },
      },
    },
  },
  nitro: {
    modules: [evlog({
      env: { service: "loadout" },
      include: [...workspacePaths, "/api/**"],
      pretty: false,
      errorHandler: false,
    })],
    cloudflare: {
      wrangler: {
        name: "wwa-loadout",
        workers_dev: false,
        observability: { enabled: true, head_sampling_rate: 1, logs: { enabled: true, invocation_logs: false } },
        preview_urls: false,
        routes: [{ pattern: "loadout.wordswithagents.com", custom_domain: true }],
      },
    },
  },
  routeRules: {
    "/oauth": { headers: { "cache-control": "private, no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } },
    "/mcp": { headers: { "cache-control": "private, no-store" } },
    "/api/**": { headers: { "cache-control": "private, no-store" } },
    ...Object.fromEntries(workspacePaths.map(path => [path, { headers: { "cache-control": "private, no-store", "x-frame-options": "DENY" } }])),
  },
})
