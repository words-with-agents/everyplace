import { chmodSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync, type StatementSync } from "node:sqlite"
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

export function recordUsage(directory: string, prompts = false, flushIntervalMs = 1000) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, "teleproxy.db")
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec("PRAGMA busy_timeout = 1000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL")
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
    } catch {}
  }, flushIntervalMs)
  timer.unref()

  const close = () => {
    if (closed) return
    clearInterval(timer)
    try {
      flush()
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
