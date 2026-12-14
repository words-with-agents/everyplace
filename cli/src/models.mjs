import { execFileSync } from "node:child_process"
import { lstatSync, rmSync } from "node:fs"
import { join } from "node:path"
import { standardPlaces } from "fleethosts/places"
import { agentLocations } from "@loadsheet/harnesses/locations"
import { codexModelSettings } from "@loadsheet/harnesses/codex-models"
import { codexModelWith } from "skillrc/definitions"
import { lockFile, manageTomlString, readText, readToml, replaceIfUnchanged } from "skillrc/io"
import * as v from "valibot"
import { ModelDefaults, ModelReport, ModelTarget } from "../../shared/model-settings.ts"
import { hash, writeFile } from "./files.mjs"

const places = standardPlaces("everyplace")
const result = status => ({ status, models: [] })
const stat = file => lstatSync(file, { throwIfNoEntry: false })
const rulesSchema = v.record(ModelTarget, v.nullable(ModelDefaults))

function buildCatalog(home, rules, config) {
  // The provider cache includes private models absent from the bundled catalog.
  const source = readText(join(home, "models_cache.json")) ?? execFileSync("codex", ["debug", "models", "--bundled"], {
    cwd: home, env: { ...process.env, CODEX_HOME: home }, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 10000, stdio: ["ignore", "pipe", "ignore"],
  })
  const effective = []
  const pending = new Set(Object.keys(rules).filter(key => rules[key]))
  const models = JSON.parse(source).models.map(model => {
    const { slug } = model
    if (!slug.startsWith("gpt-")) return model
    const family = slug.split("-").at(-1)
    pending.delete(family)
    pending.delete(slug)
    const target = Object.hasOwn(rules, slug) ? slug : family
    if (!Object.hasOwn(rules, target) || !rules[target]) return model
    const updated = codexModelWith(model, rules[target])
    effective.push({ slug, ...codexModelSettings(updated, config) })
    return updated
  })
  if (pending.size) throw new RangeError("No matching Codex model")
  if (!effective.length) return null
  const report = v.parse(ModelReport, { status: "applied", models: effective })
  return { text: JSON.stringify({ models }), report }
}

export function syncModels({ home, agentEnv = {}, store }, rules) {
  const receipt = join(store, "codex-models.json")
  const enabled = Object.values(rules).some(Boolean)
  const off = result("off")
  const conflict = result("conflict")
  let release
  try {
    if (!enabled && !stat(receipt)) return off
    if (!v.is(rulesSchema, rules)) return result("unsupported")
    const at = agentLocations("codex", { home, env: agentEnv, cwd: home })
    const file = at.mcp.files[0]
    const path = join(at.home, "everyplace-models.json")
    const folder = stat(at.home)
    if (!folder) return result("missing")
    if (!folder.isDirectory() || [file, path, receipt].some(name => {
      const entry = stat(name)
      return entry && !entry.isFile()
    })) return conflict
    release = lockFile(file)
    if (!release) return conflict
    const owned = readText(receipt)
    const before = readText(file)
    const config = readToml(before ?? "")
    const previous = readText(path)
    if (owned && enabled && (!config.model_catalog_json || previous === undefined)) return conflict
    if (!owned && (previous !== undefined || config.model_catalog_json !== undefined)) return conflict
    const current = previous !== undefined && hash(previous) === owned
    if (enabled && previous !== undefined && !current) return conflict
    const catalog = enabled ? buildCatalog(at.home, rules, config) : null
    const edit = manageTomlString(before ?? "", "model_catalog_json", path, !!catalog)
    if ("refused" in edit) return conflict
    if (catalog && catalog.text !== previous) {
      if (!replaceIfUnchanged(places, path, previous, catalog.text, 0o600)) return conflict
      writeFile(receipt, hash(catalog.text))
    }
    if (edit.text !== (before ?? "") && !replaceIfUnchanged(places, file, before, edit.text, stat(file)?.mode)) return conflict
    if (!catalog) {
      if (current) rmSync(path)
      rmSync(receipt, { force: true })
    }
    return catalog?.report ?? off
  } catch (error) {
    return result(error instanceof RangeError ? "unsupported" : "unavailable")
  } finally {
    release?.()
  }
}
