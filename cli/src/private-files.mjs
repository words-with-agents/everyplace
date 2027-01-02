import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { sshRun, standardPlaces } from "fleethosts"
import { nameKey, skillBudget } from "skillrc/io"
import { sidecarRequirement } from "./apply.mjs"
import { inertSkill } from "./inert-skill.mjs"
import { hash, lexists, manifestFile, SKILL_NAME, writeFile } from "./files.mjs"
import { pairingOrigin } from "./origin.mjs"
import { PRIVATE_KEY, SENSITIVE_FILE } from "./redaction.mjs"
import { attachmentDigest, importSidecars, isSidecarIndex, safeAttachment, verifiedSkill } from "./sidecars.mjs"

const identity = config => hash(JSON.stringify([pairingOrigin(config.server), config.workspaceId]))
const PRIVATE_KEY_BEGIN = Buffer.from("-----BEGIN ")
const PRIVATE_KEY_END = Buffer.from("PRIVATE KEY-----")

function hasPrivateKey(bytes) {
  const begin = bytes.indexOf(PRIVATE_KEY_BEGIN)
  if (begin < 0 || bytes.indexOf(PRIVATE_KEY_END, begin + PRIVATE_KEY_BEGIN.length) < 0) return false
  return PRIVATE_KEY.test(bytes.toString("utf8"))
}

function transferable(path, bytes) {
  return safeAttachment(path) && path.isWellFormed() && path.split("/").every(part =>
    !/[\p{Cc}<>:"|?*]|[. ]$/u.test(part) && !SENSITIVE_FILE.test(part) && !isSidecarIndex(nameKey(part))
    && ![".git", "skill.md", "__pycache__"].includes(nameKey(part)),
  ) && !hasPrivateKey(bytes)
}

// SSH already authenticates the user. Match the pairing without sending either device token.
export async function sendPrivateFiles(where, config, workspace, input, output) {
  if (input.isTTY || output.isTTY || !config || workspace !== config.workspaceId) throw new Error("Run sync --private-from on the receiving computer.")
  let text = ""
  for await (const chunk of input) {
    text += chunk
    if (text.length > 1024 * 1024) throw new Error("Too many skill requests.")
  }
  const request = JSON.parse(text)
  if (request.workspace !== identity(config)) throw new Error("Different profile.")
  const manifest = JSON.parse(readFileSync(manifestFile(where.store), "utf8"))
  const folders = []
  let remaining = 64 * 1024 * 1024 - 1024 // Leave room for the SSH response envelope.
  for (const { name, body, digest } of request.skills) {
    if (!SKILL_NAME.test(name) || !digest || manifest.sidecarRequirements?.[name] !== digest) continue
    const source = verifiedSkill(manifest, name, where.sidecars, where.store)
    // The request names the synced text. This computer may hold the skill as it was imported.
    if (!source || hash(inertSkill(source.body.toString())) !== body || source.files.some(([file, bytes]) => !transferable(file, bytes))) continue
    if (source.files.reduce((sum, [, bytes]) => sum + bytes.length, 0) * 4 / 3 > remaining) continue
    const serialized = JSON.stringify({ name, body, files: source.files.map(([file, bytes, mode]) => [file, bytes.toString("base64"), mode]) })
    const size = serialized.length + 1
    if (size > remaining) continue
    remaining -= size
    folders.push(serialized)
  }
  output.write(`{"workspace":${JSON.stringify(request.workspace)},"folders":[`)
  for (let i = 0; i < folders.length; i++) {
    if (i > 0) output.write(",")
    output.write(folders[i])
  }
  output.write("]}")
  return 0
}

function stage(folder, item, from) {
  const paths = folder.files.map(([path]) => path)
  if (folder.body !== hash(item.body) || attachmentDigest(paths) !== sidecarRequirement(item.source)
    || new Set(paths.map(nameKey)).size !== paths.length) throw new Error("Unexpected skill revision.")
  const root = join(from, item.name)
  const budget = skillBudget()
  writeFile(join(root, "SKILL.md"), item.body)
  for (const [path, data, mode] of folder.files) {
    if (typeof data !== "string" || !Number.isInteger(mode) || (mode & 0o755) !== mode) throw new Error("Unsafe attachment.")
    budget.depth(path)
    const bytes = Buffer.from(data, "base64")
    if (bytes.toString("base64") !== data || !transferable(path, bytes)) throw new Error("Invalid attachment.")
    budget.file(bytes.length)
    writeFile(join(root, path), bytes, mode | 0o600)
  }
}

export async function fetchPrivateFiles(where, config, items, log, adopt) {
  const missing = new Map()
  for (const item of items) {
    if (item.kind !== "skill" || item.files || !SKILL_NAME.test(item.name) || !sidecarRequirement(item.source)) continue
    if (item.disabledAgents?.includes("codex") && item.disabledAgents.includes("claude")) continue
    if (!lexists(join(where.sidecars, item.name))) missing.set(item.name, { ...item, body: inertSkill(item.body) })
  }
  if (!missing.size) return
  const workspace = identity(config)
  const skills = [...missing.values()].map(({ name, source, body }) => ({ name, body: hash(body), digest: sidecarRequirement(source) }))
  if (!/^ws_[a-z0-9]{1,40}$/.test(config.workspaceId)) throw new Error("Invalid profile.")
  const command = 'PATH="$HOME/.local/bin:$PATH" everyplace private-files --workspace ' + config.workspaceId
  const { run } = await sshRun(standardPlaces("everyplace"), config.privateFrom, command, 120_000, {
    once: { input: JSON.stringify({ workspace, skills }), connectTimeoutMs: 10_000 },
  })
  if (!run || run.code !== 0 || run.timedOut || run.truncated) {
    log("Private files pending. Check SSH access and the source computer’s Everyplace pairing.")
    return
  }
  const from = mkdtempSync(join(where.data, ".incoming-"))
  const unverified = () => log("Could not verify the private skill transfer. Check the source and retry sync.")
  try {
    const reply = JSON.parse(run.stdout)
    if (reply.workspace !== workspace) throw new Error("Different profile.")
    let rejected = false
    for (const folder of reply.folders) {
      const item = missing.get(folder.name)
      if (!item) throw new Error("Unexpected skill.")
      missing.delete(folder.name)
      try {
        stage(folder, item, from)
      } catch {
        rmSync(join(from, item.name), { recursive: true, force: true })
        rejected = true
      }
    }
    const current = JSON.parse(readFileSync(where.config, "utf8"))
    if (current.token !== config.token) throw new Error("Pairing changed.")
    const report = importSidecars({ from, dir: where.sidecars, home: where.home, store: where.store, adopt })
    if (report.imported.length) log("Received private skill folders: " + report.imported.length)
    if (rejected) unverified()
    if (missing.size) log("Some private folders are pending. Check the source with everyplace sidecars check or import them manually.")
  } catch {
    unverified()
  } finally {
    rmSync(from, { recursive: true, force: true })
  }
}
