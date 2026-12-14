import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { request } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkMcpDiscovery } from "./mcp-discovery.mjs"
import { workerOrigins } from "./worker-origin.mjs"

const target = process.argv[2]
const local = target === "--local"
let port = Number(process.env.SMOKE_PORT || 48731)
const config = ".output/server/wrangler.json"
const workerConfig = local ? JSON.parse(readFileSync(config, "utf8")) : undefined
const origins = workerConfig ? workerOrigins(workerConfig) : [new URL(target).origin]
const wrangler = "node_modules/.bin/wrangler"

function send(origin, path, { method = "GET", body } = {}) {
  const url = new URL(origin + path)
  const address = local ? { host: "127.0.0.1", port, rejectUnauthorized: false } : { host: url.hostname, port: url.port || 443 }
  const headers = { accept: "application/json, text/event-stream", host: url.host, ...body && { "content-type": "application/json" } }
  return new Promise((resolve, reject) => {
    const req = request({ ...address, path: url.pathname, method, headers, signal: AbortSignal.timeout(10_000) }, res => {
      let text = ""
      res.on("error", reject)
      res.on("data", chunk => text += chunk)
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on("error", reject)
    req.end(body)
  })
}

const failures = []
let server
const data = local ? mkdtempSync(join(tmpdir(), "everyplace-smoke-")) : undefined
try {
  if (local) {
    const env = { ...process.env, WRANGLER_SEND_METRICS: "false" }
    const database = workerConfig.d1_databases.find(entry => entry.database_name === "wwa-loadout")
    if (!database) throw new Error("Missing Everyplace D1 database binding.")
    execFileSync(wrangler, ["d1", "migrations", "apply", database.binding, "-c", config, "--local", "--persist-to", data], {
      stdio: ["ignore", "inherit", "inherit"], env, timeout: 60_000,
    })
    server = spawn(wrangler, [
      "dev", "-c", config, "--local", "--local-protocol", "https",
      "--infer-origin-from-routes=false", "--upstream-protocol", "https",
      "--ip", "127.0.0.1", "--port", String(port), "--persist-to", data,
      "--var", `BETTER_AUTH_SECRET:${randomBytes(32).toString("hex")}`,
    ], { stdio: ["ignore", "ignore", "inherit", "ipc"], env })
    const [message] = await Promise.race([
      once(server, "message", { signal: AbortSignal.timeout(70_000) }),
      once(server, "exit").then(([code, signal]) => { throw new Error(`wrangler dev exited before readiness (${signal ?? code})`) }),
    ])
    const ready = JSON.parse(message)
    if (ready.event !== "DEV_SERVER_READY" || ready.ip !== "127.0.0.1" || !Number.isInteger(ready.port) || ready.port < 1) {
      throw new Error(`Unexpected wrangler dev readiness message: ${message}`)
    }
    port = ready.port
  }
  for (const origin of origins) {
    const issues = await checkMcpDiscovery(origin, (path, options) => send(origin, path, options))
    failures.push(...issues.map(issue => `${origin}: ${issue}`))
    if (local) {
      const options = await send(origin, "/api/auth/passkey/generate-authenticate-options")
      if (options.status !== 200 || JSON.parse(options.text).rpId !== new URL(origin).hostname) {
        failures.push(`${origin}: expected passkey authentication options for this hostname (status ${options.status})`)
      }
    }
  }
} catch (error) {
  failures.push(String(error))
} finally {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const exit = once(server, "exit")
    server.kill()
    await exit
  }
  if (data) rmSync(data, { recursive: true, force: true })
}
if (failures.length) {
  console.error(`MCP smoke failed:\n- ${failures.join("\n- ")}`)
  process.exit(1)
}
console.log(`MCP smoke passed for ${origins.join(", ")}`)
