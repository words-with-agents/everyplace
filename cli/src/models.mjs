import { execFileSync } from "node:child_process"
import { lstatSync, rmSync } from "node:fs"
import { join } from "node:path"
import { standardPlaces } from "fleethosts/places"
import { agentLocations } from "@loadsheet/harnesses/locations"
import { codexModelSettings } from "@loadsheet/harnesses/codex-models"
import { codexModelWith } from "skillrc/definitions"
import { lockFile, manageTomlString, readText, readToml, replaceIfUnchanged } from "skillrc/io"
import * as v from "valibot"
import { maxReportedModels, ModelDefaults, ModelTarget, ReportedModel } from "../../shared/model-settings.ts"
import { hash, writeFile } from "./files.mjs"

const places = standardPlaces("everyplace")
const result = status => ({ status, models: [] })
const stat = file => lstatSync(file, { throwIfNoEntry: false })
const rulesSchema = v.record(ModelTarget, v.nullable(ModelDefaults))

function reportModel(model, config) {
  if (!v.is(ReportedModel.entries.slug, model.slug)) return
  const settings = { slug: model.slug, ...codexModelSettings(model, config) }
  return Object.fromEntries(Object.entries(ReportedModel.entries)
    .filter(([key, schema]) => settings[key] !== undefined && v.is(schema, settings[key]))
    .map(([key]) => [key, settings[key]]))
}

function buildCatalog(home, rules, config) {
  // The provider cache includes private models absent from the bundled catalog.
  const source = readText(join(home, "models_cache.json")) ?? execFileSync("codex", ["debug", "models", "--bundled"], {
    cwd: home, env: { ...process.env, CODEX_HOME: home }, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 10000, stdio: ["ignore", "pipe", "ignore"],
  })
  const effective = []
  const pending = new Set(Object.keys(rules).filter(key => rules[key]))
  let applied = false
  const models = JSON.parse(source).models.map(model => {
    const { slug } = model
    if (!slug.startsWith("gpt-")) return model
    const family = slug.split("-").at(-1)
    pending.delete(family)
    pending.delete(slug)
    const target = Object.hasOwn(rules, slug) ? slug : family
    if (!Object.hasOwn(rules, target) || !rules[target]) return model
    const updated = codexModelWith(model, rules[target])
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
      status: applied ? "applied" : pending.size ? "unsupported" : "off",
      models: effective,
      ...(pending.size && { unmatchedTargets: [...pending].sort() }),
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
    const file = at.mcp.files[0]
    const path = join(at.home, "everyplace-models.json")
    const receipt = join(store, `codex-models-${hash(path)}.json`)
    const legacy = join(store, "codex-models.json")
    const scopedEntry = stat(receipt)
    const legacyEntry = !scopedEntry && stat(legacy)
    if (!enabled && !scopedEntry && !legacyEntry) return off
    const folder = stat(at.home)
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
    const { text, report } = enabled ? buildCatalog(at.home, rules, config) : { report: off }
    const edit = manageTomlString(before ?? "", "model_catalog_json", path, text !== undefined)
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
  } catch (error) {
    return result(error instanceof RangeError ? "unsupported" : "unavailable")
  } finally {
    release?.()
  }
}
