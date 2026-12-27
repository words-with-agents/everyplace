import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { once } from "node:events"
import { createServer, request } from "node:http"
import { connect as connectTcp } from "node:net"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { connectState, startConnect } from "../cli/src/connect.mjs"
import { connectDir } from "../cli/src/connect-host.mjs"
import { connectMethods, connectPage, peerUid, PENDING_MS } from "../cli/src/link-connect.mjs"
import { startLink } from "../cli/src/link.mjs"
import { SITE, fixtures, freePort, linkCommand, pairDevice, until } from "./link-fixtures.mjs"

const ACCESS = "access-secret-one"
const REFRESH = "refresh-secret-one"
const CODE = "code-secret-one"
const logger = { info() {}, warn() {} }

/** A Drop on loopback: resource and server metadata, registration, the code exchange and the feed. */
async function fakeDrop(t, { resource, exchange = () => true, redirect = [] } = {}) {
  const seen = { register: [], token: [], feed: [] }
  const server = createServer((req, res) => {
    let text = ""
    req.on("data", chunk => { text += chunk })
    req.on("end", () => {
      const origin = `http://127.0.0.1:${server.address().port}`
      const url = new URL(req.url, origin)
      const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(body && JSON.stringify(body))
      if (url.pathname === redirect[0]) return res.writeHead(307, { location: redirect[1] }).end()
      if (url.pathname === "/.well-known/oauth-protected-resource/api/agent/feed") return send(200, { resource: resource ?? `${origin}/api/agent/feed`, authorization_servers: [`${origin}/api/auth`] })
      if (url.pathname === "/.well-known/oauth-authorization-server/api/auth")
        return send(200, { issuer: `${origin}/api/auth`, authorization_endpoint: `${origin}/api/auth/oauth2/authorize`, token_endpoint: `${origin}/api/auth/oauth2/token`, registration_endpoint: `${origin}/api/auth/oauth2/register` })
      if (url.pathname === "/api/auth/oauth2/register") {
        seen.register.push(JSON.parse(text))
        return send(201, { client_id: "client-9" })
      }
      if (url.pathname === "/api/auth/oauth2/token") {
        const form = new URLSearchParams(text)
        seen.token.push(form)
        return exchange(form) ? send(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 }) : send(400, { error: "invalid_grant" })
      }
      if (url.pathname === "/api/agent/feed") {
        seen.feed.push(url.searchParams)
        return setTimeout(() => send(204), 20)
      }
      send(404, {})
    })
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => {
    server.closeAllConnections()
    server.close(resolve)
  }))
  return { origin: `http://127.0.0.1:${server.address().port}`, seen }
}

/** What the person's browser does at Drop: the redirect Drop sends back for an authorize address, and what the page passes on. */
const comeBack = (authorizeUrl, extra) => {
  const authorize = new URL(authorizeUrl)
  extra ??= { code: CODE, iss: `${authorize.origin}/api/auth` }
  const back = new URL(authorize.searchParams.get("redirect_uri"))
  back.searchParams.set("state", authorize.searchParams.get("state"))
  for (const [name, value] of Object.entries(extra)) back.searchParams.set(name, value)
  return { authorize, back, reply: Object.fromEntries(back.searchParams) }
}

/** The connect methods over a machine whose host wakes nothing, stopped when the test ends. */
function machine(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-drop-connect-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const logs = []
  const host = { find: async () => true, send: async () => ({ status: "failed" }), start: async () => ({ status: "failed" }), turnEnded: async () => true }
  const connect = startConnect({ dir: connectDir(where), host, logger: { info() {} }, idleMs: 20, gapMs: 10 })
  t.after(() => connect.stop())
  const methods = connectMethods({ connect, siteOrigin: SITE, logger: { info: entry => logs.push(entry), warn: entry => logs.push(entry) }, ...options })
  const call = (name, params) => methods[name].run(params)
  return { env, where, logs, call, methods, connect }
}

