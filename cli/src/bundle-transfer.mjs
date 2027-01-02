import { readFileSync, readdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { hash, lexists, linkOnPath, PRIVATE_BUNDLES, regularFile, SKILL_NAME, writeFile } from "./files.mjs"
import { destinations, install } from "./bundles.mjs"
import { toolFailure } from "./usage/failure.mjs"

let hostsMod, execMod, bundleFilesMod
const loadHosts = () => (hostsMod ??= import("fleethosts"))
const loadExec = () => (execMod ??= import("fleethosts/exec"))
const loadBundleFiles = () => (bundleFilesMod ??= import("./bundle-files.mjs"))

const MACHINE = /^mc_[a-z0-9]{1,40}$/
const DIGEST = /^[a-f0-9]{64}$/
const LIMIT = 60 * 1024 * 1024
const STREAM_CHUNK = 3 * 256 * 1024
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000]
const B64_VALID = new Uint8Array(128)
for (let c = 48; c <= 57; c++) B64_VALID[c] = 1
for (let c = 65; c <= 90; c++) B64_VALID[c] = 1
for (let c = 97; c <= 122; c++) B64_VALID[c] = 1
B64_VALID[43] = B64_VALID[47] = 1
const B64_PAD1 = /^[AEIMQUYcgkosw048]$/
const B64_PAD2 = /^[AQgw]$/

/** Validates standard canonical base64 without allocating a re-encoded copy. */
export function isCanonicalBase64(data) {
  if (typeof data !== "string") return false
  const len = data.length
  if (len === 0) return true
  if (len % 4 !== 0) return false
  let pad = 0
  if (data.charCodeAt(len - 1) === 61) pad = data.charCodeAt(len - 2) === 61 ? 2 : 1
  if (pad === 1 && !B64_PAD1.test(data[len - 2])) return false
  if (pad === 2 && !B64_PAD2.test(data[len - 3])) return false
  const end = len - pad
  let i = 0
  for (; i + 3 < end; i += 4) {
    const a = data.charCodeAt(i)
    const b = data.charCodeAt(i + 1)
    const c = data.charCodeAt(i + 2)
    const d = data.charCodeAt(i + 3)
    if ((a | b | c | d) >= 128 || !(B64_VALID[a] & B64_VALID[b] & B64_VALID[c] & B64_VALID[d])) return false
  }
  for (; i < end; i++) {
    const c = data.charCodeAt(i)
    if (c >= 128 || !B64_VALID[c]) return false
  }
  return true
}

function writeChunk(output, chunk) {
  if (output.write(chunk) || typeof output.once !== "function") return
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      output.off?.("drain", onDrain)
      output.off?.("error", onError)
      output.off?.("close", onClose)
    }
    const onDrain = () => { cleanup(); resolve() }
    const onError = error => { cleanup(); reject(error) }
    const onClose = () => { cleanup(); resolve() }
    output.once("drain", onDrain)
    output.once("error", onError)
    output.once("close", onClose)
  })
}

function pairing(where) {
  const config = JSON.parse(readFileSync(where.config, "utf8"))
  if (!MACHINE.test(config.machineId) || !config.token) throw new Error("Pair this computer first.")
  return config
}

function approved(dir, saved) {
  const bundle = saved(dir)
  if (bundle.digest !== hash(JSON.stringify(bundle.baseline))) throw new Error("The saved bundle changed.")
  return bundle
}

