// Drives a real Chromium through the /link playground against a running dev server and a real
// `everyplace link serve` over fixture transcripts. Uses the DevTools protocol directly, so it needs
// no browser library.
//
//   node scripts/link-browser-check.mjs --site http://localhost:<port> [--screenshots <dir>] [--chrome <path>]
//
// The dev server must run with email sign-up (any `nuxt dev`) and list the admin account's id in
// EVERYPLACE_PRODUCT_ADMINS; on the first run the script prints that id and stops.
//
// A second machine serves a public listener as `--tunnel quick` does, with a cloudflared that never
// connects. Its pairing link names a quick-tunnel endpoint on that listener's loopback address, so a
// browser pairs and talks to it through the envelope, as it would through Cloudflare.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { buildPairingLink, readPairingLink } from "fleetlink/pairing"
import { ROUTE_IDS } from "fleetlink/routes"
import { startLink } from "../cli/src/link.mjs"
import { CLAUDE_ID, cli, fixtures, freePort, line, linkCommand } from "../test/link-fixtures.mjs"

const { values } = parseArgs({ options: { site: { type: "string" }, screenshots: { type: "string" }, chrome: { type: "string" } } })
const site = values.site ?? "http://localhost:4317"
const ADMIN = { email: "link-admin@example.test", password: "link-check-admin-1", name: "Link admin" }
const MEMBER = { email: "link-member@example.test", password: "link-check-member-1", name: "Link member" }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const step = text => console.log(`ok   ${text}`)

/** A fake `t3` on PATH: it writes the sent text and a reply into the Demo thread's transcript, as T3 would. */
const FAKE_T3 = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs"
const text = readFileSync(0, "utf8")
const record = (uuid, role, content) => JSON.stringify({ sessionId: "${CLAUDE_ID}", cwd: "/work/demo", version: "2.0.0", type: role, uuid, parentUuid: null, timestamp: new Date().toISOString(), message: { role, content } }) + "\\n"
appendFileSync(process.env.FAKE_TRANSCRIPT, record("sent-" + process.pid, "user", text))
appendFileSync(process.env.FAKE_TRANSCRIPT, record("reply-" + process.pid, "assistant", [{ type: "text", text: "pong" }]))
`

/** A cloudflared that starts and never connects, so the quick tunnel never comes up. */
const IDLE_CLOUDFLARED = `#!/usr/bin/env node
if (process.argv[2] === "--version") console.log("cloudflared version 2026.5.2")
else setInterval(() => {}, 1000)
`

/** The shared link fixtures, a fake `t3` to send through, and transcript lines stamped now. */
function setup(root) {
  const { env, where, claude } = fixtures(root)
  const bin = join(root, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "t3"), FAKE_T3, { mode: 0o755 })
  Object.assign(env, { PATH: `${bin}:${env.PATH}`, FAKE_TRANSCRIPT: claude, EVERYPLACE_SERVER: site })
  const append = (uuid, parentUuid, role, content) => appendFileSync(claude, line({ sessionId: CLAUDE_ID, cwd: "/work/demo", version: "2.0.0", type: role, uuid, parentUuid, timestamp: new Date().toISOString(), message: { role, content } }))
  return { env, where, append }
}

/** A second machine with a public listener on `publicPort`, and a link to it as a quick tunnel would publish it. */
async function tunnelMachine(root) {
  const { env, where } = setup(root)
  const bin = join(root, "bin")
  writeFileSync(join(bin, "cloudflared"), IDLE_CLOUDFLARED, { mode: 0o755 })
  process.env.PATH = `${bin}:${process.env.PATH}`
  const publicPort = await freePort()
  const machine = await startLink({ where, env, siteOrigin: site, logger: { info() {}, warn() {} }, port: await freePort(), tailscale: false, tunnel: "quick", publicPort })
  const pair = async (...flags) => {
    const link = (await linkCommand(env, "pair", ...flags, "--page", `${site}/link`)).split("\n")[0]
    const payload = readPairingLink(link)
    const endpoint = { route: ROUTE_IDS.quickTunnel, httpUrl: `http://127.0.0.1:${publicPort}`, wsUrl: `ws://127.0.0.1:${publicPort}/fleetlink/ws`, needsEnvelope: true }
    return { loopback: link, tunnel: buildPairingLink({ base: `${site}/link`, payload: { ...payload, endpoints: [endpoint] } }) }
  }
  return { machine, publicPort, pair }
}

