import { spawn } from "node:child_process"
import { once } from "node:events"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { request } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkMcpDiscovery } from "./mcp-discovery.mjs"
import { workerOrigin } from "./worker-origin.mjs"

const target = process.argv[2]
const local = target === "--local"
let port = Number(process.env.SMOKE_PORT || 48731)
const config = ".output/server/wrangler.json"
const origin = local ? workerOrigin(JSON.parse(readFileSync(config, "utf8"))) : new URL(target).origin

function send(path, { method = "GET", body } = {}) {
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
const data = local ? mkdtempSync(join(tmpdir(), "loadout-smoke-")) : undefined
try {
  if (local) {
    server = spawn("node_modules/.bin/wrangler", [
      "dev", "-c", config, "--local", "--local-protocol", "https",
      "--ip", "127.0.0.1", "--port", String(port), "--persist-to", data,
      "--var", `BETTER_AUTH_SECRET:${randomBytes(32).toString("hex")}`,
    ], { stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } })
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
  failures.push(...await checkMcpDiscovery(origin, send))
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
  console.error(`MCP smoke failed for ${origin}:\n- ${failures.join("\n- ")}`)
  process.exit(1)
}
console.log(`MCP smoke passed for ${origin}`)
