import { spawnSync } from "node:child_process"
import { globSync } from "node:fs"
import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import evlog from "evlog/nitro/v3"
import { env } from "vite-hub/env"
import { guidePrerenderPlugin } from "./scripts/guide-prerender.ts"
import { nitroCompactPublicAssetsPlugin } from "./scripts/nitro-compact-public-assets.ts"
import { viteHubUIDeferMotionPlugin } from "./scripts/vitehub-ui-defer-motion.ts"
import { viteHubUIPruneCssPlugin } from "./scripts/vitehub-ui-prune-css.ts"
import { SHARED_ICONS } from "./shared/icons.ts"
import { LINK_EMBED_ORIGINS } from "./shared/link-embed.ts"
import { HOSTED_ORIGIN, NON_BROWSER_WRITE_ROUTES } from "./shared/origin.ts"
import { viewPath, workspaceViews } from "./shared/workspace-routes.ts"

const workspacePaths = [...workspaceViews.map(viewPath), "/dashboard"]
const VITEHUB_UI_PLUGIN_SUFFIX = "/@vite-hub/ui/dist/runtime/nuxt-plugin.js"
const DEFERRED_VITEHUB_UI_PLUGIN = `${import.meta.dirname}/scripts/vitehub-ui-deferred.ts`
const VITEHUB_AUTH_PLUGIN_SUFFIX = "/@vite-hub/auth/dist/runtime/nuxt.js"
const DEFERRED_VITEHUB_AUTH_PLUGIN = resolve(import.meta.dirname, "scripts/vitehub-auth-deferred.ts")
const VITEHUB_COMMENTS_PLUGIN_SUFFIX = "/.vitehub/nitro/comments/plugin.mjs"
const DEFERRED_VITEHUB_COMMENTS_PLUGIN = resolve(import.meta.dirname, "scripts/vitehub-comments-deferred.ts")
const KYSELY_STUB = `${import.meta.dirname}/scripts/kysely-stub.ts`

