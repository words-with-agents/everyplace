import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { standardPlaces } from "fleethosts/places"
import { editJsonText, isRecord, linkOnPath, lockFile, readText, readToml, replaceIfUnchanged, setTomlTable } from "skillrc/io"
import { locations } from "./agent-files.mjs"
import { claudePool, fileStamp, hasDuplicateJsonKeys, hash, manifestFile, pairingKey, regularFile, statStamp, writeFile } from "./files.mjs"
import { AGENT_SETTINGS, editable, pinned } from "./shared.mjs"

const places = standardPlaces("everyplace")
const template = "scripts/" + AGENT_SETTINGS
const MAX_ENFORCE_CACHE = 64
const enforceCache = new Map()

function resolvedTargets(home, agentEnv = {}) {
  const accounts = join(claudePool(home, agentEnv), "claude")
  const launched = agentEnv.CLAUDE_CONFIG_DIR && inside(accounts, agentEnv.CLAUDE_CONFIG_DIR)
  const env = launched ? { ...agentEnv, CLAUDE_CONFIG_DIR: undefined } : agentEnv
  const codex = locations("codex", home, env).mcp.files[0]
  const claude = join(locations("claude", home, env).home, "settings.json")
  return { accounts, codex, claude }
}

/** Files whose change could resolve an enrolled agent-settings conflict. */
export function settingsConflictPaths({ data, store, home, agentEnv = {} }) {
  const { accounts, codex, claude } = resolvedTargets(home, agentEnv)
  const paths = [
    join(data, "agent-settings-local.json"),
    join(store, template),
    manifestFile(store),
    codex,
    join(dirname(codex), "hooks.json"),
    claude,
    locations("gemini", home, agentEnv).mcp.files[0],
    accounts,
  ]
  const entries = lstatSync(accounts, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(accounts, { withFileTypes: true }) : []
  for (const entry of entries) {
    if (entry.isDirectory()) paths.push(join(accounts, entry.name, "settings.json"))
  }
  return paths
}
function check(ok) {
  if (!ok) throw new Error("Review agent settings")
}

function update(section, current, previous, desired, days) {
  check(isRecord(current) && isRecord(desired) && isDeepStrictEqual(Object.keys(previous).sort(), Object.keys(desired).sort()))
  for (const [key, value] of Object.entries(desired)) {
    if (section === "claude" && days !== undefined && key === "cleanupPeriodDays") {
      check(Number.isSafeInteger(value) && previous[key] === value)
      continue
    }
    check(Object.hasOwn(current, key))
    if (section === "claude" && key === "env") {
      update("env", current.env, previous.env, value)
      continue
    }
    check(["string", "boolean", "number"].includes(typeof value))
    check(pinned[section].includes(key) || (Object.hasOwn(editable[section], key) && editable[section][key](value)))
    const old = previous[key]
    check(current[key] === old || current[key] === value)
    if (old !== value) {
      check(!pinned[section].includes(key) && typeof old === typeof value)
      current[key] = value
    }
  }
}

function readSettings(text) {
  const values = JSON.parse(text)
  check(isRecord(values) && !hasDuplicateJsonKeys(text))
  return values
}

function cloneRecord(value) {
  if (Array.isArray(value)) return value.map(cloneRecord)
  if (value && typeof value === "object") {
    if (value instanceof Date) return new Date(value.getTime())
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {}
    for (const [key, item] of Object.entries(value)) copy[key] = cloneRecord(item)
    return copy
  }
  return value
}

function editTomlScalar(text, doc, key, value, nested = false) {
  const expected = nested ? doc : Object.assign(Object.create(null), doc, { [key]: value })
  const assignments = /^[ \t]*([\w-]+|"(?:[^"\\\r\n]|\\[^\r\n])*"|'[^'\r\n]*')[ \t]*=[ \t]*/gm
  const scalar = /(?:"""(?:\\[\s\S]|[^"\\]|"{1,2}(?!"))*?"{3,5}|'''[\s\S]*?'{3,5}|"(?:[^"\\\r\n]|\\[^\r\n])*"|'[^'\r\n]*'|[^\s#"']+)(?=[ \t]*(?:#|\r?$))/my
  for (const match of text.matchAll(assignments)) {
    try {
      const spelling = match[1]
      if (spelling !== key && (!(spelling.startsWith('"') || spelling.startsWith("'")) || !Object.hasOwn(readToml(spelling + " = 0"), key))) continue
      const start = match.index + match[0].length
      scalar.lastIndex = start
      if (!scalar.test(text)) continue
      const edited = text.slice(0, start) + JSON.stringify(value) + text.slice(scalar.lastIndex)
      const parsed = readToml(edited)
      if (isDeepStrictEqual(parsed, expected)) return { text: edited, doc: parsed }
    } catch {
      continue
    }
  }
  check(false)
}

function setCodexFeature(text, name, enabled) {
  const doc = readToml(text)
  if (doc.features?.[name] === enabled) return text
  const newline = text.includes("\r\n") ? "\r\n" : "\n"
  const line = `${name} = ${enabled}`
  if (!Object.hasOwn(doc, "features")) {
    text += newline + "[features]" + newline + line + newline
    doc.features = Object.create(null)
  } else {
    check(isRecord(doc.features))
    if (typeof doc.features[name] === "boolean") {
      doc.features[name] = enabled
      return editTomlScalar(text, doc, name, enabled, true).text
    }
    check(!Object.hasOwn(doc.features, name))
    text = text.replace(/^[ \t]*\[features\][ \t]*(?:#[^\r\n]*)?(?=\r?$)/m, "$&" + newline + line)
  }
  doc.features[name] = enabled
  check(isDeepStrictEqual(readToml(text), doc))
  return text
}

function enforceMcp(text, policy) {
  check(isDeepStrictEqual(policy, { apps: false, only: "everyplace", remove: ["node_repl", "cua_repl"] }))
  const servers = readToml(text).mcp_servers
  check(isRecord(servers?.everyplace) && (servers.everyplace.enabled ?? true) === true)
  for (const name of Object.keys(servers)) {
    if (name === policy.only) continue
    check(policy.remove.includes(name))
    const edit = setTomlTable(places, text, "mcp_servers", name, undefined)
    check(edit.text)
    text = edit.text
  }
  return setCodexFeature(text, "apps", false)
}

function keepClaudeHistory(settings, days, pin = 0) {
  if (days === undefined) return
  const current = settings.cleanupPeriodDays
  check(current === undefined || Number.isSafeInteger(current))
  settings.cleanupPeriodDays = Math.max(current ?? 0, days, pin)
}

function plan(file, agent, previous, desired, enrolling, policy, days, memory) {
  check(lstatSync(file).isFile())
  const before = readFileSync(file, "utf8")
  const parse = agent === "codex" ? readToml : readSettings
  const current = parse(before)
  const next = agent === "codex" ? cloneRecord(current) : structuredClone(current)
  if (agent === "gemini") {
    // A session count can evict a new conversation regardless of its age.
    next.general ??= {}
    next.general.sessionRetention ??= {}
    check(isRecord(next.general.sessionRetention))
    next.general.sessionRetention.enabled = false
  } else {
    update(agent, next, previous, desired, days)
    if (agent === "claude") {
      keepClaudeHistory(next, days, desired.cleanupPeriodDays)
      if (memory !== undefined) next.autoMemoryEnabled = memory
    }
    if (agent === "codex" && days !== undefined) {
      check((current.history?.persistence ?? "save-all") === "save-all" && current.history?.max_bytes === undefined)
    }
  }
  if (agent === "codex" && enrolling) {
    for (const [key, value] of Object.entries(desired)) {
      if (Object.hasOwn(editable.codex, key)) editTomlScalar(before, current, key, typeof value === "string" ? "" : 0)
    }
  }
  if (policy === undefined && (agent !== "codex" || memory === undefined) && isDeepStrictEqual(current, next)) return
  let after = before
  if (agent !== "codex") {
    after = editJsonText(before, current, next)
    check(after && isDeepStrictEqual(readSettings(after), next))
  } else {
    let updated = current
    for (const [key, value] of Object.entries(desired)) {
      if (current[key] === value) continue
      const result = editTomlScalar(after, updated, key, value)
      after = result.text
      updated = result.doc
    }
    check(isDeepStrictEqual(updated, next))
    if (policy !== undefined) after = enforceMcp(after, policy)
    if (memory !== undefined) after = setCodexFeature(after, "memories", memory)
  }
  if (before !== after) return { file, before, after, agent }
}

// Codex has no hooks.json until something writes one.
const ownFile = file => lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? true
const without = (groups, others) => groups.filter(group => !others.some(other => isDeepStrictEqual(group, other)))

// `_shared` holds what every enrolled computer gets. Its hooks run commands, so a computer applies only the version
// that was enabled on it.
function readShared(shared = {}) {
  check(isRecord(shared) && Object.keys(shared).every(agent => ["codex", "claude"].includes(agent)))
  for (const [agent, values] of Object.entries(shared)) {
    check(isRecord(values) && Object.keys(values).every(key => key === "hooks" || agent === "claude" && key === "attribution"))
    const { attribution = {}, hooks = {} } = values
    check(isRecord(attribution) && Object.entries(attribution).every(([key, value]) => ["commit", "pr"].includes(key) && typeof value === "string"))
    check(isRecord(hooks) && Object.values(hooks).every(groups => Array.isArray(groups) && groups.every(group =>
      isRecord(group) && Array.isArray(group.hooks) && group.hooks.length > 0
      && group.hooks.every(hook => isRecord(hook) && hook.type === "command" && typeof hook.command === "string" && hook.command))))
  }
  return shared
}

// `mine` is what Everyplace added to this file before. Only those hooks are taken out, so a hook that was already
// on this computer stays, even when a shared one matches it.
function planShared(file, agent, mine = {}, desired = {}, before = readText(file)) {
  check(ownFile(file))
  const current = readSettings(before ?? "{}")
  const next = structuredClone(current)
  if (desired.attribution) next.attribution = { ...next.attribution, ...desired.attribution }
  const events = new Set([...Object.keys(mine), ...Object.keys(desired.hooks ?? {})])
  if (events.size) next.hooks ??= {}
  const added = {}
  for (const event of events) {
    const wanted = desired.hooks?.[event] ?? []
    const old = mine[event] ?? []
    const retired = without(old, wanted)
    const kept = without(next.hooks[event] ?? [], retired)
    const missing = without(wanted, kept)
    next.hooks[event] = [...kept, ...missing]
    added[event] = [...without(old, [...retired, ...missing]), ...missing]
    if (!next.hooks[event].length) delete next.hooks[event]
  }
  return { added, edit: isDeepStrictEqual(current, next) ? undefined : { file, before, after: JSON.stringify(next, null, 2) + "\n", agent } }
}

const inside = (dir, path) => !relative(dir, path).startsWith("..")

function fill(target, previous, desired, allowed) {
  for (const [key, value] of Object.entries(desired)) {
    if (Object.hasOwn(allowed, key) && (!Object.hasOwn(target, key) || target[key] === previous?.[key])) target[key] = value
  }
}

// A session the account launcher starts reads the settings.json in its account folder, not the enrolled one.
// It gets the values an agent may change. One changed by hand in that folder is kept.
function planAccount(file, previous, desired, firstSync, days, memory) {
  const before = readFileSync(file, "utf8")
  const current = readSettings(before)
  const next = structuredClone(current)
  // Login seeds both TTLs. Only use that baseline on first contact with a launcher account.
  if (firstSync && current.forceLoginMethod === "claudeai" && current.autoContinueAtUsageLimit === true
    && current.statusLine?.type === "command" && typeof current.statusLine.command === "string"
    && current.statusLine.command.endsWith(" --teleproxy-status-line"))
    previous = { ...previous, promptCacheTtl: "1h", subagentPromptCacheTtl: "1h" }
  fill(next, previous, desired, editable.claude)
  keepClaudeHistory(next, days, desired.cleanupPeriodDays)
  if (memory !== undefined) next.autoMemoryEnabled = memory
  if (isRecord(desired.env) && Object.keys(desired.env).some(key => Object.hasOwn(editable.env, key))) {
    check(next.env === undefined || isRecord(next.env))
    next.env ??= {}
    fill(next.env, previous?.env, desired.env, editable.env)
  }
  if (isDeepStrictEqual(current, next)) return
  const after = JSON.stringify(next, null, 2) + "\n"
  return { file, before, after, agent: "claude" }
}

function dirIdentity(dir) {
  const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false })
  return stat?.isDirectory() ? `${stat.dev}:${stat.ino}:${stat.mode}` : "missing"
}

export function syncSettings({ data, store, home, agentEnv = {} }, config, mode = "sync", profile, report = {}) {
  const receipt = join(data, "agent-settings-local.json")
  const releases = []
  let enforceKey
  let enforceSettled = false
  try {
    const pairing = pairingKey(config)
    if (mode === "disable") {
      enforceCache.delete(receipt)
      rmSync(receipt, { force: true })
      return "off"
    }
    const { accounts, codex, claude } = resolvedTargets(home, agentEnv)
    if (mode === "enforce" && !profile) {
      const stamps = [
        statStamp(receipt),
        fileStamp(join(store, template)),
        statStamp(manifestFile(store)),
        fileStamp(codex),
      ]
      if (stamps[0].stamp === "missing") return "off"
      enforceKey = `${pairing}|${store}|${codex}|${claude}|${dirIdentity(join(store, "scripts"))}|${dirIdentity(dirname(codex))}|${stamps.map(s => s.stamp).join("|")}`
      const hit = enforceCache.get(receipt)
      if (hit && hit.key === enforceKey) {
        report.historyDays = hit.historyDays
        return hit.status
      }
      enforceSettled = stamps.every(s => s.settled)
    }
    const saved = JSON.parse(readText(receipt) ?? "null")
    if (!profile && saved?.pairing !== pairing) return "off"
    const key = profile ?? saved.key
    check(regularFile(store, template))
    const text = readFileSync(join(store, template), "utf8")
    check(JSON.parse(readFileSync(manifestFile(store), "utf8")).files[template] === hash(text))
    const profiles = readSettings(text)
    const days = profiles._historyDays
    check(days === undefined || (Number.isSafeInteger(days) && days >= 30 && days <= 3650))
    const memory = profiles._memory
    check(memory === undefined || typeof memory === "boolean")
    check(Object.hasOwn(profiles, key))
    const desired = profiles[key]
    check(isRecord(desired))
    const agents = ["codex", "claude"].filter(agent => Object.hasOwn(desired, agent))
    check(agents.length > 0 && agents.length === Object.keys(desired).length)
    // Inside a session of the account launcher, CLAUDE_CONFIG_DIR names that account's folder, never the enrolled one.
    // The account folders belong to the computer, not to one profile's data folder.
    const paths = Object.fromEntries(agents.map(agent => [agent, agent === "codex" ? codex : claude]))
    const previous = profile ? desired : saved.values
    check(profile || isDeepStrictEqual(paths, saved.paths))
    const targets = { ...paths }
    if (days !== undefined && mode !== "enforce") {
      const file = locations("gemini", home, agentEnv).mcp.files[0]
      if (lstatSync(file, { throwIfNoEntry: false })) targets.gemini = file
    }
    const shared = mode === "enforce" ? {} : readShared(profiles._shared)
    check(profile || mode === "enforce" || isDeepStrictEqual(shared, saved.shared ?? {}))
    const edits = []
    const addedHooks = {}
    // The shared part goes on top of the edit already planned for the same file.
    const share = (file, agent, edit) => {
      const id = hash(file)
      const planned = planShared(file, agent, saved?.addedHooks?.[id], shared[agent], edit?.after)
      addedHooks[id] = planned.added
      const result = planned.edit && edit ? { ...planned.edit, before: edit.before } : planned.edit ?? edit
      if (result) edits.push(result)
    }
    for (const [agent, file] of Object.entries(targets)) {
      const policy = agent === "codex" ? profiles._codexMcp : undefined
      if (mode === "enforce" && policy === undefined) continue
      check(lstatSync(dirname(file)).isDirectory())
      if (mode !== "check") {
        const release = lockFile(file)
        check(release)
        releases.push(release)
      }
      const edit = mode === "enforce"
        ? plan(file, agent, {}, {}, false, policy)
        : plan(file, agent, previous[agent], desired[agent], Boolean(profile), policy, days, memory)
      if (agent === "claude") {
        share(file, agent, edit)
        continue
      }
      if (edit) edits.push(edit)
      if (agent !== "codex" || mode === "enforce" || !shared.codex && !saved?.shared?.codex) continue
      const hooksFile = join(dirname(file), "hooks.json")
      if (mode !== "check") {
        const release = lockFile(hooksFile)
        check(release)
        releases.push(release)
      }
      share(hooksFile, agent)
    }
    // The local receipt retains one hash per present account file until removal or disable.
    const accountFiles = []
    const known = new Set(saved?.accountFiles)
    if (mode !== "enforce" && desired.claude) {
      const entries = lstatSync(accounts, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(accounts, { withFileTypes: true }) : []
      for (const entry of entries) {
        const file = join(accounts, entry.name, "settings.json")
        if (!entry.isDirectory() || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue
        if (mode !== "check") {
          const release = lockFile(file)
          check(release)
          releases.push(release)
        }
        const id = hash(file)
        accountFiles.push(id)
        share(file, "claude", planAccount(file, previous.claude, desired.claude, !known.has(id), days, memory))
      }
    }
    if (mode === "check" && edits.length) return "pending"
    for (const { file, before, after, agent } of edits) {
      if (before !== undefined) {
        check(!linkOnPath(data, "private/settings-backups"))
        writeFile(join(data, "private", "settings-backups", agent + "-" + hash(before)), before)
      }
      check(ownFile(file) && replaceIfUnchanged(places, file, before, after, 0o600))
    }
    accountFiles.sort()
    const current = { pairing, key, paths, values: desired, shared, addedHooks, accountFiles }
    if (mode !== "check" && mode !== "enforce" && !isDeepStrictEqual(saved, current)) writeFile(receipt, JSON.stringify(current))
    report.historyDays = days
    if (edits.length > 0) report.changed = true
    if (mode === "enforce" && !profile) {
      if (edits.length === 0 && enforceSettled) {
        if (enforceCache.size >= MAX_ENFORCE_CACHE) enforceCache.clear()
        enforceCache.set(receipt, { key: enforceKey, status: "synced", historyDays: days })
      } else {
        enforceCache.delete(receipt)
      }
    } else if (edits.length > 0 || !isDeepStrictEqual(saved, current)) {
      enforceCache.delete(receipt)
    }
    return "synced"
  } catch {
    enforceCache.delete(receipt)
    return "conflict"
  } finally {
    for (const release of releases) release()
  }
}
