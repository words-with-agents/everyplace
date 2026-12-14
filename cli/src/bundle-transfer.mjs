import { createHmac } from "node:crypto"
import { readFileSync, readdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { hostProblem, sshRun, standardPlaces } from "fleethosts"
import { withExecSignal } from "fleethosts/exec"
import { linkOnPath } from "skillrc/io"
import { hash, lexists, PRIVATE_BUNDLES, readLink, regularFile, SKILL_NAME, writeFile } from "./files.mjs"
import { folderFiles, inspect, install, destinations } from "./bundles.mjs"

const MACHINE = /^mc_[a-z0-9]{1,40}$/
const DIGEST = /^[a-f0-9]{64}$/
const LIMIT = 60 * 1024 * 1024

function pairing(where) {
  const config = JSON.parse(readFileSync(where.config, "utf8"))
  if (!MACHINE.test(config.machineId) || !config.token) throw new Error("Pair this computer first.")
  return config
}

function approved(dir) {
  const revision = readLink(join(dir, "current"))
  if (!/^revision-[a-zA-Z0-9]+$/.test(revision) || !regularFile(dir, revision + "/baseline.json"))
    throw new Error("No saved bundle.")
  const root = join(dir, revision)
  const bundle = inspect(folderFiles(join(root, "files")))
  if (bundle.digest !== hash(readFileSync(join(root, "baseline.json")))) throw new Error("The saved bundle changed.")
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
  if (verified.machineId !== peer.machineId || verified.source !== config.machineId || pairing(where).token !== config.token)
    throw new Error("Pairing changed.")
  check()
  const bundle = approved(dir)
  if (bundle.digest !== peer.revision) throw new Error("Review the current revision.")
  let size = 0
  for (const { bytes } of bundle.files.values()) size += 4 * Math.ceil(bytes.length / 3)
  if (size > LIMIT) throw new Error("Split the bundle before transferring.")
  const files = Array.from(bundle.files, ([path, { bytes, execute }]) => [path, bytes.toString("base64"), execute])
  const reply = JSON.stringify(files)
  if (Buffer.byteLength(reply) > LIMIT) throw new Error("Split the bundle before transferring.")
  output.write(reply)
  return 0
}

async function receive(where, config, request, log, signal) {
  const saved = readFileSync(request, "utf8")
  const { name, host, source, revision, target } = JSON.parse(saved)
  if (config.machineId !== target || !SKILL_NAME.test(name) || !MACHINE.test(source) || !DIGEST.test(revision) || hostProblem(host))
    throw new Error("Invalid restore request.")
  const expires = Date.now() + 60_000
  const proof = createHmac("sha256", hash(config.token)).update(["bundle", source, target, revision, expires].join(":")).digest("hex")
  const input = JSON.stringify({ name, peer: { machineId: target, revision, expires, proof } })
  const runSsh = () => sshRun(standardPlaces("everyplace"), host, 'PATH="$HOME/.local/bin:$PATH" everyplace bundles serve', 90_000, {
    once: { input, connectTimeoutMs: 10_000 },
  })
  const { run } = await (signal ? withExecSignal(signal, runSsh) : runSsh())
  signal?.throwIfAborted()
  if (!run || run.code !== 0 || run.timedOut || run.truncated) {
    const hint = run?.code === 127
      ? "Check that everyplace runs in the source's noninteractive SSH shell."
      : "Check SSH, device approval and bundle size."
    log("Restore pending for " + name + ". " + hint + " Sync will retry.")
    return 2
  }
  const files = new Map()
  for (const [path, data, execute] of JSON.parse(run.stdout)) {
    const bytes = Buffer.from(data, "base64")
    if (files.has(path) || bytes.toString("base64") !== data || !Number.isInteger(execute) || (execute & 0o111) !== execute)
      throw new Error("Invalid bundle file.")
    files.set(path, { bytes, execute })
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

export async function retryBundles(where, config, log, signal) {
  const pending = join(where.data, "private/bundle-requests")
  if (!lexists(pending) || linkOnPath(where.data, "private/bundle-requests")) return
  for (const name of readdirSync(pending)) {
    if (signal.aborted) return
    if (!SKILL_NAME.test(name) || !regularFile(pending, name)) continue
    try {
      await receive(where, config, join(pending, name), log, signal)
    } catch {
      if (signal.aborted) return
      log("Could not verify or install " + name + ". Check the restore request.")
    }
  }
}

export async function transfer(args, where, root, io) {
  const [action, name, peer, pin] = args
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
      const revision = config.machineId + ":" + approved(dir).digest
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
  if (action !== "restore" || pin !== source + ":" + revision || !peer || hostProblem(peer) || !MACHINE.test(source) || !DIGEST.test(revision) || lexists(dir))
    throw new Error("Use bundles restore <new name> <trusted SSH host> <source:revision>.")
  writeFile(request, JSON.stringify({ name, host: peer, source, revision, target: config.machineId }))
  return receive(where, config, request, io.log)
}