async function serve(env, port) {
  const child = spawn(process.execPath, [cli, "link", "serve", "--no-tailscale", "--origin", site, "--port", String(port)], { env, stdio: ["ignore", "pipe", "pipe"] })
  let out = ""
  child.stderr.on("data", chunk => { out += chunk })
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      out += chunk
      if (out.includes("Serving agent sessions")) resolve()
    })
    child.once("exit", code => reject(new Error(`link serve exited ${code}: ${out}`)))
  })
  return child
}

function chromePath() {
  if (values.chrome) return values.chrome
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const cache = join(homedir(), ".cache", "ms-playwright")
  const builds = existsSync(cache) ? readdirSync(cache).filter(name => /^chromium-\d+$/.test(name)).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1])) : []
  for (const build of builds) {
    const path = join(cache, build, "chrome-linux64", "chrome")
    if (existsSync(path)) return path
  }
  throw new Error("No Chromium found. Pass --chrome <path> or set CHROME_PATH.")
}

/** A DevTools protocol client over the browser's own socket. No sandbox, as Playwright launches it on Linux. */
async function launch(profile) {
  const browser = spawn(chromePath(), ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--window-size=1600,1100", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] })
  const url = await new Promise((resolve, reject) => {
    let err = ""
    browser.stderr.on("data", (chunk) => {
      err += chunk
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(err)
      if (found) resolve(found[1])
    })
    browser.once("exit", code => reject(new Error(`Chromium exited ${code}: ${err}`)))
  })
  const socket = new WebSocket(url)
  await once(socket, "open")
  let id = 0
  const waiting = new Map()
  const listeners = []
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data)
    if (message.id && waiting.has(message.id)) {
      const { resolve, reject } = waiting.get(message.id)
      waiting.delete(message.id)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    } else if (message.method) for (const listener of listeners) listener(message)
  })
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    waiting.set(++id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }))
  })
  return { browser, send, on: listener => listeners.push(listener), close: () => { socket.close(); browser.kill() } }
}