/** A file the machine keeps for the app at `origin`. */
const appFile = (where, origin, name) => join(connectState(connectDir(where)).folder(origin), name)
/** Saves the sign-in `old` with its reader off, so no test reads a feed it can't reach. */
const keepOld = (where, tokens = old) => connectState(connectDir(where)).save(tokens, { enabled: false })

const old = { origin: "https://old.example", resource: "https://old.example/api/agent/feed", clientId: "old", tokenEndpoint: "https://old.example/token", accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 1 }
const read = file => existsSync(file) ? readFileSync(file, "utf8") : undefined

describe("connect link (isolated)", { concurrency: 6 }, () => {
test("a page paired with the drop scope connects this computer to a Drop through the link, and the next poll says whether starts are allowed", async t => {
  const drop = await fakeDrop(t)
  const root = mkdtempSync(join(tmpdir(), "everyplace-drop-connect-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const served = await startLink({ where, env, siteOrigin: SITE, logger, port: await freePort(), tailscale: false, connectOptions: { idleMs: 20, gapMs: 10 } })
  t.after(() => served.close())
  const page = await pairDevice(env, "browser", "--drop")
  const link = page.open()
  t.after(() => link.close())
  assert.deepEqual(page.credential.scopes, ["read", "drop"])
  assert.match(await linkCommand(env, "list"), /browser {2}read,drop /)

  assert.deepEqual(await link.request("connect.status", {}), { apps: [] })
  const answers = []
  const ask = async (method, params) => {
    const answer = await link.request(method, params)
    answers.push(answer)
    return answer
  }

  const { authorizeUrl } = await ask("connect.begin", { origin: drop.origin, starts: false })
  const { authorize, reply } = comeBack(authorizeUrl)
  assert.equal(authorize.origin + authorize.pathname, `${drop.origin}/api/auth/oauth2/authorize`)
  assert.equal(authorize.searchParams.get("resource"), `${drop.origin}/api/agent/feed`)
  assert.equal(authorize.searchParams.get("redirect_uri"), `${SITE}/link/drop`)
  assert.deepEqual(drop.seen.register[0].redirect_uris, [`${SITE}/link/drop`])
  assert.equal(read(appFile(where, drop.origin, "token.json")), undefined, "nothing is saved before the exchange")

  assert.deepEqual(await ask("connect.finish", reply), { status: "connected", origin: drop.origin, starts: false })
  const [form] = drop.seen.token
  assert.equal(form.get("code"), CODE)
  assert.equal(form.get("redirect_uri"), `${SITE}/link/drop`)
  assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"), authorize.searchParams.get("code_challenge"))
  assert.equal(JSON.parse(read(appFile(where, drop.origin, "token.json"))).accessToken, ACCESS)
  assert.deepEqual(JSON.parse(read(appFile(where, drop.origin, "settings.json"))), { enabled: true, starts: false })
  const apps = async () => (await link.request("connect.status", {})).apps.map(app => [app.origin, app.enabled, app.starts])
  assert.deepEqual(await apps(), [[drop.origin, true, false]])
  await until(() => drop.seen.feed.length, "the first poll", 6000)
  assert.equal(drop.seen.feed.at(-1).get("starts"), "0")

  // Connecting again with starts allowed replaces the choice for that origin.
  const again = comeBack((await ask("connect.begin", { origin: drop.origin, starts: true })).authorizeUrl)
  await ask("connect.finish", again.reply)
  assert.equal(JSON.parse(read(appFile(where, drop.origin, "settings.json"))).starts, true)
  const before = drop.seen.feed.length
  await until(() => drop.seen.feed.length > before && drop.seen.feed.at(-1).get("starts") === "1", "a poll with starts=1", 6000)

  // The page turns starts or the reader off for one app, and disconnects it.
  assert.equal((await ask("connect.set", { origin: drop.origin, starts: false })).starts, false)
  await until(() => drop.seen.feed.at(-1).get("starts") === "0", "a poll with starts=0", 6000)
  assert.equal((await ask("connect.set", { origin: drop.origin, enabled: false })).enabled, false)
  await assert.rejects(link.request("connect.set", { origin: "https://other.example", enabled: true }), { code: "host:connect_unknown" })
  assert.deepEqual(await ask("connect.disconnect", { origin: drop.origin }), { disconnected: true })
  assert.deepEqual(await apps(), [])
  assert.equal(read(appFile(where, drop.origin, "token.json")), undefined)

  const all = JSON.stringify(answers) + served.endpoints().length
  for (const secret of [ACCESS, REFRESH, CODE, form.get("code_verifier")]) assert.ok(!all.includes(secret), "the page got a secret")
})

test("scopes read and send cannot reach the drop methods", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-drop-connect-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const served = await startLink({ where, env, siteOrigin: SITE, logger, port: await freePort(), tailscale: false })
  t.after(() => served.close())
  const output = await linkCommand(env, "pair", "--drop", "--send")
  assert.match(output, /allows read and drop and send/)
  assert.match(output, /Give it only to a device you trust/)
  for (const flags of [[], ["--send"]]) {
    const device = await pairDevice(env, "plain", ...flags)
    const link = device.open()
    for (const method of ["connect.status", "connect.begin", "connect.finish", "connect.set", "connect.disconnect"])
      await assert.rejects(link.request(method, { origin: "https://drop.example", state: "x", code: "y" }), { code: "insufficient_scope" }, `${flags} ${method}`)
    link.close()
  }
})

test("a finish with no sign-in, another state, a second time or after ten minutes is refused and changes nothing", async t => {
  const drop = await fakeDrop(t)
  let clock = 1_000_000
  const { where, call } = machine(t, { now: () => clock })
  keepOld(where)
  const before = read(appFile(where, old.origin, "token.json"))

  await assert.rejects(call("connect.finish", { state: "s", code: CODE }), { code: "host:connect_no_sign_in" })

  const { authorizeUrl } = await call("connect.begin", { origin: drop.origin, starts: true })
  const { reply } = comeBack(authorizeUrl)
  await assert.rejects(call("connect.finish", { state: "another", code: CODE }), { code: "host:connect_state" })
  await assert.rejects(call("connect.finish", { code: CODE }), { code: "host:connect_state" })
  assert.equal(read(appFile(where, old.origin, "token.json")), before)
  assert.equal(drop.seen.token.length, 0)

  assert.equal((await call("connect.finish", reply)).status, "connected")
  await assert.rejects(call("connect.finish", reply), { code: "host:connect_no_sign_in" })
  assert.equal(drop.seen.token.length, 1, "a replay never reaches Drop")

  const late = comeBack((await call("connect.begin", { origin: drop.origin })).authorizeUrl).back.searchParams.get("state")
  clock += PENDING_MS + 1
  await assert.rejects(call("connect.finish", { state: late, code: CODE }), { code: "host:connect_expired" })
  await assert.rejects(call("connect.finish", { state: late, code: CODE }), { code: "host:connect_no_sign_in" })

  const first = comeBack((await call("connect.begin", { origin: drop.origin })).authorizeUrl).back.searchParams.get("state")
  await call("connect.begin", { origin: drop.origin })
  await assert.rejects(call("connect.finish", { state: first, code: CODE }), { code: "host:connect_state" }, "only one sign-in is pending")
})

test("a refused consent clears the sign-in and a failed exchange keeps the existing connection", async t => {
  const drop = await fakeDrop(t, { exchange: () => false })
  const { where, call } = machine(t)
  keepOld(where)
  const before = read(appFile(where, old.origin, "token.json"))

  const denied = comeBack((await call("connect.begin", { origin: drop.origin })).authorizeUrl, { error: "access_denied" }).back.searchParams.get("state")
  assert.deepEqual(await call("connect.finish", { state: denied, error: "access_denied" }), { status: "refused" })
  await assert.rejects(call("connect.finish", { state: denied, code: CODE }), { code: "host:connect_no_sign_in" })

  const { reply } = comeBack((await call("connect.begin", { origin: drop.origin, starts: true })).authorizeUrl)
  await assert.rejects(call("connect.finish", reply), { code: "host:connect_exchange" })
  assert.equal(drop.seen.token.length, 1)
  assert.equal(read(appFile(where, old.origin, "token.json")), before)
  assert.equal(read(appFile(where, drop.origin, "settings.json")), undefined)
  await assert.rejects(call("connect.finish", reply), { code: "host:connect_no_sign_in" })
})

test("a Drop that redirects the registration or the code elsewhere gets no further", async t => {
  const elsewhere = []
  const target = createServer((req, res) => {
    elsewhere.push(req.url)
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ client_id: "c", access_token: "a", expires_in: 1 }))
  })
  await new Promise(resolve => target.listen(0, "127.0.0.1", resolve))
  t.after(() => target.close())
  const to = `http://127.0.0.1:${target.address().port}/taken`
  for (const path of ["register", "token"]) {
    const drop = await fakeDrop(t, { redirect: [`/api/auth/oauth2/${path}`, to] })
    const { where, call } = machine(t)
    const begun = call("connect.begin", { origin: drop.origin })
    if (path === "register") await assert.rejects(begun, { code: "host:connect_discovery" })
    else await assert.rejects(call("connect.finish", comeBack((await begun).authorizeUrl).reply), { code: "host:connect_exchange" })
    assert.equal(read(appFile(where, drop.origin, "token.json")), undefined)
  }
  assert.deepEqual(elsewhere, [])
})

