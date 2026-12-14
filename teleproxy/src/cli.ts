#!/usr/bin/env node
import type { AddressInfo } from "node:net"
import { createTeleproxy, loadConfig } from "./server.ts"
import { client, control } from "./control.ts"
import { login, privateDirectory } from "./accounts.ts"

const drainMs = 2000
const dir = process.env.TELEPROXY_POOL_DIR
const [command, provider, name] = process.argv.slice(2)
if (command) {
  if (!dir) throw new Error("Set TELEPROXY_POOL_DIR for pool commands")
  privateDirectory(dir)
  if (command === "login") {
    if (process.env.TELEPROXY_POOL_READ_ONLY === "1") throw new Error("Read-only pool")
    login(dir, provider, name)
    console.log(await client(dir, "/reload"))
  } else if (command === "status") console.log(await client(dir, "/status"))
  else if (command === "logout" && provider) console.log(await client(dir, "/logout", provider))
  else throw new Error("Use login <claude|codex> <name>, logout <id>, or status")
  process.exit(0)
}

let config
try {
  config = loadConfig(process.env)
} catch (error) {
  process.stderr.write(`${JSON.stringify({ event: "config_error", message: dir ? "Check native pool settings and private file permissions" : (error as Error).message })}\n`)
  process.exit(78)
}

const directory = process.env.TELEPROXY_USAGE_DIR
const plugins = process.env.TELEPROXY_PROMPT_PLUGINS
if (plugins && !directory) throw new Error("Set TELEPROXY_USAGE_DIR before enabling prompt plugins.")
const usage = directory ? (await import("./usage.ts")).recordUsage(directory, !!plugins) : undefined
const analyze = plugins && usage?.signals ? await (await import("./prompts.ts")).promptPlugins(plugins, usage.signals) : undefined
const pending = new Set<Promise<void>>()
const server = createTeleproxy(config, undefined, usage?.request, analyze && (async body => {
  const task = analyze(body)
  pending.add(task)
  try {
    await task
  } finally {
    pending.delete(task)
  }
}))
if (config.pool) {
  const pool = config.pool
  const admin = control(pool)
  await new Promise<void>(resolve => admin.once("listening", resolve))
  let timer: NodeJS.Timeout
  const poll = async () => {
    await pool.tick()
    timer = setTimeout(poll, 60_000)
  }
  server.once("listening", () => void poll())
  server.once("close", () => {
    clearTimeout(timer)
    admin.close()
  })
}
server.on("error", (error: NodeJS.ErrnoException) => {
  process.stderr.write(`${JSON.stringify({ event: "listen_error", code: error.code })}\n`)
  process.exit(1)
})
server.listen(config.port, config.host, () => {
  const { port } = server.address() as AddressInfo
  const host = config.host === "::1" ? "[::1]" : config.host
  process.stderr.write(`${JSON.stringify({ event: "listening", url: `http://${host}:${port}`, route: config.route, upstream: config.upstream?.origin ?? "native pool" })}\n`)
})

// Rollback: stop accepting at once, give open streams a short drain, then cut them so the port frees quickly.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    process.stderr.write(`${JSON.stringify({ event: "stopping", signal })}\n`)
    server.close(() => void Promise.allSettled(pending).then(() => process.exit(0)))
    server.closeIdleConnections()
    setTimeout(() => {
      server.closeAllConnections()
      process.exit(0)
    }, drainMs)
  })
}