/** A tab in its own browser context, with console, exception and asset checks. */
async function openTab(cdp, name, problems) {
  const { browserContextId } = await cdp.send("Target.createBrowserContext")
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId })
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true })
  const send = (method, params) => cdp.send(method, params, sessionId)
  const tab = { tolerateNetwork: null }
  cdp.on((message) => {
    if (message.sessionId !== sessionId) return
    const { method, params } = message
    if (method === "Runtime.exceptionThrown") problems.push(`${name}: exception ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`)
    if (method === "Runtime.consoleAPICalled" && params.type === "error") problems.push(`${name}: console.error ${params.args.map(arg => arg.value ?? arg.description).join(" ")}`)
    if (method === "Log.entryAdded" && params.entry.level === "error") {
      const expected = tab.tolerateNetwork && params.entry.source === "network" && tab.tolerateNetwork.test(params.entry.url ?? params.entry.text)
      if (!expected) problems.push(`${name}: ${params.entry.source} error ${params.entry.text} ${params.entry.url ?? ""}`)
    }
    if (method === "Network.responseReceived" && params.response.url.includes("/_nuxt/") && ![200, 304].includes(params.response.status))
      problems.push(`${name}: ${params.response.status} for ${params.response.url}`)
  })
  await send("Page.enable")
  await send("Runtime.enable")
  await send("Log.enable")
  await send("Network.enable")
  await send("Network.setCacheDisabled", { cacheDisabled: true })
  await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1100, deviceScaleFactor: 1, mobile: false })

  async function evaluate(expression) {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`)
    return result.value
  }
  async function waitFor(expression, what, ms = 15_000) {
    const started = Date.now()
    for (;;) {
      const value = await evaluate(expression).catch(() => undefined)
      if (value) return value
      if (await evaluate("Boolean(document.querySelector('vite-error-overlay, nuxt-error-overlay'))").catch(() => false)) throw new Error(`${name}: Vite error overlay while waiting for ${what}`)
      if (Date.now() - started > ms) throw new Error(`${name}: timed out waiting for ${what}`)
      await sleep(100)
    }
  }
  async function go(url) {
    await send("Page.navigate", { url })
    await waitFor("document.readyState === 'complete'", `${url} to load`)
  }
  async function signIn(account) {
    await go(site + "/docs")
    // A new account fails the sign-in with a 401 before it signs up.
    tab.tolerateNetwork = /\/api\/auth\/sign-in\/email/
    const status = await evaluate(`(async () => {
      const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      let res = await post("/api/auth/sign-in/email", ${JSON.stringify({ email: account.email, password: account.password })})
      if (res.status !== 200) res = await post("/api/auth/sign-up/email", ${JSON.stringify(account)})
      const session = await (await fetch("/api/session")).json()
      return { status: res.status, id: session.user?.id, views: session.user?.views ?? [] }
    })()`)
    tab.tolerateNetwork = null
    if (!status.id) throw new Error(`${name}: could not sign in ${account.email} (${status.status})`)
    return status
  }
  const screenshot = async (path) => {
    const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false })
    writeFileSync(path, Buffer.from(data, "base64"))
  }
  return Object.assign(tab, { send, evaluate, waitFor, go, signIn, screenshot })
}

const text = selector => `[...document.querySelectorAll(${JSON.stringify(selector)})].map(el => el.textContent.replace(/\\s+/g, " ").trim())`
const section = id => `document.querySelector('section[aria-labelledby="${id}"]')`

const problems = []
const root = mkdtempSync(join(tmpdir(), "everyplace-link-check-"))
let server
let tunnel
let cdp
try {
  const { env, append } = setup(root)
  const port = await freePort()
  server = await serve(env, port)
  step(`link serve on 127.0.0.1:${port} over 2 fixture sessions, with a fake t3 to send through`)

  cdp = await launch(join(root, "profile"))
  const admin = await openTab(cdp, "admin", problems)
  const signedIn = await admin.signIn(ADMIN)
  if (!signedIn.views.includes("link")) {
    console.log(`The admin account is ${signedIn.id}. Start the dev server with EVERYPLACE_PRODUCT_ADMINS=${signedIn.id} and run this again.`)
    process.exitCode = 2
    throw new Error("admin not configured")
  }
  step("signed in as the admin through the dev email sign-in")

  const machineLines = text('section[aria-labelledby="link-machines"] p')
  const link = (await linkCommand(env, "pair", "--send", "--label", "Demo machine", "--page", `${site}/link`)).split("\n")[0]
  const secret = new URL(link).hash
  await admin.go(link)
  await admin.waitFor(`${machineLines}.some(t => t === "Connected")`, "the machine to connect")
  const address = await admin.evaluate("({ href: location.href, state: JSON.stringify(history.state) })")
  if (address.href.includes("#") || address.href.includes("fleetlink") || address.state.includes(secret.slice(1, 40)))
    throw new Error(`the pairing fragment is still in the address or history: ${address.href}`)
  step("paired with --send from the link, connected, and the fragment is gone from the address bar and history")

  const titles = await admin.waitFor(`(() => { const t = ${text('section[aria-labelledby="link-sessions"] li button > span:first-child')}; return t.length === 2 && t })()`, "two sessions")
  step(`listed ${titles.length} sessions: ${titles.join(" | ")}`)
  const openDemo = () => admin.evaluate(`[...${section("link-sessions")}.querySelectorAll("li button")].find(b => b.textContent.includes("Demo thread")).click()`)
  await openDemo()
  await admin.waitFor(`${section("link-live")}.textContent.includes("There are 3 files.")`, "the tail in Live")
  step("opened the Claude session and its tail shows")

  const messages = () => admin.evaluate(text('section[aria-labelledby="link-live"] article p'))
  append("u2", "a2", "user", "Now count the hidden ones")
  await sleep(300)
  append("a3", "u2", "assistant", [{ type: "text", text: "There are 2 hidden files." }])
  await admin.waitFor(`${section("link-live")}.textContent.includes("There are 2 hidden files.")`, "the appended lines")
  const live = await messages()
  if (live.indexOf("Now count the hidden ones") > live.indexOf("There are 2 hidden files.") || live.indexOf("Now count the hidden ones") < 0)
    throw new Error(`appended lines out of order: ${live.join(" | ")}`)
  step("appended 2 transcript lines and they appeared in order")

  const box = `${section("link-live")}.querySelector('textarea[aria-label="Message to the session"]')`
  await admin.waitFor(`Boolean(${box})`, "the send box")
  await admin.evaluate(`${box}.focus()`)
  const enter = modifiers => admin.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", modifiers })
  await admin.send("Input.insertText", { text: "Ping from the page" })
  await enter(8)
  await admin.send("Input.insertText", { text: "second line" })
  if (await admin.evaluate(`${box}.value`) !== "Ping from the page\nsecond line") throw new Error("Shift+Enter did not add a line")
  await enter(0)
  await admin.waitFor(`${section("link-live")}.textContent.includes("pong") && !${section("link-live")}.querySelector("article[aria-busy]") && ${box}.value === ""`, "the sent message and its reply")
  const sent = await messages()
  if (sent.filter(t => t === "Ping from the page second line").length !== 1 || sent.indexOf("pong") < sent.indexOf("Ping from the page second line"))
    throw new Error(`the sent message did not resolve once before its reply: ${sent.join(" | ")}`)
  step("sent a two-line message with Enter (Shift+Enter added the line); it resolved once, then the reply came")
  if (values.screenshots) {
    mkdirSync(values.screenshots, { recursive: true })
    await admin.screenshot(join(values.screenshots, "link-live.png"))
  }

  // Before the restart below: the machine keeps its spans in memory.
  const traceItems = `[...${section("link-trace")}.querySelectorAll("li button")]`
  await admin.evaluate(`${traceItems}.find(b => b.textContent.includes("session.send")).click()`)
  const hops = await admin.waitFor(`(() => { const t = ${text('section[aria-labelledby="link-trace"] ol[aria-label="Hops"] li span.truncate')}; return ["page.send", "client.request", "machine.request", "send.adapter.t3"].every(name => t.includes(name)) && t })()`, "device and machine hops of the send in Trace")
  const traceId = await admin.evaluate(`${section("link-trace")}.querySelector("button.font-mono")?.textContent.trim()`)
  step(`Trace for session.send (${traceId}…) shows ${hops.join(", ")}`)
  if (values.screenshots) await admin.screenshot(join(values.screenshots, "link-trace.png"))

  admin.tolerateNetwork = new RegExp(`127\\.0\\.0\\.1:${port}`)
  server.kill("SIGKILL")
  await once(server, "exit")
  await admin.waitFor(`${machineLines}.some(t => /^(Reconnecting|Connecting)/.test(t))`, "the page to notice the machine is gone")
  step("killed link serve; the page says it is reconnecting")
  server = await serve(env, port)
  await admin.waitFor(`${machineLines}.some(t => t === "Connected")`, "the page to reconnect", 45_000)
  admin.tolerateNetwork = null
  append("a4", "a3", "assistant", [{ type: "text", text: "Back after the restart." }])
  await admin.waitFor(`${section("link-live")}.textContent.includes("Back after the restart.")`, "a line written after the restart")
  const resumed = await messages()
  for (const expected of ["Count the files in the demo folder", "There are 3 files.", "Now count the hidden ones", "There are 2 hidden files.", "Ping from the page second line", "pong", "Back after the restart."]) {
    const count = resumed.filter(t => t === expected).length
    if (count !== 1) throw new Error(`"${expected}" shows ${count} times after the restart`)
  }
  step("restarted link serve; the page reconnected and resumed with each message once")
  step(`checks strip: ${await admin.evaluate(`[...document.querySelectorAll('section[aria-label="Checks"] dl > div')].map(d => d.innerText.replace(/\\s+/g, " ")).join(" · ")`)}`)

  await admin.go(`${site}/link`)
  await admin.waitFor(`${machineLines}.some(t => t === "Connected")`, "the stored pairing to reconnect after a reload")
  const readOnly = (await linkCommand(env, "pair", "--label", "Read-only pairing", "--page", `${site}/link`)).split("\n")[0]
  await admin.go(readOnly)
  await admin.waitFor(`${machineLines}.filter(t => t === "Connected").length === 2`, "the second pairing, opened in the same tab, to connect")
  if (await admin.evaluate("location.href") !== `${site}/link`) throw new Error("the second pairing link stayed in the address bar")
  await admin.evaluate(`[...${section("link-machines")}.querySelectorAll("button[aria-pressed]")].find(b => b.textContent.includes("Read-only pairing")).click()`)
  await admin.waitFor(`${section("link-sessions")}.textContent.includes("Demo thread")`, "the read-only pairing's sessions")
  await openDemo()
  await admin.waitFor(`${section("link-live")}.textContent.includes("This pairing can only read") && !${box}`, "the read-only note instead of the send box")
  step("after a reload the stored pairing reconnected; a read-only link opened in the same tab paired too, and its Live shows the --send note, not the box")

  const second = await tunnelMachine(join(root, "tunnel"))
  tunnel = second.machine
  const watcher = await second.pair("--label", "Watching machine")
  await admin.go(watcher.loopback)
  await admin.waitFor(`${machineLines}.filter(t => t === "Connected").length === 3`, "the second machine to connect on loopback")
  await admin.waitFor(`${section("link-sessions")}.textContent.includes("Demo thread")`, "the second machine's sessions")
  await openDemo()
  await admin.waitFor(`${section("link-live")}.textContent.includes("There are 3 files.")`, "the second machine's tail")

  const phone = await openTab(cdp, "tunnel", problems)
  await phone.signIn(ADMIN)
  const { tunnel: tunnelLink } = await second.pair("--send", "--label", "Tunnel machine")
  await phone.go(tunnelLink)
  await phone.waitFor(`${machineLines}.some(t => t === "Connected")`, "the machine to connect through the public listener")
  const steps = await phone.evaluate(text('section[aria-labelledby="link-machines"] li'))
  if (!steps.some(t => t.includes("Cloudflare quick tunnel"))) throw new Error(`pairing did not go through the tunnel route: ${steps.join(" | ")}`)
  const phoneTitles = await phone.waitFor(`(() => { const t = ${text('section[aria-labelledby="link-sessions"] li button > span:first-child')}; return t.length === 2 && t })()`, "two sessions over the tunnel")
  await phone.evaluate(`[...${section("link-sessions")}.querySelectorAll("li button")].find(b => b.textContent.includes("Demo thread")).click()`)
  await phone.waitFor(`${section("link-live")}.textContent.includes("There are 3 files.")`, "the tail over the tunnel")
  step(`paired a second tab with --send through the public listener (${steps.find(t => t.includes("Cloudflare quick tunnel"))}), listed ${phoneTitles.length} sessions and opened the tail`)

  const phoneBox = `${section("link-live")}.querySelector('textarea[aria-label="Message to the session"]')`
  await phone.waitFor(`Boolean(${phoneBox})`, "the send box over the tunnel")
  await phone.evaluate(`${phoneBox}.focus()`)
  await phone.send("Input.insertText", { text: "Ping over the tunnel" })
  await phone.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", modifiers: 0 })
  await phone.waitFor(`${section("link-live")}.textContent.includes("pong") && !${section("link-live")}.querySelector("article[aria-busy]")`, "the send over the tunnel and its reply")
  await phone.evaluate(`[...${section("link-trace")}.querySelectorAll("li button")].find(b => b.textContent.includes("session.send")).click()`)
  const tunnelHops = await phone.waitFor(`(() => { const t = ${text('section[aria-labelledby="link-trace"] ol[aria-label="Hops"] li span.truncate')}; return ["page.send", "client.request", "machine.request", "send.adapter.t3"].every(name => t.includes(name)) && t })()`, "device and machine hops of the tunnel send")
  step(`sent over the tunnel; the reply came and Trace shows ${tunnelHops.join(", ")}`)

  const sentRow = `[...${section("link-live")}.querySelectorAll("article")].find(a => a.textContent.includes("Ping over the tunnel"))`
  if (!await phone.evaluate(`Boolean(${sentRow}?.querySelector("header button"))`)) throw new Error("the sending tab shows no trace link on its own message")
  await admin.waitFor(`${section("link-live")}.textContent.includes("Ping over the tunnel")`, "the other tab to see the tunnel send live")
  if (await admin.evaluate(`Boolean(${sentRow}?.querySelector("header button"))`)) throw new Error("the watching tab links a trace it cannot read")
  step("the watching tab saw the tunnel send live with no trace link; the sending tab links its own trace")
  if (values.screenshots) await phone.screenshot(join(values.screenshots, "link-tunnel.png"))

  const member = await openTab(cdp, "member", problems)
  const memberSession = await member.signIn(MEMBER)
  if (memberSession.views.includes("link")) throw new Error("the member account was granted the link page")
  await member.go(`${site}/link`)
  await member.waitFor("document.querySelector('main h1, main [tabindex=\"-1\"]')", "the member's workspace")
  await sleep(1000)
  if (await member.evaluate(`Boolean(${section("link-machines")})`)) throw new Error("the member account sees the link page")
  step("a non-admin account opening /link gets the home page, not the playground")

  if (problems.length) throw new Error(`browser problems:\n  ${problems.join("\n  ")}`)
  step("no console errors, no error overlay, every /_nuxt/ asset answered 200 or 304")
} catch (error) {
  if (process.exitCode !== 2) {
    console.error(`FAIL ${error.message}`)
    process.exitCode = 1
  }
} finally {
  cdp?.close()
  server?.kill()
  await tunnel?.close()
  rmSync(root, { recursive: true, force: true })
}
