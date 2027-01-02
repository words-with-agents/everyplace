import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer, request } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createKeyPair } from "fleetlink/identity"
import { redeemPairing } from "fleetlink/pairing"
import { probeEndpoint, ROUTE_IDS, tunnelRoute } from "fleetlink/routes"
import { connect } from "fleetlink/stream"
import { startLink } from "../cli/src/link.mjs"
import { tunnelRoute as publishTunnel } from "../cli/src/link-tunnel.mjs"
import { SITE, cli, fixtures, freePort, linkCommand, pairDevice, run, until } from "./link-fixtures.mjs"

// `link serve --tunnel`: fake cloudflared and tailscale on PATH, a fake Cloudflare API, and the
// public listener reached on loopback as the tunnel would reach it.

const root = mkdtempSync(join(tmpdir(), "everyplace-link-tunnel-"))
const bin = join(root, "bin")
const cloudflaredLog = join(root, "cloudflared.log")
const tailscaleStatus = join(root, "tailscale-status.json")
mkdirSync(bin)
writeFileSync(join(bin, "cloudflared"), `#!${process.execPath}
const { appendFileSync } = require("node:fs")
const { createHash } = require("node:crypto")
const args = process.argv.slice(2)
if (args[0] === "--version") { console.log("cloudflared version 2026.1.0"); process.exit(0) }
if (process.env.FAKE_CLOUDFLARED === "down") process.exit(1)
const token = process.env.TUNNEL_TOKEN && createHash("sha256").update(process.env.TUNNEL_TOKEN).digest("hex")
appendFileSync(${JSON.stringify(cloudflaredLog)}, JSON.stringify({ args, token }) + "\\n")
if (args.includes("--url")) console.error("INF |  https://fake-" + process.pid + ".trycloudflare.com  |")
console.error("INF Registered tunnel connection connIndex=0")
process.on("SIGTERM", () => process.exit(0))
setInterval(() => {}, 1000)
`)
writeFileSync(join(bin, "tailscale"), `#!${process.execPath}
process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(tailscaleStatus)}, "utf8"))
`)
chmodSync(join(bin, "cloudflared"), 0o755)
chmodSync(join(bin, "tailscale"), 0o755)
process.env.PATH = `${bin}:${process.env.PATH}`
test.after(() => rmSync(root, { recursive: true, force: true }))

