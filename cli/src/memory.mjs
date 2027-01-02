import { existsSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { standardPlaces } from "fleethosts/places"
import { editConfigFile, lockFile, readText, readToml, replaceIfUnchanged } from "skillrc/io"
import { writeFile } from "./files.mjs"
import { resolvedTargets } from "./settings.mjs"

const places = standardPlaces("everyplace")
const claudeKey = ["autoMemoryEnabled"]

/** Changes `memories` under Codex's features from one value to the other, however the file spells it. */
function editCodex(file, from, to, before) {
  const target = realpathSync(file)
  const release = lockFile(target)
  if (!release) return { skipped: `${file} is locked by another program` }
  try {
    const text = readText(target)
    const wanted = readToml(text)
    if (wanted.features?.memories !== from) return {}
    wanted.features.memories = to
    for (const match of text.matchAll(/(memories["']?[ \t]*=[ \t]*)(?:true|false)/g)) {
      const edited = text.slice(0, match.index) + match[1] + to + text.slice(match.index + match[0].length)
      if (!isDeepStrictEqual(readToml(edited), wanted)) continue
      before?.()
      return replaceIfUnchanged(places, target, text, edited, undefined) ? {} : { skipped: `${file} changed during the edit` }
    }
    return { error: `${file} sets memories in a way Everyplace cannot edit` }
  } finally {
    release()
  }
}

/**
 * Follows the profile's agent memory switch. Off turns memory off in Codex, Claude Code and its launcher accounts.
 * The receipt keeps what each file said before: true, or null when it said nothing. Back on, those values return,
 * so a file where memory was already off stays off. Returns what could not be changed, for the next sync to retry.
 */
export function syncMemory({ data, home, agentEnv }, on) {
  const receipt = join(data, "agent-memory.json")
  const previous = JSON.parse(readText(receipt) ?? "{}")
  const problems = []
  const attempt = (file, edit) => {
    try {
      const { error, skipped } = edit()
      if (!error && !skipped) return true
      problems.push(error ?? skipped)
    } catch (error) {
      problems.push(`${file}: ${error.message}`)
    }
  }

  if (on) {
    for (const [file, value] of Object.entries(previous)) {
      const restored = !existsSync(file) || attempt(file, () => file.endsWith(".toml")
        ? editCodex(file, false, value)
        : editConfigFile(places, file, root => root?.autoMemoryEnabled === false ? [{ path: claudeKey, value: value ?? undefined }] : []))
      if (restored) delete previous[file]
    }
    if (Object.keys(previous).length) writeFile(receipt, JSON.stringify(previous))
    else rmSync(receipt, { force: true })
    return problems
  }

  const remember = (file, value) => {
    if (Object.hasOwn(previous, file)) return
    previous[file] = value
    writeFile(receipt, JSON.stringify(previous))
  }
  const { accounts, codex, claude } = resolvedTargets(home, agentEnv)
  // Codex keeps no memories unless its config asks for them.
  if (existsSync(codex)) attempt(codex, () => editCodex(codex, true, false, () => remember(codex, true)))
  const launched = []
  if (existsSync(accounts)) attempt(accounts, () => {
    for (const entry of readdirSync(accounts, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(accounts, entry.name)
      const file = join(dir, "settings.json")
      // Login initializes settings in unused directories before registering the launcher.
      if (existsSync(file) || existsSync(join(dir, "launch.mjs"))) launched.push(file)
    }
    return {}
  })
  for (const file of [...existsSync(dirname(claude)) ? [claude] : [], ...launched]) {
    attempt(file, () => editConfigFile(places, file, root => {
      if (root?.autoMemoryEnabled === false) return []
      remember(file, root?.autoMemoryEnabled ?? null)
      return [{ path: claudeKey, value: false }]
    }, { create: true }))
  }
  return problems
}