test("a code that another Drop issued is never sent to this one", async t => {
  const drop = await fakeDrop(t)
  const { where, call } = machine(t)
  for (const iss of ["https://drop.example/api/auth", null, undefined]) {
    const { reply } = comeBack((await call("connect.begin", { origin: drop.origin })).authorizeUrl)
    await assert.rejects(call("connect.finish", { ...reply, iss }), { code: "host:connect_exchange" }, String(iss))
  }
  assert.equal(drop.seen.token.length, 0)
  assert.equal(read(appFile(where, drop.origin, "token.json")), undefined)
})

test("neither the logs nor the answers carry a token, code, state or verifier", async t => {
  const drop = await fakeDrop(t)
  const { where, call, logs } = machine(t)
  const begun = await call("connect.begin", { origin: drop.origin })
  const { reply } = comeBack(begun.authorizeUrl)
  const done = await call("connect.finish", reply)
  const verifier = drop.seen.token[0].get("code_verifier")
  const seen = JSON.stringify([logs, done, await call("connect.status")])
  for (const secret of [ACCESS, REFRESH, CODE, verifier, reply.state]) assert.ok(!seen.includes(secret))
  assert.deepEqual(Object.keys(done).sort(), ["origin", "starts", "status"])
  assert.ok(readFileSync(appFile(where, drop.origin, "token.json"), "utf8").includes(ACCESS))
})