async function serve(where, root, config, { input, output, post }) {
  if (input.isTTY || output.isTTY) throw new Error("Use bundles restore on the receiving computer.")
  let text = ""
  for await (const chunk of input) {
    text += chunk
    if (text.length > 1024) throw new Error("Invalid request.")
  }
  const { name, peer } = JSON.parse(text)
  if (!SKILL_NAME.test(name) || !MACHINE.test(peer.machineId)) throw new Error("Invalid request.")
  const dir = join(root, name)
  const grant = "allow/" + peer.machineId
  const check = () => {
    if (linkOnPath(root, name) || !regularFile(dir, grant)
      || readFileSync(join(dir, grant), "utf8") !== config.machineId + ":" + peer.revision)
      throw new Error("Transfer is not approved.")
  }
  check()
  const verified = await post(config.server, "/api/device/bundle-peer", peer, config.token, "error", AbortSignal.timeout(10_000))
  const { saved } = await loadBundleFiles()
  if (verified.machineId !== peer.machineId || verified.source !== config.machineId || pairing(where).token !== config.token)
    throw new Error("Pairing changed.")
  check()
  const bundle = approved(dir, saved)
  if (bundle.digest !== peer.revision) throw new Error("Review the current revision.")
  let totalBytes = 2 + Math.max(0, bundle.files.size - 1)
  for (const [path, { bytes, execute }] of bundle.files) {
    totalBytes += Buffer.byteLength(JSON.stringify(path)) + 4 * Math.ceil(bytes.length / 3) + String(execute).length + 6
    if (totalBytes > LIMIT) throw new Error("Split the bundle before transferring.")
  }
  await writeChunk(output, "[")
  let first = true
  for (const [path, { bytes, execute }] of bundle.files) {
    await writeChunk(output, (first ? "" : ",") + `[${JSON.stringify(path)},"`)
    first = false
    for (let offset = 0; offset < bytes.length; offset += STREAM_CHUNK) {
      await writeChunk(output, bytes.subarray(offset, offset + STREAM_CHUNK).toString("base64"))
    }
    await writeChunk(output, `",${execute}]`)
  }
  await writeChunk(output, "]")
  return 0
}

class InvalidRequest extends Error {
  constructor() {
    super("Invalid restore request.")
  }
}

async function receive(where, config, request, { log, post }, signal, unreachableHosts) {
  const [{ hostProblem, sshRun, standardPlaces }, { withExecSignal }, { inspect }] = await Promise.all([
    loadHosts(), loadExec(), loadBundleFiles(),
  ])
  const saved = readFileSync(request, "utf8")
  let details
  try {
    details = JSON.parse(saved)
  } catch {
    throw new InvalidRequest()
  }
  const { name, host, source, revision, target } = details ?? {}
  if (config.machineId !== target || !SKILL_NAME.test(name) || !MACHINE.test(source) || !DIGEST.test(revision) || hostProblem(host))
    throw new InvalidRequest()
  if (unreachableHosts?.has(host)) return -1
  const peer = await post(config.server, "/api/device/bundle-ticket", { source, revision }, config.token, "error", AbortSignal.timeout(10_000))
  const input = JSON.stringify({ name, peer })
  const runSsh = () => sshRun(standardPlaces("everyplace"), host, 'PATH="$HOME/.local/bin:$PATH" everyplace bundles serve', 90_000, {
    once: { input, connectTimeoutMs: 10_000 },
  })
  const { run } = await (signal ? withExecSignal(signal, runSsh) : runSsh())
  signal?.throwIfAborted()
  if (!run || run.code !== 0 || run.timedOut || run.truncated) {
    if (unreachableHosts && (!run || run.timedOut || run.code === 255 || run.code === 127)) unreachableHosts.add(host)
    const hint = run?.code === 127
      ? "Check that everyplace runs in the source's noninteractive SSH shell."
      : "Check SSH, device approval and bundle size."
    log("Restore pending for " + name + ". " + hint + " Sync will retry.")
    return 2
  }
  const files = new Map()
  let entries
  try {
    entries = JSON.parse(run.stdout)
  } catch {
    throw new Error("Check the source computer’s SSH shell for extra output before the bundle.")
  }
  if (!Array.isArray(entries)) throw new Error("Invalid bundle from the source computer.")
  for (const [path, data, execute] of entries) {
    if (files.has(path) || !isCanonicalBase64(data) || !Number.isInteger(execute) || (execute & 0o111) !== execute)
      throw new Error("Invalid bundle file.")
    files.set(path, { bytes: Buffer.from(data, "base64"), execute })
  }
  const bundle = inspect(files)
  if (readFileSync(request, "utf8") !== saved || bundle.digest !== revision || pairing(where).token !== config.token) throw new Error("Bundle or pairing changed.")
  const dir = resolve(where.data, PRIVATE_BUNDLES, name)
  if (linkOnPath(where.data, PRIVATE_BUNDLES + "/" + name)) throw new Error("Unsafe bundle directory.")
  install(dir, bundle, destinations(where, dir, bundle, log, true))
  rmSync(request)
  log("Restored " + name)
  return 0
}

