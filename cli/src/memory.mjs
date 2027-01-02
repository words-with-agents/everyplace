import { existsSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { standardPlaces } from "fleethosts/places"
import { editConfigFile, lockFile, readConfigFile, readText, readToml, replaceIfUnchanged } from "skillrc/io"
import { isRecord, writeDurableFile } from "./files.mjs"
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
      return replaceIfUnchanged(places, target, text, edited, statSync(target).mode & 0o7777) ? {} : { skipped: `${file} changed during the edit` }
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
  const problems = []
  let previous
  try {
    previous = JSON.parse(readText(receipt) ?? "{}")
    if (!isRecord(previous)) throw new Error("not a list of files")
  } catch (error) {
    return [`${receipt}: ${error.message}`]
  }
  const save = next => {
    if (Object.keys(next).length) writeDurableFile(receipt, JSON.stringify(next))
    else rmSync(receipt, { force: true })
    previous = next
  }
  const without = files => Object.fromEntries(Object.entries(previous).filter(([file]) => !files.includes(file)))
  const attempt = (file, edit) => {
    try {
      const { error, skipped } = edit() ?? {}
      if (!error && !skipped) return true
      problems.push(error ?? skipped)
    } catch (error) {
      problems.push(`${file}: ${error.message}`)
    }
  }

  if (on) {
    const restored = Object.entries(previous).filter(([file, value]) =>
      // existsSync would also report a file it may not reach as gone.
      attempt(file, () => !statSync(file, { throwIfNoEntry: false }) ? {} : file.endsWith(".toml")
        ? editCodex(file, false, value)
        : editConfigFile(places, file, root => root?.autoMemoryEnabled === false ? [{ path: claudeKey, value: value ?? undefined }] : [])))
    attempt(receipt, () => save(without(restored.map(([file]) => file))))
    return problems
  }

  const remember = (file, value) => {
    if (!Object.hasOwn(previous, file)) save({ ...previous, [file]: value })
  }
  // Reads first, so a file that is already off is not locked on every poll.
  const turnOff = (file, isOff, edit) => {
    const known = Object.hasOwn(previous, file)
    if (attempt(file, () => isOff() ? {} : edit()) || known || !Object.hasOwn(previous, file)) return
    // The file kept its value, so there is nothing to give back.
    attempt(receipt, () => save(without([file])))
  }
  const { accounts, codex, claude } = resolvedTargets(home, agentEnv)
  // Codex keeps no memories unless its config asks for them.
  if (existsSync(codex)) turnOff(codex, () => readToml(readText(codex)).features?.memories !== true, () => editCodex(codex, true, false, () => remember(codex, true)))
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
  const saysOff = root => root?.autoMemoryEnabled === false
  for (const file of [...existsSync(dirname(claude)) ? [claude] : [], ...launched]) {
    turnOff(file, () => saysOff(readConfigFile(file).root), () => editConfigFile(places, file, root => {
      if (saysOff(root)) return []
      remember(file, root?.autoMemoryEnabled ?? null)
      return [{ path: claudeKey, value: false }]
    }, { create: true }))
  }
  return problems
}
