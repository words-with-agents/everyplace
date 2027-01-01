import { execFile, spawnSync } from "node:child_process"
import { accessSync, constants, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs"
import { delimiter, join, relative } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { standardPlaces } from "fleethosts/places"
import { agentLocations } from "whohosts/paths"
import { codexModelSettings } from "@loadsheet/harnesses/codex-models"
import { codexModelWith } from "skillrc/definitions"
import { lockFile, manageTomlString, readText, readToml, replaceIfUnchanged } from "skillrc/io"
import * as v from "valibot"
import { maxReportedModels, ModelDefaults, ModelId, modelRuleFor, ModelTarget, ReportedModel } from "../../shared/model-settings.ts"
import { fileStamp, hash, writeFile } from "./files.mjs"

const places = standardPlaces("everyplace")
const result = status => ({ status, models: [] })
const stat = file => lstatSync(file, { throwIfNoEntry: false })
const rulesSchema = v.record(ModelTarget, v.nullable(ModelDefaults))
const MAX_CACHE_ENTRIES = 64
const syncCache = new Map()

function readModels(text) {
  return readCatalog(text)?.models
}

function readCatalog(text) {
  const catalog = readJson(text)
  if (validModels(catalog?.models)) return catalog
}

function validModels(models) {
  return Array.isArray(models) && models.length && models.every(model => typeof model?.slug === "string")
}

function readJson(text) {
  try {
    return JSON.parse(text)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
}

function reportModel(model, config) {
  if (!v.is(ReportedModel.entries.slug, model.slug)) return
  const settings = { slug: model.slug, ...codexModelSettings(model, config) }
  return Object.fromEntries(Object.entries(ReportedModel.entries)
    .filter(([key, schema]) => settings[key] !== undefined && v.is(schema, settings[key]))
    .map(([key]) => [key, settings[key]]))
}

function resolvePaths({ home, agentEnv = {}, store, data }) {
  const at = agentLocations("codex", { home, env: agentEnv, cwd: home })
  const folder = stat(at.home)
  const codexHome = folder?.isDirectory() ? realpathSync(at.home) : at.home
  const file = join(codexHome, relative(at.home, at.mcp.files[0]))
  const path = join(codexHome, "everyplace-models.json")
  const id = hash(path)
  return {
    folder, codexHome, file, path,
    cache: join(codexHome, "models_cache.json"),
    receipt: join(store, `codex-models-${id}.json`),
    snapshot: join(store, `codex-provider-${id}.json`),
    legacy: join(store, "codex-models.json"),
    // One small overwritten file per computer, keyed by the resolved codex binary stat.
    bundledCache: join(data ?? store, "codex-bundled-cache.json"),
  }
}

function codexBinaryStamp(env = process.env) {
  const pathVar = env.PATH
  if (!pathVar) return undefined
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, "codex")
    try {
      accessSync(candidate, constants.X_OK)
      const real = realpathSync(candidate)
      const info = statSync(real, { bigint: true })
      if (!info.isFile()) continue
      return `${real}:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
    } catch {
      continue
    }
  }
  return undefined
}

function readBundledCache(cacheFile, stamp) {
  if (!cacheFile || !stamp) return undefined
  try {
    const parsed = JSON.parse(readText(cacheFile) ?? "null")
    if (parsed?.stamp === stamp && Array.isArray(parsed.models) && parsed.models.length && parsed.models.every(model => typeof model?.slug === "string")) {
      return parsed.models
    }
  } catch {
    // Ignore corrupt or missing cache; fall back to spawning codex.
  }
  return undefined
}

function writeBundledCache(cacheFile, stamp, models) {
  if (!cacheFile || !stamp || !models?.length) return
  try {
    writeFile(cacheFile, JSON.stringify({ stamp, models }))
  } catch {
    // Cache writes are best-effort.
  }
}

// One local snapshot per catalog, overwritten on refresh and removed when rules are disabled.
function readSnapshot(file) {
  const saved = readJson(readText(file))
  if (saved?.configHash === undefined && saved?.providerHash === undefined && validModels(saved?.models)
    && Number.isFinite(saved.checkedAt) && saved.checkedAt <= Date.now() + 5000) {
    return { legacy: true, checkedAt: saved.checkedAt, models: saved.models }
  }
  if (typeof saved?.configHash !== "string" || !/^[a-f0-9]{64}$/.test(saved.configHash)) return
  if (saved.native === true) return saved
  return validModels(saved.models) && Number.isFinite(saved.checkedAt) && saved.checkedAt <= Date.now() + 5000 ? saved : undefined
}

function probeIdentity(settings) {
  const config = readToml(settings)
  const provider = config.profiles?.[config.profile]?.model_provider ?? config.model_provider
  const identity = [provider, config.model_providers?.[provider], config.openai_base_url]
  return { configHash: hash(settings), providerHash: hash(JSON.stringify(identity)) }
}

function providerState(home, snapshot, settings) {
  const cache = join(home, "models_cache.json")
  const local = stat(cache)
  let saved = readSnapshot(snapshot)
  if (saved?.legacy) {
    // Pre-hash snapshots are fallback only when the config predates the probe.
    if ((!local || local.mtimeMs <= saved.checkedAt) && stat(join(home, "config.toml"))?.mtimeMs <= saved.checkedAt) return { source: saved, fresh: false }
    saved = undefined
  }
  const identity = probeIdentity(settings)
  const changed = saved && saved.configHash !== identity.configHash
  // A different provider cannot use the previous provider's cache, even offline.
  if (changed && saved.providerHash !== identity.providerHash) return { fresh: false, providerChanged: true }
  const native = local && (!saved || saved.native || local.mtimeMs > saved.checkedAt)
  const source = native ? JSON.parse(readText(cache)) : saved?.native ? undefined : saved
  const checkedAt = native ? local.mtimeMs : saved?.checkedAt
  const fetchedAt = native && source?.fetched_at ? Date.parse(source.fetched_at) : checkedAt
  const fresh = Boolean(!changed && source && Date.now() - fetchedAt < 300_000)
  // Record only identity for native hits. Codex owns the models and their freshness timestamp.
  if (native && !saved && validModels(source.models)) {
    writeFile(snapshot, JSON.stringify({ ...identity, native: true }))
  }
  return { source, fetchedAt, fresh }
}

function differsFromBundled(stdout, fallback) {
  return Boolean(fallback && !isDeepStrictEqual(
    new Map(fallback.map(model => [model.slug, model])),
    new Map(stdout.map(model => [model.slug, model])),
  ))
}

function probeCodexAsync(dir, args = []) {
  return new Promise(resolve => {
    execFile("codex", ["debug", "models", "-c", 'cli_auth_credentials_store="ephemeral"', ...args], {
      cwd: dir, env: { ...process.env, CODEX_HOME: dir }, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
      timeout: 8000,
    }, (error, stdout) => resolve({ status: error ? 1 : 0, stdout: stdout ?? "" }))
  })
}

/** Refreshes the cached provider catalog outside SQLite and config.toml locks when its TTL expired. */
export async function refreshProviderModels({ home, agentEnv = {}, store, data }, rules) {
  if (!rules || !Object.values(rules).some(Boolean)) return
  try {
    if (!v.is(rulesSchema, rules)) return
    const { folder, codexHome, file, path, cache, receipt, snapshot, legacy, bundledCache } = resolvePaths({ home, agentEnv, store, data })
    if (!folder?.isDirectory()) return
    if ([file, path, receipt, legacy].some(name => {
      const entry = stat(name)
      return entry && !entry.isFile()
    })) return
    // syncModels reports an unowned or edited catalog as a conflict, and checks again under the lock.
    const installed = readText(path)
    const scoped = readText(receipt)
    if (installed === undefined ? scoped : hash(installed) !== (scoped ?? readText(legacy))) return
    const before = readText(file)
    if (readToml(before ?? "").model_catalog_json !== (installed === undefined ? undefined : path)) return
    const original = manageTomlString(before ?? "", "model_catalog_json", path, false)
    if ("refused" in original) return
    const { source, fresh } = providerState(codexHome, snapshot, original.text)
    if (fresh) return
    const dir = mkdtempSync(join(codexHome, ".everyplace-refresh-"))
    try {
      writeFile(join(dir, "config.toml"), original.text)
      const run = await probeCodexAsync(dir)
      const stdout = run.status === 0 ? readModels(run.stdout) : undefined
      let models = run.status === 0 ? readModels(readText(join(dir, "models_cache.json"))) : undefined
      if (!models && stdout) {
        if (!source?.models?.length) models = stdout
        else {
          const binStamp = codexBinaryStamp()
          let fallback = readBundledCache(bundledCache, binStamp)
          if (!fallback) {
            const bundled = await probeCodexAsync(dir, ["--bundled"])
            fallback = bundled.status === 0 ? readModels(bundled.stdout) : undefined
            writeBundledCache(bundledCache, binStamp, fallback)
          }
          if (differsFromBundled(stdout, fallback)) models = stdout
        }
      }
      models ??= source?.models
      if (readText(file) !== before) return
      if (!models?.length) return { probeFailed: true, configHash: hash(original.text), cacheStamp: fileStamp(cache).stamp }
      writeFile(snapshot, JSON.stringify({ ...probeIdentity(original.text), checkedAt: Date.now(), models }))
      return { refreshed: true }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  } catch {
    return
  }
}

// Codex treats model_catalog_json as authoritative, even for "debug models".
// Give just the refresh process a private home without our line. The user's
// active config, persistent credentials and provider cache stay in place.
function providerModels(home, snapshot, settings, prefetched, bundledCache) {
  const { source, fetchedAt, fresh, providerChanged } = providerState(home, snapshot, settings)
  if (fresh) return { models: source.models, fetchedAt }
  if (prefetched?.probeFailed && prefetched.configHash === hash(settings) && !source?.models?.length
    && fileStamp(join(home, "models_cache.json")).stamp === prefetched.cacheStamp) {
    if (providerChanged) return { detach: true }
    throw new Error("No Codex catalog")
  }

  const dir = mkdtempSync(join(home, ".everyplace-refresh-"))
  try {
    writeFile(join(dir, "config.toml"), settings)
    const probe = (...args) => spawnSync("codex", ["debug", "models", "-c", 'cli_auth_credentials_store="ephemeral"', ...args], {
      cwd: dir, env: { ...process.env, CODEX_HOME: dir }, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
      timeout: 8000, stdio: ["ignore", "pipe", "ignore"],
    })
    const run = probe()
    const stdout = run.status === 0 ? readModels(run.stdout) : undefined
    let models = run.status === 0 ? readModels(readText(join(dir, "models_cache.json"))) : undefined
    if (!models && stdout) {
      if (!source?.models?.length) models = stdout
      else {
        const binStamp = codexBinaryStamp()
        let fallback = readBundledCache(bundledCache, binStamp)
        if (!fallback) {
          const bundled = probe("--bundled")
          fallback = bundled.status === 0 ? readModels(bundled.stdout) : undefined
          writeBundledCache(bundledCache, binStamp, fallback)
        }
        if (differsFromBundled(stdout, fallback)) models = stdout
      }
    }
    models ??= source?.models
    if (!models?.length && providerChanged) return { detach: true }
    if (!models?.length) throw new Error("No Codex catalog")
    return { models, fetchedAt: Date.now(), refreshed: true }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function buildCatalog(source, rules, config) {
  const effective = []
  const incompatible = new Set()
  const pending = new Set(Object.keys(rules).filter(key => rules[key]))
  let applied = false, rejected = false
  const models = source.map(model => {
    const { slug } = model
    if (!slug.startsWith("gpt-")) return model
    pending.delete(slug.split("-").at(-1))
    pending.delete(slug)
    const defaults = modelRuleFor(rules, slug)
    if (!defaults) return model
    let updated
    try {
      updated = codexModelWith(model, defaults)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      rejected = true
      if (incompatible.size < maxReportedModels && v.is(ModelId, slug)) incompatible.add(slug)
      return model
    }
    applied = true
    if (effective.length < maxReportedModels) {
      const report = reportModel(updated, config)
      if (report) effective.push(report)
    }
    return updated
  })
  return {
    text: applied ? JSON.stringify({ models }) : undefined,
    report: {
      status: applied ? "applied" : pending.size || rejected ? "unsupported" : "off",
      models: effective,
      ...(pending.size && { unmatchedTargets: [...pending].sort() }),
      ...(incompatible.size && { incompatibleModels: [...incompatible].sort() }),
    },
  }
}

/** Returns the model report without locking or writing when `syncModels` would be a no-op; otherwise undefined. */
export function cachedModelReport({ home, agentEnv = {}, store }, rules) {
  if (!v.is(rulesSchema, rules)) return undefined
  try {
    const enabled = Object.values(rules).some(Boolean)
    const { folder, file, path, cache, receipt, snapshot, legacy } = resolvePaths({ home, agentEnv, store })
    const scopedEntry = stat(receipt)
    const legacyEntry = !scopedEntry && stat(legacy)
    if (!enabled) {
      if (scopedEntry || legacyEntry || stat(snapshot)) return undefined
      return result("off")
    }
    if (!folder?.isDirectory() || (scopedEntry && !scopedEntry.isFile()) || (legacyEntry && !legacyEntry.isFile()) || [file, path].some(name => {
      const entry = stat(name)
      return entry && !entry.isFile()
    })) return undefined
    const stamps = [fileStamp(file), fileStamp(path), fileStamp(cache), fileStamp(snapshot), fileStamp(receipt), fileStamp(legacy)]
    const stampKey = `${stamps.map(s => s.stamp).join("|")}|${JSON.stringify(rules)}`
    const cached = syncCache.get(`${store}\0${path}`)
    if (cached && cached.key === stampKey) {
      const age = Date.now() - cached.fetchedAt
      if (age < 300_000 && age >= -5000) return structuredClone(cached.report)
    }
  } catch {
    // Let syncModels report inaccessible paths under the revision lock.
  }
  return undefined
}

export function syncModels({ home, agentEnv = {}, store, data }, rules, prefetched) {
  const enabled = Object.values(rules).some(Boolean)
  const off = result("off")
  const conflict = result("conflict")
  let release
  try {
    if (!v.is(rulesSchema, rules)) return result("unsupported")
    const { folder, codexHome, file, path, cache, receipt, snapshot, legacy, bundledCache } = resolvePaths({ home, agentEnv, store, data })
    const cacheKey = `${store}\0${path}`
    if (!enabled) {
      rmSync(snapshot, { force: true })
      syncCache.delete(cacheKey)
    }
    const scopedEntry = stat(receipt)
    const legacyEntry = !scopedEntry && stat(legacy)
    if (!enabled && !scopedEntry && !legacyEntry) return off
    if (!folder) return result("missing")
    if (!folder.isDirectory() || (scopedEntry && !scopedEntry.isFile()) || (legacyEntry && !legacyEntry.isFile()) || [file, path].some(name => {
      const entry = stat(name)
      return entry && !entry.isFile()
    })) {
      syncCache.delete(cacheKey)
      return conflict
    }
    let stamps
    let stampKey
    if (enabled) {
      stamps = [fileStamp(file), fileStamp(path), fileStamp(cache), fileStamp(snapshot), fileStamp(receipt), fileStamp(legacy)]
      stampKey = `${stamps.map(s => s.stamp).join("|")}|${JSON.stringify(rules)}`
      const cached = syncCache.get(cacheKey)
      if (cached && cached.key === stampKey) {
        const age = Date.now() - cached.fetchedAt
        if (age < 300_000 && age >= -5000) return structuredClone(cached.report)
      }
    }
    release = lockFile(file)
    if (!release) return conflict
    const before = readText(file)
    const config = readToml(before ?? "")
    const previous = readText(path)
    const previousHash = previous === undefined ? undefined : hash(previous)
    const legacyHash = legacyEntry && config.model_catalog_json === path && previousHash ? readText(legacy) : undefined
    const migrate = legacyHash !== undefined && legacyHash === previousHash
    const owned = migrate ? legacyHash : readText(receipt)
    if (!owned && !enabled) return off
    if (owned && enabled && (!config.model_catalog_json || previous === undefined)) return conflict
    if (!owned && (previous !== undefined || config.model_catalog_json !== undefined)) return conflict
    const current = previousHash !== undefined && previousHash === owned
    if (enabled && previous !== undefined && !current) return conflict
    const original = manageTomlString(before ?? "", "model_catalog_json", path, false)
    if ("refused" in original) return conflict
    let fetchedAt
    let report
    let text
    if (enabled) {
      const provider = providerModels(codexHome, snapshot, original.text, prefetched, bundledCache)
      fetchedAt = provider.fetchedAt
      if (provider.detach) {
        report = result("unavailable")
      } else {
        ;({ text, report } = buildCatalog(provider.models, rules, config))
      }
      if (readText(file) !== before) return conflict
      if (provider.refreshed) writeFile(snapshot, JSON.stringify({ ...probeIdentity(original.text), checkedAt: fetchedAt, models: provider.models }))
    } else {
      report = off
    }
    const edit = text === undefined ? original : manageTomlString(before ?? "", "model_catalog_json", path, true)
    if ("refused" in edit) return conflict
    // Only replacements use replaceIfUnchanged. A probe can also race a no-op or removal.
    if (enabled && (text === previous || text === undefined) && readText(path) !== previous) return conflict
    let mutated = false
    if (text !== undefined) {
      if (text !== previous) {
        if (!replaceIfUnchanged(places, path, previous, text, 0o600)) return conflict
        mutated = true
      }
      if (text !== previous || migrate) {
        writeFile(receipt, hash(text))
        mutated = true
      }
    }
    if (edit.text !== (before ?? "")) {
      if (!replaceIfUnchanged(places, file, before, edit.text, stat(file)?.mode)) return conflict
      mutated = true
    }
    if (text === undefined) {
      if (current) {
        rmSync(path)
        mutated = true
      }
      rmSync(receipt, { force: true })
    }
    if (migrate) {
      rmSync(legacy, { force: true })
      mutated = true
    }
    if (enabled && !mutated && Number.isFinite(fetchedAt) && stamps.every(s => s.settled) && fileStamp(snapshot).stamp === stamps[3].stamp) {
      if (syncCache.size >= MAX_CACHE_ENTRIES) syncCache.clear()
      syncCache.set(cacheKey, { key: stampKey, fetchedAt, report: structuredClone(report) })
    } else {
      syncCache.delete(cacheKey)
    }
    return report
  } catch {
    return result("unavailable")
  } finally {
    release?.()
  }
}