/** One request to the loopback page with the headers a browser would send. `host: null` sends no Host. */
function hit(port, { method = "GET", path, host = `127.0.0.1:${port}`, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, setHost: false, headers: { ...host !== null && { host }, ...body !== undefined && { "content-type": "application/x-www-form-urlencoded" }, ...headers } }, (res) => {
      let text = ""
      res.on("data", chunk => { text += chunk })
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on("error", reject)
    req.end(body)
  })
}

async function servedPage(t) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-drop-page-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const served = await startLink({ where, env, siteOrigin: SITE, logger, port: await freePort(), tailscale: false, connectPort: 0, connectOptions: { idleMs: 20, gapMs: 10 } })
  t.after(() => served.close())
  const port = served.connectPort
  const self = { origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" }
  const ask = async origin => {
    const shown = await hit(port, { path: `/drop/connect?origin=${encodeURIComponent(origin)}` })
    return { ...shown, token: shown.text.match(/name="token" value="([^"]+)"/)?.[1] }
  }
  const post = (fields, headers = self) => hit(port, { method: "POST", path: "/drop/connect", headers, body: new URLSearchParams({ trust: "1", ...fields }).toString() })
  return { env, where, served, port, self, ask, post }
}

test("the loopback page connects this computer to a Drop with no pairing at all, and only after the person confirms", async t => {
  const drop = await fakeDrop(t)
  const { env, where, port, ask, post } = await servedPage(t)

  const shown = await ask(drop.origin)
  assert.equal(shown.status, 200)
  assert.ok(shown.text.includes(`<code>${drop.origin}</code>`), "the full origin is shown")
  assert.ok(shown.text.includes(hostname().slice(0, 80)), "the computer's name is shown")
  assert.match(shown.text, /This is not the usual Drop/)
  assert.equal(drop.seen.register.length, 0, "showing the page starts nothing")
  assert.equal(read(appFile(where, drop.origin, "token.json")), undefined)

  const started = await post({ token: shown.token, starts: "1" })
  assert.equal(started.status, 303)
  const { authorize, back } = comeBack(started.headers.location)
  assert.equal(authorize.origin + authorize.pathname, `${drop.origin}/api/auth/oauth2/authorize`)
  assert.equal(authorize.searchParams.get("redirect_uri"), `http://127.0.0.1:${port}/drop/callback`)
  assert.deepEqual(drop.seen.register[0].redirect_uris, [`http://127.0.0.1:${port}/drop/callback`])

  const done = await hit(port, { path: back.pathname + back.search })
  assert.equal(done.status, 200)
  assert.match(done.text, /<h1>Connected<\/h1>/)
  assert.ok(done.text.includes(`href="${drop.origin}/agents"`))
  const [form] = drop.seen.token
  assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"), authorize.searchParams.get("code_challenge"))
  assert.equal(JSON.parse(read(appFile(where, drop.origin, "token.json"))).accessToken, ACCESS)
  assert.deepEqual(JSON.parse(read(appFile(where, drop.origin, "settings.json"))), { enabled: true, starts: true })
  await until(() => drop.seen.feed.length, "the first poll", 6000)
  assert.match(await linkCommand(env, "list"), /No paired devices\./)
  for (const secret of [ACCESS, REFRESH, CODE, form.get("code_verifier")]) assert.ok(!(shown.text + done.text).includes(secret))
})

