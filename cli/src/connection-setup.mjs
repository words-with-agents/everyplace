// `everyplace connections add`: register a saved connection in this computer's Codex home, with the
// OAuth client settings Codex needs to refresh. The client secret has one copy, in that config.toml.
import { randomBytes } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { Writable } from "node:stream"
import { standardPlaces } from "fleethosts/places"
import { replaceIfUnchanged, setTomlTable } from "skillrc/io"
import { serversIn } from "./connection-commands.mjs"
import { hostedByGoogle, needsClient } from "./connection-presets.mjs"
import { KEY, keyFor } from "./connection-state.mjs"
import { insideCheckout } from "./files.mjs"

export { insideCheckout }

const places = standardPlaces("everyplace")

/** One line from `input`. On a terminal, `hidden` keeps it off the screen. Aborting `signal` stops waiting. */
export function readLine(input, output, prompt, hidden = false, signal) {
  const terminal = Boolean(input.isTTY)
  const echo = terminal && hidden ? new Writable({ write: (_chunk, _encoding, done) => done() }) : output
  const reader = createInterface({ input, output: terminal ? echo : undefined, terminal, signal })
  // After the reader, which turns the terminal's own echo off, so an answer typed at once stays hidden.
  output.write(prompt)
  return new Promise((done, fail) => {
    reader.once("line", line => {
      if (echo !== output) output.write("\n")
      done(line.trim())
      reader.close()
    })
    reader.once("close", () => {
      input.unref?.()
      fail(new Error("No input was given."))
    })
  })
}

function savedConnection(store, name) {
  let rows
  try {
    rows = JSON.parse(readFileSync(join(store, "connections.json"), "utf8"))
  } catch {
    throw new Error("Cannot read connections.json. Sync this profile first.")
  }
  const usable = Array.isArray(rows) ? rows.filter(row => typeof row?.name === "string" && URL.canParse(row.url)) : []
  const exact = usable.find(row => row.name === name)
  const matches = exact ? [exact] : usable.filter(row => name && keyFor(row.name) === name)
  if (matches.length > 1) throw new Error(`More than one saved connection matches ${name}. Use its full name in quotes.`)
  const [saved] = matches
  if (!saved) throw new Error(`No saved connection named ${name} in this profile.`)
  return saved
}

function readSecretFile(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error("The client secret file must be a regular file you own with mode 0600.")
  return readFileSync(file, "utf8").trim()
}

// A client is reused only on the same origin, or between Google's hosted servers, which share one client.
function sameService(from, to) {
  const origin = typeof from === "string" && URL.parse(from)?.origin
  return Boolean(origin) && (origin === URL.parse(to)?.origin || (hostedByGoogle(from) && hostedByGoogle(to)))
}

async function clientSettings({ clientId, clientSecretFile, clientFrom }, servers, url, io) {
  if (clientFrom !== undefined) {
    if (clientId !== undefined || clientSecretFile !== undefined) throw new Error("Use --client-from alone, or --client-id with its secret.")
    const oauth = servers[clientFrom]?.oauth
    if (!oauth?.client_id || !oauth.client_secret) throw new Error(`${clientFrom} has no OAuth client in this Codex home.`)
    if (!sameService(servers[clientFrom].url, url)) throw new Error("--client-from works only between connections of the same service.")
    return { client_id: oauth.client_id, client_secret: oauth.client_secret }
  }
  if (clientId === undefined) {
    if (clientSecretFile !== undefined) throw new Error("Pass --client-id with --client-secret-file.")
    if (needsClient(url)) throw new Error("This service needs an OAuth client. Pass --client-id <id> --client-secret-file <file>, or --client-from <key>.")
    return
  }
  const secret = clientSecretFile !== undefined ? readSecretFile(clientSecretFile) : await readLine(io.input, io.output, "Client secret (input hidden): ", true)
  if (!clientId || !secret || /\s/.test(clientId + secret)) throw new Error("The client ID and secret must each be one word.")
  return { client_id: clientId, client_secret: secret }
}

/** config.toml as it is now, and the key `saved` has or would get in it. */
function registration(config, saved, as) {
  const stat = lstatSync(config, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new Error("config.toml in the Codex home is a symlink or not a file. Everyplace edits only a plain file.")
  const text = stat ? readFileSync(config, "utf8") : undefined
  const servers = serversIn(text ?? "")
  const adopted = Object.keys(servers).find(key => servers[key]?.url === saved.url)
  const key = adopted ?? as ?? keyFor(saved.name)
  if (!adopted && !KEY.test(key)) throw new Error("Choose a key of lowercase letters, digits, - and _ with --as <key>.")
  if (!adopted && servers[key]) throw new Error(`${key} is already registered with another address. Choose another key with --as <key>.`)
  return { text, servers, adopted, key }
}

/** Saves `oauth` into the server's entry in config.toml, keeping what is already there. */
export function saveOauth(home, key, serverUrl, oauth) {
  const config = join(home, "config.toml")
  if (insideCheckout(home)) throw new Error("The Codex home is inside a git checkout, where the sign-in client could be committed. Use a Codex home outside it.")
  const stat = lstatSync(config)
  if (!stat.isFile()) throw new Error("config.toml in the Codex home is a symlink or not a file. Everyplace edits only a plain file.")
  const text = readFileSync(config, "utf8")
  const existing = serversIn(text)[key]
  if (existing?.url !== serverUrl || existing.oauth?.client_id)
    throw new Error("config.toml changed during client registration. Nothing was written. Run the command again.")
  const edit = setTomlTable(places, text, "mcp_servers", key, { ...existing, oauth: { ...existing.oauth, ...oauth } })
  if ("refused" in edit) throw new Error(`Cannot edit config.toml: ${edit.refused}`)
  if (!replaceIfUnchanged(places, config, text, edit.text)) throw new Error("config.toml changed while Everyplace was editing it. Nothing was written. Run the command again.")
}

export async function addConnection(options, { store, home, input, output, log }) {
  const saved = savedConnection(store, options.name)
  if (insideCheckout(home)) throw new Error("The Codex home is inside a git checkout, where the client secret could be committed. Use a Codex home outside it.")
  const config = join(home, "config.toml")
  const client = await clientSettings(options, registration(config, saved, options.as).servers, saved.url, { input, output })
  // Read again: Codex may have written config.toml while the secret prompt was open.
  const { text, servers, adopted, key } = registration(config, saved, options.as)
  const next = `Next: everyplace connections login ${key}`
  if (adopted && !client) {
    log(`${key} is already registered with this address. ${next}`)
    return 0
  }
  const existing = servers[key] ?? { url: saved.url }
  const value = client
    ? { ...existing, oauth: { ...existing.oauth, ...client, callback_url: existing.oauth?.callback_url ?? `http://127.0.0.1/callback/${randomBytes(9).toString("base64url")}` } }
    : existing
  const edit = setTomlTable(places, text ?? "", "mcp_servers", key, value)
  if ("refused" in edit) throw new Error(`Cannot edit config.toml: ${edit.refused}`)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  chmodSync(home, 0o700)
  if (!replaceIfUnchanged(places, config, text, edit.text)) throw new Error("config.toml changed while Everyplace was editing it. Nothing was written. Run the command again.")
  log(`${adopted ? "Updated" : "Registered"} ${key} in this Codex home${client ? " with its OAuth client" : ""}. ${next}`)
  return 0
}
