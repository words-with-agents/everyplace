// `everyplace drop`: connect this computer to Drop or another app with Everyplace Connect, and choose what it may do.
// `everyplace link serve` runs one reader per connected app and reads these settings on every turn, so changes need
// no restart. Several apps can be connected; `--origin` picks one when more than one is.
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { begin, connectState, exchange, parseAppOrigin } from "./connect.mjs"
import { connectDir, hostFiles, readJson, writeJson } from "./connect-host.mjs"
import { answer } from "./connection-oauth.mjs"
import { readLine } from "./connection-setup.mjs"
import { DEFAULT_ORIGIN } from "./link-connect.mjs"

const USAGE = "Use everyplace drop connect [--origin <url>], enable [--origin <url>] [--resolver <command>|--no-resolver] [--reuse-sessions|--no-reuse-sessions] [--allow-start|--no-allow-start] [--start-provider <name>] [--start-model <name>], disable [--origin <url>], disconnect [--origin <url>] or status."
const account = tokens => JSON.stringify([tokens?.origin, tokens?.clientId])

/** The redirect that comes back to the loopback listener, or undefined if nothing does. */
function callback(listener, redirect, state) {
  return new Promise(resolve => listener.on("request", (req, res) => {
    const url = new URL(req.url, redirect)
    const reply = answer(url.href, redirect, state)
    if (!reply) return res.writeHead(404).end()
    res.writeHead(200, { "content-type": "text/plain" }).end(reply === "code" ? "Signed in. You can close this page." : "Sign-in refused. You can close this page.")
    resolve(url.href)
  }))
}

/**
 * Signs in to the app at `origin` and returns the tokens. The person approves in a browser on this computer, which
 * returns to the loopback listener, or on another device and pastes the address it ended on.
 */
export async function signIn({ origin, input, output }) {
  const listener = createServer().listen(0, "127.0.0.1")
  await once(listener, "listening")
  try {
    const redirect = new URL(`http://127.0.0.1:${listener.address().port}/callback`)
    const { authorize, pending } = await begin(origin, redirect)
    output.write(`Open this address in a browser and sign in:\n${authorize}\n\n`)
    const waiting = new AbortController()
    const back = await Promise.race([
      callback(listener, redirect, pending.state),
      readLine(input, output, "On another device? Paste the address the browser ended on, even if the page did not load (input hidden): ", true, waiting.signal).catch(() => undefined),
    ])
    waiting.abort()
    if (!back) throw new Error("Sign-in cancelled. Nothing was saved.")
    const reply = answer(back, redirect, pending.state)
    if (reply === "refused") throw new Error("The sign-in was refused, so nothing was saved.")
    if (reply !== "code") throw new Error("That address does not match this sign-in, so nothing was sent. Run everyplace drop connect again.")
    return await exchange(pending, Object.fromEntries(new URL(back).searchParams))
  } finally {
    listener.closeAllConnections()
    listener.close()
  }
}

export async function drop(argv, { where, log, input = process.stdin, output = process.stdout }) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "reuse-sessions": { type: "boolean" }, "no-reuse-sessions": { type: "boolean" },
      origin: { type: "string" }, resolver: { type: "string" }, "no-resolver": { type: "boolean" },
      "allow-start": { type: "boolean" }, "no-allow-start": { type: "boolean" }, "start-provider": { type: "string" }, "start-model": { type: "string" },
    },
  })
  const [command, extra] = positionals
  if (extra !== undefined || !["connect", "enable", "disable", "disconnect", "status"].includes(command)) throw new Error(USAGE)
  const dir = connectDir(where)
  const state = connectState(dir)
  const files = hostFiles(dir)
  const config = readJson(files.config) ?? {}
  const named = values.origin === undefined ? undefined : parseAppOrigin(values.origin)

  if (command === "connect") {
    const origin = named ?? DEFAULT_ORIGIN
    state.save(await signIn({ origin, input, output }))
    log(`Connected to ${origin}. everyplace link serve reads it.`)
    return 0
  }
  if (command === "status") {
    const apps = state.status()
    if (!apps.length) log("Not connected. Run everyplace drop connect.")
    for (const app of apps) {
      log(`${app.origin}`)
      log(`  Reader: ${app.enabled ? "on" : "off"}${app.stopped ? ` (stopped: ${app.error})` : ""}`)
      log(`  Start sessions: ${[app.starts ? "on" : "off", config.start?.provider, config.start?.model].filter(Boolean).join(", ")}`)
      log(`  Reuse comment sessions: ${config.reuse?.account === account(state.tokens(app.origin)) ? "on" : "off"}`)
      log(`  Last poll: ${app.lastPollAt ?? "never"}`)
      log(`  Last error: ${app.error ?? "none"}`)
    }
    if (config.resolver) log(`Resolver: ${config.resolver.join(" ")}`)
    log(`Last start error: ${readJson(files.status)?.startError ?? "none"}`)
    return 0
  }

  // The app a setting is for: the one named, or the only one connected.
  const origins = state.origins()
  const origin = named ?? (origins.length === 1 ? origins[0] : undefined)
  if (!origin || !origins.includes(origin))
    throw new Error(origins.length ? `Name the app with --origin, one of ${origins.join(", ")}.` : "Connect first with everyplace drop connect.")
  if (command === "disconnect") {
    state.disconnect(origin)
    log(`Disconnected from ${origin}.`)
    return 0
  }
  if ((values["reuse-sessions"] || values["no-reuse-sessions"]) && (command !== "enable" || (values["reuse-sessions"] && values["no-reuse-sessions"])))
    throw new Error("Use drop enable with either --reuse-sessions or --no-reuse-sessions.")
  const resolverNamed = values.resolver && [values.resolver.includes("/") ? resolve(values.resolver) : values.resolver]
  const resolver = values["no-resolver"] ? undefined : resolverNamed || config.resolver
  // An empty --start-provider or --start-model clears it.
  const start = Object.fromEntries(Object.entries({
    provider: values["start-provider"] ?? config.start?.provider, model: values["start-model"] ?? config.start?.model,
  }).filter(([, value]) => value))
  const reusedHere = config.reuse?.account === account(state.tokens(origin))
  const reuse = values["reuse-sessions"] ? { account: account(state.tokens(origin)), grant: randomUUID() }
    : ((command === "disable" || values["no-reuse-sessions"]) && reusedHere) || resolverNamed || values["no-resolver"] ? undefined : config.reuse
  writeJson(files.config, { ...(reuse && { reuse }), ...(resolver && { resolver }), ...(Object.keys(start).length && { start }) })
  const starts = values["no-allow-start"] ? false : values["allow-start"] ? true : undefined
  const app = state.set(origin, { enabled: command === "enable", ...(starts !== undefined && { starts }) })
  if (command === "disable") log(`The reader for ${origin} is off.`)
  else log(`The reader for ${origin} is on. It runs inside everyplace link serve.${app.starts ? " It starts a new session when the app asks for one." : ""}`)
  return 0
}