test("the loopback page answers only this computer at its own address, and sets a CSP with nothing external and no framing", async t => {
  const { port, ask } = await servedPage(t)
  const page = connectPage({ connect: { status: () => [] }, port, machine: "m", logger })
  for (const peer of ["192.0.2.10", "::ffff:192.0.2.10", "100.64.0.7", undefined]) {
    const answered = await page({ method: "GET", url: "/drop/connect?origin=https%3A%2F%2Fdrop.example", headers: { host: `127.0.0.1:${port}` }, peer })
    assert.equal(answered.status, 403, `peer ${peer}`)
    assert.doesNotMatch(answered.body, /name="token"/)
  }
  for (const host of [`evil.example:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`, "drop.example", `localhost:${port}`, `[::1]:${port}`]) {
    const shown = await hit(port, { path: "/drop/connect?origin=https%3A%2F%2Fdrop.example", host })
    assert.equal(shown.status, 421, `host ${host}`)
    assert.doesNotMatch(shown.text, /name="token"/)
  }
  const hostless = await hit(port, { path: "/drop/connect?origin=https%3A%2F%2Fdrop.example", host: null })
  assert.equal(hostless.status, 400, "Node refuses a request with no Host")
  assert.doesNotMatch(hostless.text, /name="token"/)
  for (const odd of ["https://x;sandbox", "https://x,y", "https://x'y"]) {
    const refused = await ask(odd)
    assert.equal(refused.status, 400, odd)
    assert.doesNotMatch(refused.text, /name="token"/)
  }

  const shown = await ask("https://drop.vitehub.dev")
  const csp = shown.headers["content-security-policy"]
  assert.match(csp, /^default-src 'none'; style-src 'sha256-[^']+'; form-action 'self' https:\/\/drop\.vitehub\.dev; frame-ancestors 'none'; base-uri 'none'$/)
  assert.equal(shown.headers["x-frame-options"], "DENY")
  assert.equal(shown.headers["referrer-policy"], "same-origin")
  assert.doesNotMatch(shown.text, /<script|<link|<img|src=|This is not the usual Drop/)
})

