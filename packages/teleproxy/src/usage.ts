import { maintain, openLocalStore } from "@everyplace/ai-recovery/local-store"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import type { StatementSync } from "node:sqlite"
import type { RequestMetrics } from "./server.ts"

interface RequestDelta {
  day: string
  endpoint: string
  route: string
  requests: number
  errors: number
  bytes: number
  durationMs: number
}

interface TokenDelta {
  day: string
  endpoint: string
  client: string
  requests: number
  input: number
  cached: number
  output: number
  reasoning: number
}

interface SignalDelta {
  day: string
  signal: string
  hits: number
}

const utcDay = () => new Date().toISOString().slice(0, 10)

// The CLI reads 30 days of these counters; 90 leaves room for a longer report. All three tables are one row per day and key.
const USAGE_DAYS = 90
const MAINTAIN_INTERVAL_MS = 60 * 60_000
const CLOSE_BUSY_MS = 2000
const usageBudgets = (tables: string[], now = Date.now()) => {
  const before = new Date(now - USAGE_DAYS * 86_400_000).toISOString().slice(0, 10)
  return tables.map(table => ({ table, column: "day", before }))
}

export function recordUsage(directory: string, prompts = false, flushIntervalMs = 1000) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, "teleproxy.db")
  const db = openLocalStore(file, { busyMs: 1000 })
  db.exec(`CREATE TABLE IF NOT EXISTS requests (
    day TEXT, endpoint TEXT, route TEXT, requests INTEGER, errors INTEGER, bytes INTEGER, durationMs INTEGER,
    PRIMARY KEY (day, endpoint, route)
  )`)
  const add = db.prepare(`INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(day, endpoint, route) DO UPDATE SET
      requests = requests + excluded.requests,
      errors = errors + excluded.errors,
      bytes = bytes + excluded.bytes,
      durationMs = durationMs + excluded.durationMs`)
  db.exec(`CREATE TABLE IF NOT EXISTS client_tokens (
    day TEXT, endpoint TEXT, client TEXT, requests INTEGER, input INTEGER, cached INTEGER, output INTEGER, reasoning INTEGER,
    PRIMARY KEY (day, endpoint, client)
  )`)
  const addTokens = db.prepare(`INSERT INTO client_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(day, endpoint, client) DO UPDATE SET
      requests = requests + excluded.requests,
      input = input + excluded.input,
      cached = cached + excluded.cached,
      output = output + excluded.output,
      reasoning = reasoning + excluded.reasoning`)

  let increment: StatementSync | undefined
  if (prompts) {
    db.exec(`CREATE TABLE IF NOT EXISTS prompt_signals (
      day TEXT, signal TEXT, hits INTEGER, PRIMARY KEY (day, signal)
    )`)
    increment = db.prepare(`INSERT INTO prompt_signals VALUES (?, ?, ?)
      ON CONFLICT(day, signal) DO UPDATE SET hits = hits + excluded.hits`)
  }

  const tables = ["requests", "client_tokens"]
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompt_signals'").get()) tables.push("prompt_signals")
  let lastMaintainedAt = -Infinity
  // Teleproxy runs for weeks, so the hourly cleanup rides the flush timer instead of only the first open.
  const tidy = (now = Date.now()) => {
    if (now >= lastMaintainedAt && now - lastMaintainedAt < MAINTAIN_INTERVAL_MS) return
    maintain(db, { name: "usage", budgets: usageBudgets(tables, now), now })
    lastMaintainedAt = now
  }
  tidy()
  // SQLite waits on the event loop that serves every request. A busy flush keeps its counters for the next tick instead.
  db.exec("PRAGMA busy_timeout = 0")

  const requestDeltas = new Map<string, RequestDelta>()
  const tokenDeltas = new Map<string, TokenDelta>()
  const signalDeltas = new Map<string, SignalDelta>()
  let closed = false

  const flush = () => {
    if (closed || (!requestDeltas.size && !tokenDeltas.size && !signalDeltas.size)) return
    db.exec("BEGIN")
    try {
      for (const delta of requestDeltas.values()) {
        add.run(delta.day, delta.endpoint, delta.route, delta.requests, delta.errors, delta.bytes, delta.durationMs)
      }
      for (const delta of tokenDeltas.values()) {
        addTokens.run(delta.day, delta.endpoint, delta.client, delta.requests, delta.input, delta.cached, delta.output, delta.reasoning)
      }
      if (increment) {
        for (const delta of signalDeltas.values()) {
          increment.run(delta.day, delta.signal, delta.hits)
        }
      }
      db.exec("COMMIT")
    } catch (error) {
      try { db.exec("ROLLBACK") } catch {}
      throw error
    }
    requestDeltas.clear()
    tokenDeltas.clear()
    signalDeltas.clear()
  }

  const timer = setInterval(() => {
    try {
      flush()
      tidy()
    } catch {}
  }, flushIntervalMs)
  timer.unref()

  const close = () => {
    if (closed) return
    clearInterval(timer)
    try {
      // There is no next tick, so this flush waits for another writer.
      db.exec(`PRAGMA busy_timeout = ${CLOSE_BUSY_MS}`)
      flush()
    } catch (error) {
      // The low byte holds the primary code. 5 is SQLITE_BUSY: give up on these counters and let the process stop normally.
      if (((error as { errcode: number }).errcode & 255) !== 5) throw error
      process.stderr.write(`${JSON.stringify({ event: "usage_error", code: "SQLITE_BUSY" })}\n`)
    } finally {
      closed = true
      db.close()
    }
  }

  const request = (event: RequestMetrics) => {
    if (closed) return
    const day = utcDay()
    const key = `${day}\0${event.endpoint}\0${event.route}`
    const existing = requestDeltas.get(key)
    if (existing) {
      existing.requests += 1
      existing.errors += Number(event.failed)
      existing.bytes += event.bytes
      existing.durationMs += event.durationMs
    } else {
      requestDeltas.set(key, {
        day, endpoint: event.endpoint, route: event.route,
        requests: 1, errors: Number(event.failed), bytes: event.bytes, durationMs: event.durationMs,
      })
    }
    if (!event.tokens) return
    const tokenKey = `${day}\0${event.endpoint}\0${event.client}`
    const counted = tokenDeltas.get(tokenKey)
    if (counted) {
      counted.requests += 1
      counted.input += event.tokens.input
      counted.cached += event.tokens.cached
      counted.output += event.tokens.output
      counted.reasoning += event.tokens.reasoning
    } else {
      tokenDeltas.set(tokenKey, { day, endpoint: event.endpoint, client: event.client, requests: 1, ...event.tokens })
    }
  }

  if (!prompts) return { request, flush, close }

  const signals = (hits: Set<string>) => {
    if (closed || !hits.size) return
    const day = utcDay()
    for (const signal of hits) {
      const key = `${day}\0${signal}`
      const existing = signalDeltas.get(key)
      if (existing) existing.hits += 1
      else signalDeltas.set(key, { day, signal, hits: 1 })
    }
  }

  return { request, signals, flush, close }
}
