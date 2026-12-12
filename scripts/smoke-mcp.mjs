import { spawn } from "node:child_process"
import { once } from "node:events"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { request } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { workerOrigin } from "./worker-origin.mjs"

const target = process.argv[2]
const local = target === "--local"
const port = Number(process.env.SMOKE_PORT || 48731)
const config = ".output/server/wrangler.json"
const origin = local ? workerOrigin(JSON.parse(readFileSync(config, "utf8"))) : new URL(target).origin

function send(path, { method = "GET", body } = {}) {
  const url = new URL(path, origin)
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
const check = (ok, message) => { if (!ok) failures.push(message) }
const html = res => /html/i.test(res.headers["content-type"] ?? "") || res.text.trimStart().startsWith("<")
const json = (name, res) => {
  check(res.status === 200 && /^application\/json\b/i.test(res.headers["content-type"] ?? ""), `${name}: expected JSON, got ${res.status} ${res.headers["content-type"]}`)
  try {
    const value = JSON.parse(res.text)
    if (value && typeof value === "object") return value
  } catch {}
  failures.push(`${name}: expected a JSON object`)
}

async function run() {
  const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } })
  const mcp = await send("/mcp", { method: "POST", body: initialize })
  check(mcp.status === 401, `POST /mcp without auth: expected 401, got ${mcp.status}${html(mcp) ? " (HTML)" : ""}`)
  check(mcp.headers["www-authenticate"] === `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    `POST /mcp: WWW-Authenticate is ${mcp.headers["www-authenticate"]}`)

  const resource = json("protected-resource", await send("/.well-known/oauth-protected-resource/mcp"))
  if (resource) {
    check(resource.resource === `${origin}/mcp`, `protected-resource: resource is ${resource.resource}`)
    check(resource.authorization_servers?.length && resource.authorization_servers.every(url => new URL(url).origin === origin),
      `protected-resource: authorization_servers is ${JSON.stringify(resource.authorization_servers)}`)
  }
  for (const name of ["oauth-authorization-server", "openid-configuration"]) {
    const meta = json(name, await send(`/.well-known/${name}`))
    if (!meta) continue
    check(new URL(meta.issuer ?? "x:").origin === origin, `${name}: issuer is ${meta.issuer}`)
    for (const key of ["authorization_endpoint", "token_endpoint"]) {
      check(meta[key]?.startsWith(origin + "/"), `${name}: ${key} is ${meta[key]}`)
    }
  }
}

let server
const data = local ? mkdtempSync(join(tmpdir(), "loadout-smoke-")) : undefined
try {
  if (local) {
    server = spawn("node_modules/.bin/wrangler", [
      "dev", "-c", config, "--local", "--local-protocol", "https",
      "--ip", "127.0.0.1", "--port", String(port), "--persist-to", data,
      "--var", `BETTER_AUTH_SECRET:${randomBytes(32).toString("hex")}`,
    ], { stdio: "ignore", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } })
    for (let i = 0; ; i++) {
      if (await send("/mcp", { method: "POST", body: "{}" }).then(() => true, () => false)) break
      if (i === 60 || server.exitCode !== null) throw new Error("wrangler dev did not start")
      await sleep(1000)
    }
  }
  await run()
} catch (error) {
  failures.push(String(error))
} finally {
  if (server?.exitCode === null && server.signalCode === null) {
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