test("the loopback page refuses an origin that is not https, and a POST from another page or without a fresh token", async t => {
  const drop = await fakeDrop(t)
  const { self, ask, post } = await servedPage(t)
  for (const origin of ["http://drop.example", "javascript:alert(1)", "https://drop.example/agents", "https://user:pw@drop.example", "drop.example"]) {
    const shown = await ask(origin)
    assert.equal(shown.status, 400, origin)
    assert.equal(shown.token, undefined, origin)
  }

  const { token } = await ask(drop.origin)
  const refused = {
    "a foreign Origin": [{ token }, { ...self, origin: "https://evil.example" }],
    "a localhost page on another port": [{ token }, { ...self, origin: "http://localhost:3000" }],
    "no Origin": [{ token }, { "sec-fetch-site": "same-origin" }],
    "a cross-site fetch": [{ token }, { ...self, "sec-fetch-site": "cross-site" }],
    "no token": [{}, self],
    "a made-up token": [{ token: "x".repeat(43) }, self],
  }
  for (const [name, [fields, headers]] of Object.entries(refused)) {
    const answered = await post(fields, headers)
    assert.equal(answered.status, 403, name)
    assert.equal(answered.headers.location, undefined, name)
  }
  assert.equal(drop.seen.register.length, 0, "nothing reached Drop")

  assert.equal((await post({ token })).status, 303, "the page's own POST still works")
  assert.equal((await post({ token })).status, 403, "a token works once")
  assert.equal(drop.seen.register.length, 1)
})

test("the loopback page says when it replaces a sign-in, leaves other apps connected, and its callback takes only the sign-in it started", async t => {
  const drop = await fakeDrop(t)
  const { where, port, ask, post } = await servedPage(t)
  keepOld(where)
  const mine = { ...old, origin: drop.origin, resource: `${drop.origin}/api/agent/feed`, tokenEndpoint: `${drop.origin}/token` }
  keepOld(where, mine)

  assert.doesNotMatch((await ask("https://third.example")).text, /already connected/, "connecting another app replaces nothing")
  const shown = await ask(drop.origin)
  assert.ok(shown.text.includes(`This computer is already connected to <code>${drop.origin}</code>. Connecting again replaces that sign-in. Other apps stay connected.`))
  assert.equal((await hit(port, { path: `/drop/callback?state=s&code=${CODE}` })).status, 400, "no sign-in is waiting")
  const { back } = comeBack((await post({ token: shown.token })).headers.location)
  const forged = new URL(back)
  forged.searchParams.set("state", "another")
  assert.equal((await hit(port, { path: forged.pathname + forged.search })).status, 400, "another state")
  const otherIssuer = new URL(back)
  otherIssuer.searchParams.set("iss", "https://drop.example/api/auth")
  assert.equal((await hit(port, { path: otherIssuer.pathname + otherIssuer.search })).status, 502, "a code another site issued")
  assert.equal(drop.seen.token.length, 0, "neither reached the token endpoint")
  assert.equal(JSON.parse(read(appFile(where, drop.origin, "token.json"))).accessToken, old.accessToken, "the earlier sign-in stays")
  assert.equal((await hit(port, { path: back.pathname + back.search })).status, 400, "the sign-in is spent")
  assert.deepEqual(JSON.parse(read(appFile(where, drop.origin, "settings.json"))), { enabled: false, starts: false })
  assert.deepEqual(connectState(connectDir(where)).origins(), [drop.origin, old.origin].sort())
})

