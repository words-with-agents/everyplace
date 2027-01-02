import { createHash, createHmac, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFile } from "./files.mjs"
import { label } from "./usage/parse.mjs"

const MAX_ROWS = 256
const RETENTION_DAYS = 90
const DAY_MS = 86_400_000
const KINDS = ["tool", "skill", "mcp"]
const rowKey = (row) => `${row.kind}\0${row.source ?? ""}\0${row.server}\0${row.name}`
const TOKENS = ["input", "cacheRead", "cacheWrite", "output"]

// Only the fields the server accepts leave this computer.
function pick({ kind, name, server, calls, errors, timed, durationMs, source, tokens }) {
  const row = { kind, name: label(name), server: kind === "mcp" ? label(server) : "", calls, errors, timed, durationMs }
  return kind === "model" ? { ...row, source, tokens: Object.fromEntries(TOKENS.map(field => [field, tokens[field]])) } : row
}

function merge(rows, row) {
  const key = rowKey(row)
  const into = rows.get(key)
  if (!into) {
    rows.set(key, row)
    return
  }
  for (const field of ["calls", "errors", "timed", "durationMs"]) into[field] += row[field]
  if (row.tokens) for (const field of TOKENS) into.tokens[field] += row.tokens[field]
}

// Keeps sessions and the busiest rows; the rest of each kind becomes one "Other" row.
function bound(rows) {
  const merged = new Map()
  for (const row of rows) merge(merged, pick(row))
  if (merged.size <= MAX_ROWS) return merged
  const kept = new Map()
  const rest = []
  for (const entry of merged) {
    const [key, row] = entry
    if (row.kind === "session" || row.kind === "model") kept.set(key, row)
    else rest.push(entry)
  }
  rest.sort(([keyA, a], [keyB, b]) => b.calls - a.calls || keyA.localeCompare(keyB))
  const room = MAX_ROWS - kept.size - KINDS.length
  for (const [key, row] of rest.slice(0, room)) kept.set(key, row)
  for (const [, row] of rest.slice(room))
    merge(kept, { ...row, name: "Other", server: row.kind === "mcp" ? "Other" : "" })
  return kept
}

function load(file) {
  try {
    const cache = JSON.parse(readFileSync(file, "utf8"))
    if (typeof cache.salt === "string" && cache.machines && typeof cache.machines === "object") return cache
  } catch {}
  return { salt: randomBytes(16).toString("hex"), machines: {} }
}

const UPLOAD_CONCURRENCY = 5

export async function shareUsage(data, machineId, summary, send, updatedAt = Date.now()) {
  mkdirSync(data, { recursive: true, mode: 0o700 })
  const file = join(data, "usage-shared.json")
  const cache = load(file)
  // Hashed so the cache holds neither the machine id nor any name.
  const machine = createHash("sha256").update(machineId).digest("hex")
  const days = Map.groupBy(summary, row => row.day)
  const previous = cache.machines[machine] ?? {}
  const first = new Date(updatedAt - (RETENTION_DAYS - 1) * DAY_MS).toISOString().slice(0, 10)
  const sent = Object.fromEntries(Object.entries(previous).filter(([day]) => day >= first && !days.has(day)))
  const pending = []
  for (const day of [...days.keys()].sort()) {
    const rows = [...bound(days.get(day))].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row)
    const hash = createHmac("sha256", cache.salt).update(JSON.stringify(rows)).digest("hex")
    if (previous[day] === hash) {
      sent[day] = hash
      continue
    }
    pending.push({ day, rows, hash })
  }
  let authError
  let failure
  let next = 0
  const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, pending.length) }, async () => {
    while (!authError && next < pending.length) {
      const { day, rows, hash } = pending[next++]
      try {
        const response = await send({ day, updatedAt, rows })
        if (response?.stored !== true) throw new Error("The server did not store this usage snapshot.")
        sent[day] = hash
      } catch (error) {
        if (error?.status === 401) {
          authError ??= error
          return
        }
        failure ??= error
      }
    }
  })
  await Promise.all(workers)
  // Keep confirmed days even if a 401 stopped the rest, so the next run sends only what is missing.
  if (Object.keys(sent).length !== Object.keys(previous).length || Object.entries(sent).some(([day, hash]) => previous[day] !== hash)) {
    cache.machines[machine] = sent
    try {
      writeFile(file, JSON.stringify(cache))
    } catch (error) {
      failure ??= error
    }
  }
  if (authError) throw authError
  if (failure) throw failure
}