/** The Cloudflare calls the allocator makes, on node:http, with bearer auth and Cloudflare's envelope. */
async function fakeCloudflare() {
  const account = `acct${randomBytes(6).toString("hex")}`
  const zone = `zone${randomBytes(6).toString("hex")}`
  const apiToken = `cf-api-${randomBytes(16).toString("hex")}`
  const tunnels = new Map()
  const records = new Map()
  const calls = []
  const answer = (path, method, query, body) => {
    const tunnel = new RegExp(`^/accounts/${account}/cfd_tunnel(?:/([^/]+)(/configurations|/token)?)?$`).exec(path)
    if (tunnel) {
      const [, id, sub] = tunnel
      if (!id && method === "GET") return [...tunnels.values()].filter(t => t.name === query.name).map(({ id, name }) => ({ id, name }))
      if (!id && method === "POST") {
        const created = { id: randomUUID(), name: body.name, token: `connector-${randomBytes(24).toString("base64url")}` }
        tunnels.set(created.id, created)
        return { id: created.id, name: created.name }
      }
      const found = tunnels.get(id)
      if (!found) return null
      if (sub === "/configurations") return (found.config = body.config)
      if (sub === "/token") return found.token
      tunnels.delete(id)
      return { id }
    }
    const dns = new RegExp(`^/zones/${zone}/dns_records(?:/([^/]+))?$`).exec(path)
    if (!dns) return null
    const [, id] = dns
    if (!id && method === "GET") return [...records.values()].filter(r => r.name === query["name.exact"])
    if (!id && method === "POST") {
      const created = { id: randomBytes(8).toString("hex"), ...body }
      records.set(created.id, created)
      return created
    }
    if (!records.has(id)) return null
    if (method === "PUT") return records.set(id, { id, ...body }).get(id)
    records.delete(id)
    return { id }
  }
  const server = createServer(async (req, res) => {
    let text = ""
    for await (const chunk of req) text += chunk
    const url = new URL(req.url, "http://fake")
    const path = url.pathname.replace(/^\/client\/v4/, "")
    calls.push(`${req.method} ${path}`)
    const result = req.headers.authorization === `Bearer ${apiToken}` ? answer(path, req.method, Object.fromEntries(url.searchParams), text && JSON.parse(text)) : null
    res.writeHead(result === null ? 404 : 200, { "content-type": "application/json" })
    res.end(JSON.stringify({ success: result !== null, errors: result === null ? [{ code: 1003 }] : [], messages: [], result }))
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  return {
    env: {
      EVERYPLACE_LINK_CF_ACCOUNT_ID: account, EVERYPLACE_LINK_CF_ZONE_ID: zone, EVERYPLACE_LINK_CF_API_TOKEN: apiToken,
      EVERYPLACE_LINK_CF_BASE_DOMAIN: "link.example", EVERYPLACE_LINK_CF_API_URL: `http://127.0.0.1:${server.address().port}/client/v4`,
    },
    apiToken, tunnels, records, calls,
    stop: () => new Promise(resolve => server.close(resolve)),
  }
}

/** A device whose tunnel hostname resolves to the public listener on loopback; it keeps the frames it sends. */
function tunnelDevice(port) {
  const publicPort = () => typeof port === "function" ? port() : port
  const local = url => String(url).replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${publicPort()}`).replace(/^wss:\/\/[^/]+/, `ws://127.0.0.1:${publicPort()}`)
  const sent = []
  const viaTunnel = (input, init) => fetch(local(input instanceof Request ? input.url : input), init)
  class TunnelSocket extends WebSocket {
    constructor(url, protocols) { super(local(url), protocols) }
    send(data) {
      sent.push(String(data))
      super.send(data)
    }
  }
  const routes = [tunnelRoute(ROUTE_IDS.quickTunnel), tunnelRoute(ROUTE_IDS.managedTunnel)]
  return { sent, routes, fetch: viaTunnel, WebSocket: TunnelSocket, probe: (endpoint, options) => probeEndpoint(endpoint, { ...options, fetch: viaTunnel }) }
}

const filesUnder = dir => readdirSync(dir, { recursive: true }).map(name => join(dir, name)).filter(path => statSync(path).isFile())
const cloudflaredRuns = () => existsSync(cloudflaredLog) ? readFileSync(cloudflaredLog, "utf8").trim().split("\n").map(line => JSON.parse(line)) : []

test("a managed tunnel is provisioned once, carries an enveloped device and is released", async (t) => {
  const cloudflare = await fakeCloudflare()
  t.after(cloudflare.stop)
  const { env: base, where } = fixtures(join(root, "managed"))
  const env = { ...base, ...cloudflare.env, PATH: process.env.PATH }
  // Follow the fake Cloudflare ingress even when a restart binds a new port.
  const device = tunnelDevice(() => new URL([...cloudflare.tunnels.values()][0].config.ingress[0].service).port)
  const output = []
  const wide = []
  const logger = { info: event => wide.push(event), warn: event => wide.push(event) }
  const serve = () => startLink({ where, env, siteOrigin: SITE, logger, port: 0, tailscale: false, tunnel: "managed", tunnelOptions: { probe: device.probe, readyTimeoutMs: 5000 }, say: line => output.push(line) })

  let served = await serve()
  const up = await until(() => output.find(line => line.startsWith("Also serving at https://")), "the managed tunnel")
  const tunnel = served.endpoints().find(endpoint => endpoint.route === ROUTE_IDS.managedTunnel)
  assert.equal(up, `Also serving at ${tunnel.httpUrl} through a Cloudflare managed tunnel.`)
  assert.match(tunnel.httpUrl, /^https:\/\/[0-9a-f]+\.link\.example$/)
  assert.equal(tunnel.wsUrl, `${tunnel.httpUrl.replace("https", "wss")}/fleetlink/ws`)
  assert.equal(tunnel.needsEnvelope, true)
  const [connector] = [...cloudflare.tunnels.values()]
  assert.equal(connector.config.ingress[0].hostname, new URL(tunnel.httpUrl).hostname)
  assert.match(connector.config.ingress[0].service, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/)
  assert.deepEqual(cloudflaredRuns().at(-1), { args: ["tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:0", "run"], token: createHash("sha256").update(connector.token).digest("hex") })

  const target = (await linkCommand(env, "pair", "--label", "phone")).split("\n")[0]
  const key = await createKeyPair()
  const credential = await redeemPairing({ target, key, routes: device.routes, preference: [ROUTE_IDS.managedTunnel], fetch: device.fetch, label: "phone" })
  const conn = connect({ credential, key, routes: device.routes, preference: [ROUTE_IDS.managedTunnel], fetch: device.fetch, WebSocket: device.WebSocket })
  const listed = await conn.request("sessions.list", {})
  conn.close()
  assert.equal(listed.sessions.length, 2)
  assert.ok(device.sent.length > 0)
  assert.ok(device.sent.every(frame => !frame.includes("sessions.list")), "every frame through the tunnel is sealed")

  await served.close()
  served = await serve()
  await until(() => output.filter(line => line.startsWith("Also serving at")).length === 2, "the managed tunnel after a restart")
  assert.deepEqual(served.endpoints().find(endpoint => endpoint.route === ROUTE_IDS.managedTunnel), tunnel)
  assert.equal(cloudflare.calls.filter(call => call.startsWith("POST") && call.endsWith("/cfd_tunnel")).length, 1)
  assert.equal(cloudflare.calls.filter(call => call.startsWith("POST") && call.endsWith("/dns_records")).length, 1)
  await assert.rejects(linkCommand(env, "tunnel", "release"), /Stop everyplace link serve before releasing its tunnel/)
  await served.close()

  const released = await linkCommand(env, "tunnel", "release")
  assert.equal(released, `Released ${new URL(tunnel.httpUrl).hostname}.\n`)
  assert.equal(cloudflare.tunnels.size, 0)
  assert.equal(cloudflare.records.size, 0)
  assert.deepEqual(JSON.parse(readFileSync(join(where.data, "link", "tunnels.json"), "utf8")), [])

  const said = [...output, released, JSON.stringify(wide), ...filesUnder(join(where.data, "link")).map(path => readFileSync(path, "latin1"))].join("\n")
  for (const secret of [cloudflare.apiToken, connector.token]) assert.ok(!said.includes(secret), "no token in the state folder or the output")
})

test("a quick tunnel publishes the public listener, and one that never comes up leaves serve running", async (t) => {
  const { env, where } = fixtures(join(root, "quick"))
  let served
  // Both listeners pick their own ports: one reserved earlier can be taken by another test file before it is bound.
  const device = tunnelDevice(() => served.publicPort)
  const output = []
  const logger = { info: () => {}, warn: () => {} }
  const options = { where, env, siteOrigin: SITE, logger, port: 0, tailscale: false, tunnel: "quick", say: line => output.push(line) }

  served = await startLink({ ...options, tunnelOptions: { probe: device.probe, readyTimeoutMs: 5000, backoff: { initialMs: 5, maxMs: 10 } } })
  await until(() => output.length, "the quick tunnel")
  assert.match(output[0], /^Also serving at https:\/\/fake-\d+\.trycloudflare\.com through a Cloudflare quick tunnel\.$/)
  const tunnel = served.endpoints().find(endpoint => endpoint.route === ROUTE_IDS.quickTunnel)
  assert.equal(tunnel.needsEnvelope, true)
  assert.deepEqual(cloudflaredRuns().at(-1), { args: ["tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:0", "--url", `http://127.0.0.1:${served.publicPort}`] })
  process.kill(Number(/fake-(\d+)/.exec(tunnel.httpUrl)[1]))
  const moved = await until(() => output[1], "the restarted quick tunnel")
  const restarted = served.endpoints().find(endpoint => endpoint.route === ROUTE_IDS.quickTunnel)
  assert.notEqual(restarted.httpUrl, tunnel.httpUrl)
  assert.equal(moved, `The quick tunnel moved to ${restarted.httpUrl}.`)
  await served.close()

  process.env.FAKE_CLOUDFLARED = "down"
  t.after(() => delete process.env.FAKE_CLOUDFLARED)
  output.length = 0
  served = await startLink({ ...options, tunnelOptions: { backoff: { initialMs: 5, maxMs: 10 } } })
  t.after(() => served.close())
  await until(() => output.length, "the failed quick tunnel")
  assert.deepEqual(output, ["The Cloudflare quick tunnel did not come up (cloudflared exited 5 times in a row (last exit code 1)). Still serving without it."])
  assert.deepEqual(served.endpoints().map(endpoint => endpoint.route), [ROUTE_IDS.loopback])
  const phone = await pairDevice(env, "phone")
  const conn = phone.open()
  t.after(() => conn.close())
  assert.equal((await conn.request("sessions.list", {})).sessions.length, 2)
})

test("serve refuses a managed tunnel without its variables and a Tailscale port that is taken", async () => {
  const { env, where } = fixtures(join(root, "refusals"))
  const port = await freePort()
  const child = spawn(process.execPath, [cli, "link", "serve", "--no-tailscale", "--tunnel", "managed", "--port", String(port)], {
    env: { ...env, EVERYPLACE_LINK_CF_ZONE_ID: "zone" }, stdio: ["ignore", "pipe", "pipe"],
  })
  let stderr = ""
  child.stderr.on("data", chunk => { stderr += chunk })
  const [code] = await once(child, "exit")
  assert.notEqual(code, 0)
  assert.equal(stderr, "--tunnel managed needs EVERYPLACE_LINK_CF_ACCOUNT_ID, EVERYPLACE_LINK_CF_API_TOKEN, EVERYPLACE_LINK_CF_BASE_DOMAIN.\n")
  await assert.rejects(run(process.execPath, [cli, "link", "tunnel", "release"], { env }), /--tunnel managed needs EVERYPLACE_LINK_CF_ACCOUNT_ID/)

  writeFileSync(tailscaleStatus, JSON.stringify({ TCP: { 8443: { HTTPS: true } }, Web: { "box.example.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } }))
  await assert.rejects(
    startLink({ where, env, siteOrigin: SITE, logger: { info: () => {} }, port: 0, tailscalePort: 8443 }),
    { message: "tailscale serve already uses port 8443. Pick another with --tailscale-port." },
  )
  assert.equal(existsSync(join(where.data, "link", "control.sock")), false)
})

test("the private listener answers its published Tailscale name and refuses any other", async (t) => {
  const { env, where } = fixtures(join(root, "tailscale"))
  const host = "box.tailnet.example:8443"
  const status = (code, name) => new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: "/.well-known/fleetlink", headers: { host: name } }, res => {
      res.resume()
      resolve(res.statusCode)
    }).on("error", reject).end()
  }).then(answer => assert.equal(answer, code, name))
  writeFileSync(tailscaleStatus, JSON.stringify({ BackendState: "Running", Self: { DNSName: "box.tailnet.example." } }))
  const served = await startLink({ where, env, siteOrigin: SITE, logger: { info: () => {} }, port: 0, tailscalePort: 8443 })
  t.after(() => served.close())
  const { port } = new URL(served.endpoints()[0].httpUrl)
  assert.deepEqual(served.endpoints().map(endpoint => endpoint.httpUrl), [`http://127.0.0.1:${port}`, `https://${host}`])
  await status(200, host)
  await status(403, "rebound.example")
})

test("a hostname and connector token of your own skip the allocator and the Cloudflare API", async (t) => {
  const cloudflare = await fakeCloudflare()
  t.after(cloudflare.stop)
  const { env: base, where } = fixtures(join(root, "own"))
  const token = `connector-${randomBytes(24).toString("base64url")}`
  // The Cloudflare variables point at the fake API only so a call to it would show up in `calls`.
  const env = { ...base, ...cloudflare.env, EVERYPLACE_LINK_TUNNEL_HOSTNAME: "tunnel.example", EVERYPLACE_LINK_TUNNEL_TOKEN: token, PATH: process.env.PATH }
  const device = tunnelDevice(() => served.publicPort)
  const output = []
  const wide = []
  const logger = { info: event => wide.push(event), warn: event => wide.push(event) }
  const served = await startLink({ where, env, siteOrigin: SITE, logger, port: 0, tailscale: false, tunnel: "managed", tunnelOptions: { probe: device.probe, readyTimeoutMs: 5000 }, say: line => output.push(line) })
  t.after(() => served.close())
  await until(() => output.find(line => line.startsWith("Also serving at https://")), "the tunnel of your own")
  const tunnel = served.endpoints().find(endpoint => endpoint.route === ROUTE_IDS.managedTunnel)
  assert.equal(tunnel.httpUrl, "https://tunnel.example")
  assert.deepEqual(cloudflaredRuns().at(-1), { args: ["tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:0", "run"], token: createHash("sha256").update(token).digest("hex") })
  assert.deepEqual(cloudflare.calls, [])
  assert.equal(existsSync(join(where.data, "link", "tunnels.json")), false)
  assert.ok(![...output, JSON.stringify(wide), ...filesUnder(join(where.data, "link")).map(path => readFileSync(path, "latin1"))].join("\n").includes(token), "the token is never logged or stored")
  await served.close()
  assert.equal(await linkCommand(env, "tunnel", "release"), "There is no managed tunnel to release.\n")
})

test("a hostname without a token, or a token without a hostname, fails and names the missing one", async () => {
  const dir = join(root, "half")
  const options = { dir, recorder: undefined, origin: { host: "127.0.0.1", port: 1 }, machineId: "m" }
  await assert.rejects(publishTunnel("managed", { ...options, env: { EVERYPLACE_LINK_TUNNEL_HOSTNAME: "tunnel.example" } }), /needs EVERYPLACE_LINK_TUNNEL_TOKEN when EVERYPLACE_LINK_TUNNEL_HOSTNAME is set/)
  await assert.rejects(publishTunnel("managed", { ...options, env: { EVERYPLACE_LINK_TUNNEL_TOKEN: "secret-token-value" } }), error => {
    assert.match(error.message, /needs EVERYPLACE_LINK_TUNNEL_HOSTNAME when EVERYPLACE_LINK_TUNNEL_TOKEN is set/)
    assert.ok(!error.message.includes("secret-token-value"))
    return true
  })
})

test("a hostname that is not a bare name is refused before it is used in a URL", async () => {
  const options = { dir: join(root, "bad-host"), recorder: undefined, origin: { host: "127.0.0.1", port: 1 }, machineId: "m" }
  for (const hostname of ["https://tunnel.example", "tunnel.example/x", "a@tunnel.example", "tunnel.example:99", "tunnel.example\n", "tunnel"]) {
    await assert.rejects(publishTunnel("managed", { ...options, env: { EVERYPLACE_LINK_TUNNEL_HOSTNAME: hostname, EVERYPLACE_LINK_TUNNEL_TOKEN: "secret-token-value" } }), error => /must be a bare hostname/.test(error.message) && !error.message.includes("secret-token-value"), hostname)
  }
})

test("the site never allocates a tunnel for a user", () => {
  const forbidden = /fleetlink\/tunnels|\bCF_[A-Z_]+|CLOUDFLARE_(?:API|ACCOUNT|ZONE|TUNNEL)[A-Z_]*|cfd_tunnel/
  const here = new URL("..", import.meta.url).pathname
  const files = ["server", "app", "shared"].flatMap(dir => filesUnder(join(here, dir))).concat(join(here, "nuxt.config.ts"))
  const found = files.filter(path => /\.(?:ts|mjs|js|vue)$/.test(path)).filter(path => forbidden.test(readFileSync(path, "utf8")))
  assert.deepEqual(found, [], "server/, app/, shared/ and the runtime config must not import fleetlink/tunnels or hold a Cloudflare tunnel credential")
})