test("a malformed address, a bad body or a dropped request gets an answer, and the page keeps listening", async t => {
  const { port, ask, post } = await servedPage(t)
  for (const path of ["//", "//x", "///drop/connect", "/drop/connect?origin=%E0%A4%A", "/%zz", "/drop/callback?state=%zz&code=%"]) {
    const answered = await hit(port, { path })
    assert.ok(answered.status >= 400 && answered.status < 500, `${path} answered ${answered.status}`)
  }
  assert.equal((await post({ token: "%zz.%%" })).status, 403, "a token that is not one")
  assert.equal((await hit(port, { method: "POST", path: "/drop/connect", body: "x".repeat(10_000) }).catch(() => "reset")), "reset", "a body over the cap is cut")
  const dropped = connectTcp(port, "127.0.0.1")
  await once(dropped, "connect")
  dropped.end(`POST /drop/connect HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\ncontent-length: 100\r\n\r\ntoken=`)
  dropped.destroy()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal((await ask("https://drop.example")).status, 200, "still listening")
})

test("the loopback page answers only the person who runs Everyplace, on every route", async t => {
  const { connect } = machine(t)
  const self = { origin: "http://127.0.0.1:4000", "sec-fetch-site": "same-origin", host: "127.0.0.1:4000" }
  const seen = []
  const as = uid => connectPage({ connect, port: 4000, machine: "m", logger, uid: 501, peerUid: async (ports) => { seen.push(ports); return uid } })
  const requests = [
    { method: "GET", url: "/drop/connect?origin=https%3A%2F%2Fdrop.example", headers: { host: "127.0.0.1:4000" } },
    { method: "POST", url: "/drop/connect", headers: self, body: "trust=1&token=x" },
    { method: "GET", url: "/drop/callback?state=s&code=c", headers: { host: "127.0.0.1:4000" } },
  ]
  for (const uid of [0, 502, undefined, null]) {
    for (const request of requests) {
      const answered = await as(uid)({ ...request, peer: "127.0.0.1", peerPort: 51000 })
      assert.equal(answered.status, 403, `${request.method} ${request.url} from uid ${uid}`)
      assert.doesNotMatch(answered.body, /name="token"/)
    }
  }
  assert.match((await as(null)({ ...requests[0], peer: "127.0.0.1", peerPort: 51000 })).body, /everyplace drop connect/, "a system with no lookup says what to do instead")
  assert.deepEqual(seen[0], { clientPort: 51000, serverPort: 4000 })
  assert.equal((await as(501)({ ...requests[0], peer: "127.0.0.1", peerPort: 51000 })).status, 200)
  assert.equal((await as(501)({ ...requests[2], peer: "127.0.0.1", peerPort: 51000 })).status, 400, "the same person reaches the callback")
})

test("on Linux the owner of a loopback connection comes from the kernel's socket table", { skip: process.platform !== "linux" }, async t => {
  const server = createServer((req, res) => res.end())
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const client = connectTcp(server.address().port, "127.0.0.1")
  t.after(() => new Promise(resolve => {
    client.destroy()
    server.closeAllConnections()
    server.close(resolve)
  }))
  await once(client, "connect")
  assert.equal(await peerUid({ clientPort: client.localPort, serverPort: server.address().port }), process.getuid())
  assert.equal(await peerUid({ clientPort: server.address().port, serverPort: client.localPort }), process.getuid(), "the server's own end is found the other way round only")
  assert.equal(await peerUid({ clientPort: client.localPort, serverPort: client.localPort }), undefined)
})