export async function retryBundles(where, config, io, signal, backoff) {
  const pending = join(where.data, "private/bundle-requests")
  if (!lexists(pending) || linkOnPath(where.data, "private/bundle-requests")) {
    backoff?.clear()
    return
  }
  const names = readdirSync(pending)
  if (backoff) {
    const present = new Set(names)
    for (const key of backoff.keys()) if (!present.has(key)) backoff.delete(key)
  }
  const unreachableHosts = new Set()
  const recordFailure = name => {
    if (!backoff) return
    const failures = (backoff.get(name)?.failures ?? 0) + 1
    const delay = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)]
    backoff.set(name, { failures, nextAt: Date.now() + delay })
  }
  for (const name of names) {
    if (signal.aborted) return
    if (!SKILL_NAME.test(name) || !regularFile(pending, name)) continue
    if (backoff && backoff.get(name)?.nextAt > Date.now()) continue
    try {
      const code = await receive(where, config, join(pending, name), io, signal, unreachableHosts)
      if (code === -1) continue
      if (code === 0) backoff?.delete(name)
      else recordFailure(name)
    } catch (error) {
      if (signal.aborted) return
      recordFailure(name)
      // A removed computer or a broken request stays so until someone asks for the restore again.
      const stale = error?.status === 404 || error instanceof InvalidRequest
      io.log("Could not verify or install " + name + ". " + (stale ? "Check the restore request." : toolFailure("Restoring it", error)))
    }
  }
}

export async function transfer(args, where, root, io) {
  const [action, name, peer, pin] = args
  const reader = action === "allow" ? await loadBundleFiles() : undefined
  const config = pairing(where)
  if (action === "serve") return serve(where, root, config, io)
  if (action === "identity") {
    io.log(config.machineId)
    return 0
  }
  if (!name || !SKILL_NAME.test(name) || linkOnPath(root, name)) throw new Error("Invalid bundle name.")
  const dir = join(root, name)
  if (action === "allow" || action === "revoke") {
    if (!peer || !MACHINE.test(peer) || linkOnPath(dir, "allow/" + peer)) throw new Error("Specify a paired computer id.")
    const file = join(dir, "allow", peer)
    if (action === "revoke") rmSync(file, { force: true })
    else {
      const revision = config.machineId + ":" + approved(dir, reader.saved).digest
      writeFile(file, revision)
      io.log("Approved " + name + " for " + peer + ". Restore with " + revision)
    }
    return 0
  }
  const request = join(where.data, "private/bundle-requests", name)
  if (linkOnPath(where.data, "private/bundle-requests/" + name)) throw new Error("Unsafe restore location.")
  if (action === "cancel") {
    rmSync(request, { force: true })
    return 0
  }
  const [source, revision] = (pin ?? "").split(":")
  const { hostProblem } = await loadHosts()
  if (action !== "restore" || pin !== source + ":" + revision || !peer || hostProblem(peer) || !MACHINE.test(source) || !DIGEST.test(revision) || lexists(dir))
    throw new Error("Use bundles restore <new name> <trusted SSH host> <source:revision>.")
  writeFile(request, JSON.stringify({ name, host: peer, source, revision, target: config.machineId }))
  return receive(where, config, request, io)
}
