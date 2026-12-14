import { spawnSync } from "node:child_process"
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { join, relative } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { standardPlaces } from "fleethosts/places"
import { agentLocations } from "@loadsheet/harnesses/locations"
import { codexModelSettings } from "@loadsheet/harnesses/codex-models"
import { codexModelWith } from "skillrc/definitions"
import { lockFile, manageTomlString, readText, readToml, replaceIfUnchanged } from "skillrc/io"
import * as v from "valibot"
import { maxReportedModels, ModelDefaults, ModelId, modelRuleFor, ModelTarget, ReportedModel } from "../../shared/model-settings.ts"
import { hash, writeFile } from "./files.mjs"

const places = standardPlaces("everyplace")
const result = status => ({ status, models: [] })
const stat = file => lstatSync(file, { throwIfNoEntry: false })
const rulesSchema = v.record(ModelTarget, v.nullable(ModelDefaults))

function readModels(text) {
  try {
    const models = JSON.parse(text)?.models
    if (Array.isArray(models) && models.length && models.every(model => typeof model?.slug === "string")) return models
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

// Codex treats model_catalog_json as authoritative, even for "debug models".
// Give just the refresh process a private home without our line. The user's
// active config, persistent credentials and provider cache stay in place.
function providerModels(home, snapshot, settings) {
  const cache = join(home, "models_cache.json")
  const local = stat(cache)
  const saved = JSON.parse(readText(snapshot) ?? "null")
  const native = local && (!saved || local.mtimeMs > saved.checkedAt)
  const source = native ? JSON.parse(readText(cache)) : saved
  const checkedAt = native ? local.mtimeMs : saved?.checkedAt
  const fetchedAt = source?.fetched_at ? Date.parse(source.fetched_at) : checkedAt
  if (source && Date.now() - fetchedAt < 300_000) return source.models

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
        const bundled = probe("--bundled")
        const fallback = bundled.status === 0 ? readModels(bundled.stdout) : undefined
        if (fallback && !isDeepStrictEqual(new Map(fallback.map(model => [model.slug, model])),
          new Map(stdout.map(model => [model.slug, model])))) models = stdout
      }
    }
    models ??= source?.models
    if (!models?.length) throw new Error("No Codex catalog")
    writeFile(snapshot, JSON.stringify({ checkedAt: Date.now(), models }))
    return models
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
    keepPrevious: !applied && rejected,
    report: {
      status: applied ? "applied" : pending.size || rejected ? "unsupported" : "off",
      models: effective,
      ...(pending.size && { unmatchedTargets: [...pending].sort() }),
      ...(incompatible.size && { incompatibleModels: [...incompatible].sort() }),
    },
  }
}

export function syncModels({ home, agentEnv = {}, store }, rules) {
  const enabled = Object.values(rules).some(Boolean)
  const off = result("off")
  const conflict = result("conflict")
  let release
  try {
    if (!v.is(rulesSchema, rules)) return result("unsupported")
    const at = agentLocations("codex", { home, env: agentEnv, cwd: home })
    const folder = stat(at.home)
    const codexHome = folder?.isDirectory() ? realpathSync(at.home) : at.home
    const file = join(codexHome, relative(at.home, at.mcp.files[0]))
    const path = join(codexHome, "everyplace-models.json")
    const id = hash(path)
    const receipt = join(store, `codex-models-${id}.json`)
    const snapshot = join(store, `codex-provider-${id}.json`)
    if (!enabled) rmSync(snapshot, { force: true })
    const legacy = join(store, "codex-models.json")
    const scopedEntry = stat(receipt)
    const legacyEntry = !scopedEntry && stat(legacy)
    if (!enabled && !scopedEntry && !legacyEntry) return off
    if (!folder) return result("missing")
    if (!folder.isDirectory() || (scopedEntry && !scopedEntry.isFile()) || (legacyEntry && !legacyEntry.isFile()) || [file, path].some(name => {
      const entry = stat(name)
      return entry && !entry.isFile()
    })) return conflict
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
    const { text, keepPrevious, report } = enabled ? buildCatalog(providerModels(codexHome, snapshot, original.text), rules, config) : { report: off }
    if (keepPrevious) return report
    const edit = text === undefined ? original : manageTomlString(before ?? "", "model_catalog_json", path, true)
    if ("refused" in edit) return conflict
    if (text !== undefined) {
      if (text !== previous && !replaceIfUnchanged(places, path, previous, text, 0o600)) return conflict
      if (text !== previous || migrate) writeFile(receipt, hash(text))
    }
    if (edit.text !== (before ?? "") && !replaceIfUnchanged(places, file, before, edit.text, stat(file)?.mode)) return conflict
    if (text === undefined) {
      if (current) rmSync(path)
      rmSync(receipt, { force: true })
    }
    if (migrate) rmSync(legacy, { force: true })
    return report
  } catch {
    return result("unavailable")
  } finally {
    release?.()
  }
}