test("a form a real browser sends connects, and one with Origin null does not", async t => {
  const drop = await fakeDrop(t)
  const { port, ask, post } = await servedPage(t)
  const shown = await ask(drop.origin)
  assert.equal(shown.headers["referrer-policy"], "same-origin", "the page's own form keeps its Origin")
  assert.equal((await post({ token: shown.token }, { origin: "null", "sec-fetch-site": "same-origin" })).status, 403)
  const browser = { origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", referer: `http://127.0.0.1:${port}/drop/connect?origin=${encodeURIComponent(drop.origin)}` }
  assert.equal((await post({ token: shown.token }, browser)).status, 303)
})

test("other sites opening the page many times do not spend the token the person was shown", async t => {
  const drop = await fakeDrop(t)
  const { ask, post } = await servedPage(t)
  const shown = await ask(drop.origin)
  for (let i = 0; i < 100; i++) await ask("https://evil.example")
  assert.equal((await post({ token: shown.token })).status, 303)
})

test("Connect needs the person to tick that they trust the Drop, and a POST without it keeps the token", async t => {
  const drop = await fakeDrop(t)
  const { self, port, ask, post } = await servedPage(t)
  const shown = await ask(drop.origin)
  assert.match(shown.text, /<input type="checkbox" name="trust" value="1" required>/)
  const untrusted = await hit(port, { method: "POST", path: "/drop/connect", headers: self, body: new URLSearchParams({ token: shown.token }).toString() })
  assert.equal(untrusted.status, 400)
  assert.equal(drop.seen.register.length, 0)
  assert.equal((await post({ token: shown.token })).status, 303, "the same page still connects once ticked")
})

test("serve says so when another program holds the page's port, and warns against connecting from it", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-drop-port-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const squatter = createServer((req, res) => res.end())
  await new Promise(resolve => squatter.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => squatter.close(resolve)))
  const { env, where } = fixtures(root)
  const said = []
  const served = await startLink({ where, env, siteOrigin: SITE, logger, port: await freePort(), tailscale: false, connectPort: squatter.address().port, say: line => said.push(line) })
  t.after(() => served.close())
  assert.equal(served.connectPort, undefined)
  assert.match(said.join("\n"), /is taken by another program.*Don't connect from it/)
})
})

// Serial: mocks globalThis.fetch.
test("the machine checks the origin and what the Drop says about itself", async t => {
  const { where, call } = machine(t)
  for (const origin of ["http://drop.example", "https://drop.example/app", "https://drop.example/?next=1", "https://user:pass@drop.example", "https://drop.example#x", "ftp://drop.example", "drop.example", undefined, 7])
    await assert.rejects(call("connect.begin", { origin }), { code: "host:connect_origin" }, String(origin))

  const other = await fakeDrop(t, { resource: "https://elsewhere.example/api/agent/feed" })
  await assert.rejects(call("connect.begin", { origin: other.origin }), { code: "host:connect_discovery" })
  assert.equal(other.seen.register.length, 0, "no client is registered with a Drop that names another resource")

  const calls = []
  let named
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(String(url))
    if (String(url).includes("oauth-protected-resource")) return Response.json({ resource: "https://drop.example/api/agent/feed", authorization_servers: ["https://drop.example/api/auth"] })
    return Response.json({ authorization_endpoint: "https://drop.example/authorize", token_endpoint: "https://drop.example/token", registration_endpoint: "https://drop.example/register", ...named })
  })
  for (named of [{ authorization_endpoint: "http://drop.example/authorize" }, { authorization_endpoint: "https://other.example/authorize" }, { token_endpoint: "https://other.example/token" }, { registration_endpoint: "https://other.example/register" }])
    await assert.rejects(call("connect.begin", { origin: "https://drop.example" }), { code: "host:connect_discovery", message: /on another site/ })
  assert.ok(calls.every(url => !url.endsWith("/register")))
  assert.equal(read(appFile(where, "https://drop.example", "token.json")), undefined)
})