const hosted = process.env.EVERYPLACE_HOST === "cloudflare"
const databaseId = process.env.EVERYPLACE_D1_DATABASE_ID?.trim() ?? ""
if (hosted && (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(databaseId) || !/[1-9a-f]/i.test(databaseId))) {
  throw new Error("Set EVERYPLACE_D1_DATABASE_ID to the UUID of the everyplace D1 database")
}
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
    everyplaceHosted: hosted,
    public: { everyplaceCliArchive: globSync("everyplace-cli/*.tgz", { cwd: "public" })[0] ?? "", everyplaceBuilt: Number(spawnSync("git", ["log", "-1", "--format=%ct000"], { encoding: "utf8" }).stdout), linkEmbedOrigins: LINK_EMBED_ORIGINS },
  },
  experimental: { emitRouteChunkError: "manual", checkOutdatedBuildInterval: 300_000 },
  colorMode: { classSuffix: "" },
  icon: { serverBundle: false, clientBundle: { scan: true, icons: [...SHARED_ICONS] } },
  vite: { plugins: [viteHubUIPruneCssPlugin(), tailwindcss(), guidePrerenderPlugin(), viteHubUIDeferMotionPlugin()] },
  hooks: {
    // Keep Nuxt from fetching the editor and every other lazy chunk on idle.
    "build:manifest": (manifest) => {
      for (const resource of Object.values(manifest)) resource.prefetch = false
    },
    // Swap @vite-hub/ui's eager-motion Nuxt plugin for our deferred-motion equivalent so motion-core stays out of entry JS.
    "app:resolve": (app) => {
      for (const plugin of app.plugins) {
        if (plugin.src.replaceAll("\\", "/").endsWith(VITEHUB_UI_PLUGIN_SUFFIX)) {
          plugin.src = DEFERRED_VITEHUB_UI_PLUGIN
        }
      }
    },
    // Swap @vite-hub/auth's eager Nitro plugin for our deferred equivalent so Better Auth and Drizzle stay out of Worker cold start.
    "nitro:config": (nitroConfig) => {
      if (!nitroConfig.plugins) return
      nitroConfig.plugins = nitroConfig.plugins.map(plugin =>
        typeof plugin === "string" && plugin.replaceAll("\\", "/").endsWith(VITEHUB_AUTH_PLUGIN_SUFFIX)
          ? DEFERRED_VITEHUB_AUTH_PLUGIN
          : plugin,
      )
    },
    // The same swap for @vite-hub/comments. ViteHub adds its plugin in a later "nitro:config" hook, so this waits for the final list.
    "nitro:init": (nitro) => {
      nitro.options.plugins = nitro.options.plugins.map(plugin =>
        plugin.replaceAll("\\", "/").endsWith(VITEHUB_COMMENTS_PLUGIN_SUFFIX) ? DEFERRED_VITEHUB_COMMENTS_PLUGIN : plugin,
      )
    },
  },
  css: ["@fontsource-variable/geist", "@fontsource-variable/geist-mono", "~/assets/css/main.css"],
  app: {
    head: {
      title: "Everyplace · Words With Agents",
      link: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
      htmlAttrs: { lang: "en" },
      meta: [
        { name: "robots", content: "noindex,nofollow" },
        // A design sheet runs in a srcdoc frame, which this allows. It keeps the sheet from opening another address there.
        { "http-equiv": "Content-Security-Policy", content: "frame-src 'none'" },
      ],
    },
  },
  vitehub: {
    host: hosted ? "cloudflare" : "node",
    // Mount the SQLite directory as a persistent volume in the generated Docker image.
    dataDir: hosted ? undefined : "/app/.data",
    health: !hosted,
    database: hosted ? {
      driver: "cloudflare",
      databaseName: "everyplace",
      databaseId,
      migrateOnDeploy: true,
    } : {
      connection: { url: "file:.data/everyplace.db" },
      // Session activity now stays on each computer, so its server table and column can go.
      migrateOnStart: { backup: true, allowDataLoss: ["20261219130000_drop_computer_sessions"] },
    },
    auth: true,
    console: true,
    comments: { overlay: { presence: false } },
    rateLimit: true,
    sameOriginWrites: { exclude: NON_BROWSER_WRITE_ROUTES },
    env: {
      server: {
        auth: {
          secret: env({ secret: true, source: env.source("BETTER_AUTH_SECRET") }),
          github: provider("GITHUB"),
          google: provider("GOOGLE"),
        },
        posthog: {
          host: env({ source: env.source("POSTHOG_HOST"), default: "" }),
          projectToken: env({ secret: true, source: env.source("POSTHOG_PROJECT_TOKEN"), default: "" }),
        },
        everyplace: {
          actionsSigningKey: env({ secret: true, source: env.source("EVERYPLACE_TELEPROXY_ACTIONS_PRIVATE_KEY"), default: "" }),
          productAdmins: env({ secret: true, source: env.source("EVERYPLACE_PRODUCT_ADMINS"), default: "" }),
          teleproxyUsers: env({ secret: true, source: env.source("EVERYPLACE_TELEPROXY_USERS"), default: "" }),
          members: env({ secret: true, source: env.source("EVERYPLACE_MEMBERS"), default: "" }),
          services: env({ source: env.source("EVERYPLACE_SERVICES"), default: "" }),
          servicesKeys: env({ secret: true, source: env.source("EVERYPLACE_SERVICES_KEYS"), default: "" }),
        },
      },
    },
  },
  nitro: {
    rollupConfig: hosted ? { plugins: [nitroCompactPublicAssetsPlugin()] } : undefined,
    alias: {
      "@better-auth/kysely-adapter": KYSELY_STUB,
      kysely: KYSELY_STUB,
    },
    publicAssets: [{ dir: `${import.meta.dirname}/skills/migrate-from-executor`, baseURL: "/guides/migrate-from-executor" }],
    modules: [evlog({
      env: { service: "everyplace" },
      include: [...workspacePaths, "/api/**"],
      pretty: false,
      errorHandler: false,
    })],
    cloudflare: {
      wrangler: {
        name: "everyplace",
        workers_dev: false,
        observability: { enabled: true, head_sampling_rate: 1, logs: { enabled: true, invocation_logs: false } },
        preview_urls: false,
        routes: [
          { pattern: new URL(HOSTED_ORIGIN).hostname, custom_domain: true },
        ],
      },
    },
  },
  routeRules: {
    "/oauth": { headers: { "cache-control": "private, no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } },
    "/services": { headers: { "cache-control": "private, no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } },
    // The return from Drop carries a one-time code in the address: no referrer, no framing, no cache.
    "/link/drop": { headers: { "cache-control": "private, no-store", "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'", "referrer-policy": "no-referrer" } },
    "/shared-skill": { headers: { "cache-control": "private, no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow" } },
    "/mcp": { headers: { "cache-control": "private, no-store" } },
    "/api/**": { headers: { "cache-control": "private, no-store" } },
    // A route rule overwrites the header a handler sets. These reads carry an ETag, and a browser cannot revalidate what it may not store.
    // Only GET: creating a webhook answers with its secret.
    ...Object.fromEntries(["usage", "history", "tasks", "limitations", "webhooks", "teleproxy"].map(name =>
      [`GET /api/workspaces/:id/${name}`, { headers: { "cache-control": "private, no-cache" } }])),
    // These handlers choose: a year for the current version in the address, revalidation for any other.
    "/api/workspaces/:id/logo": { headers: false },
    "/api/workspaces/:id/machines/:machineId/icon": { headers: false },
    "/landing": { headers: { "cache-control": "public, max-age=300, stale-while-revalidate=3600", "x-frame-options": "DENY" } },
    "/catalog": { headers: { "cache-control": "public, max-age=300, stale-while-revalidate=3600", "x-frame-options": "DENY" } },
    "/docs": { headers: { "cache-control": "public, max-age=300, stale-while-revalidate=3600", "x-frame-options": "DENY" } },
    "/privacy": { headers: { "cache-control": "public, max-age=300, stale-while-revalidate=3600", "x-frame-options": "DENY" } },
    "/terms": { headers: { "cache-control": "public, max-age=300, stale-while-revalidate=3600", "x-frame-options": "DENY" } },
    "/executor-logos-*.webp": { headers: { "cache-control": "public, max-age=31536000, immutable" } },
    "/favicon.svg": { headers: { "cache-control": "public, max-age=86400, stale-while-revalidate=604800" } },
    "/google.svg": { headers: { "cache-control": "public, max-age=86400, stale-while-revalidate=604800" } },
    "/table/**": { headers: { "cache-control": "public, max-age=86400, stale-while-revalidate=604800" } },
    "/table/familjen-grotesk.woff2": { headers: { "cache-control": "public, max-age=31536000, immutable" } },
    "/guide/**": { headers: { "cache-control": "public, max-age=86400, stale-while-revalidate=604800" } },
    "/executor-catalog.json": { headers: { "cache-control": "public, max-age=3600, stale-while-revalidate=86400" } },
    "/executor-catalog.v2.json": { headers: { "cache-control": "public, max-age=3600, stale-while-revalidate=86400" } },
    "/guides/migrate-from-executor/**": { headers: { "cache-control": "public, max-age=3600, stale-while-revalidate=86400" } },
    "/everyplace-cli/**": { headers: { "cache-control": "public, max-age=3600, stale-while-revalidate=86400" } },
    ...Object.fromEntries(workspacePaths.map(path => [path, { headers: { "cache-control": "private, no-store", "x-frame-options": "DENY" } }])),
  },
})
