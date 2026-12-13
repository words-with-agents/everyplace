import { isUtf8 } from "node:buffer"
import { lstatSync, mkdirSync, readFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { parseArgs, stripVTControlCharacters } from "node:util"
import { parseDocument } from "yaml"
import { SKILL_NAME, writeFile } from "./files.mjs"
import { inspectSidecars } from "./sidecars.mjs"
import { checkPublishedName, MAX_FOLDER, releaseFiles } from "./skill-files.mjs"

const HELP = `Manage Everyplace skills with everyplace skills <command> --workspace <id> [--server <url>] [--json]

  list                                      skills, invitations and paired computers
  show <item> [--version N] [--out <dir>]   inspect a revision or save it in a new directory
  browse                                    list public skills
  install <name> --version N                add a public release to this workspace
  preview <invitation>                      read the skill and all attached files
  accept <invitation> --version N           add the reviewed version to this workspace
  decline <invitation>                      dismiss this invitation
  target <item> <machine> <codex|claude> <on|off>   change where a skill syncs
  pin <item> --version N                    update to this revision and stay on it (alias: update)
  follow <item> --version N                 update to this revision and take future updates
  publish <folder> [<item> --version N]     publish a folder or replace a skill based on version N
  propose <folder> <item> --version N       submit a change for review
  approve <item> <proposal>                 publish a proposal
  reject <item> <proposal>                  dismiss a proposal
  rollback <item> <restore> --version N     republish an earlier version
  share <item> <email> <read|propose|publish>
  revoke <item> <grant>
  public <item> --version N                 make this revision available to everyone
  private <item> --version N                remove the public listing

Set EVERYPLACE_SKILLS_TOKEN to a workspace management token. EVERYPLACE_WORKSPACE
and EVERYPLACE_SERVER supply defaults. Preview changes locally, then repeat with
--yes to apply. Run everyplace sync on a selected computer to fetch the new files.`

function folderInput(folder) {
  const root = resolve(folder)
  const name = basename(root)
  if (!lstatSync(root).isDirectory() || !SKILL_NAME.test(name) || name.length > 64) {
    throw new Error("Choose a skill folder with a lowercase name, without links.")
  }
  const files = Object.create(null)
  let bytes = 0
  inspectSidecars(root, (file, stat) => {
    checkPublishedName(basename(file))
    if (stat.isDirectory()) return
    if (!stat.isFile()) throw new Error(`Remove links and special files before publishing: ${file}`)
    bytes += stat.size
    if (bytes > MAX_FOLDER) throw new Error("The skill folder exceeds 512 KiB.")
    const data = readFileSync(join(root, file))
    if (!isUtf8(data) || data.includes(0)) throw new Error(`Expected UTF-8 text in ${file}.`)
    files[file] = data.toString()
  })
  const body = files["SKILL.md"]
  delete files["SKILL.md"]
  const doc = parseDocument(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)?.[1] ?? "", { schema: "core", resolveKnownTags: false })
  if (doc.errors.length || doc.warnings.some(warning => warning.code === "TAG_RESOLVE_FAILED") || doc.get("name") !== name) {
    throw new Error("SKILL.md needs valid frontmatter with the folder name.")
  }
  const { description, compatibility, metadata, license, "allowed-tools": allowedTools } = doc.toJSON()
  if (typeof description !== "string" || !description.trim() || description.length > 1024) {
    throw new Error("The SKILL.md description must be a non-empty string of at most 1024 characters.")
  }
  if (compatibility !== undefined && (typeof compatibility !== "string" || !compatibility.trim() || compatibility.length > 500)) {
    throw new Error("SKILL.md compatibility must be a non-empty string of at most 500 characters.")
  }
  if (metadata !== undefined && (!metadata || typeof metadata !== "object" || Array.isArray(metadata) || Object.values(metadata).some(value => typeof value !== "string"))) {
    throw new Error("SKILL.md metadata must map string keys to string values.")
  }
  if (license !== undefined && typeof license !== "string") throw new Error("SKILL.md license must be a string.")
  if (allowedTools !== undefined && typeof allowedTools !== "string") throw new Error("SKILL.md allowed-tools must be a string.")
  const skill = { name, body, files }
  releaseFiles(skill)
  return skill
}

function saveFolder(dir, release) {
  const files = releaseFiles(release)
  mkdirSync(dir, { mode: 0o700 })
  writeFile(join(dir, "SKILL.md"), release.body)
  for (const [file, text] of files) writeFile(join(dir, file), text)
}

function request(args, values) {
  const [action, itemId, second, third, fourth] = args
  const version = Number(values.version)
  const hasVersion = values.version !== undefined
  const validVersion = Number.isSafeInteger(version) && version > 0
  const count = args.length - 1
  if (values.out !== undefined && (action !== "show" || !values.out)) throw new Error("Use --out <new-folder> with show.")
  if (hasVersion && !validVersion) throw new Error("Specify a positive version.")
  if (action === "show" && count === 1) return { action, itemId, version: hasVersion ? version : undefined }
  if (action === "publish" && count === 1 && !hasVersion) return { action, ...folderInput(itemId) }
  if (validVersion) {
    if (["publish", "propose"].includes(action) && count === 2) return { action, ...folderInput(itemId), itemId: second, version }
    if (action === "accept" && count === 1) return { action, invitationId: itemId, version }
    if (action === "install" && count === 1) return { action, name: itemId, version }
    if (["pin", "update", "follow"].includes(action) && count === 1) return { action: "update", itemId, version, following: action === "follow" }
    if (["public", "private"].includes(action) && count === 1) return { action: "visibility", itemId, version, public: action === "public" }
    if (action === "rollback" && count === 2 && /^[1-9]\d*$/.test(second)) return { action, itemId, version, restore: Number(second) }
  } else {
    if (["list", "browse"].includes(action) && count === 0) return { action }
    if (["preview", "decline"].includes(action) && count === 1) return { action, invitationId: itemId }
    if (action === "share" && count === 3 && ["read", "propose", "publish"].includes(third)) return { action, itemId, email: second, role: third }
    if (action === "revoke" && count === 2) return { action, itemId, grantId: second }
    if (["approve", "reject"].includes(action) && count === 2) return { action: "review", itemId, proposalId: second, approve: action === "approve" }
    if (action === "target" && count === 4 && ["codex", "claude"].includes(third) && ["on", "off"].includes(fourth)) {
      return { action, itemId, machineId: second, agent: third, enabled: fourth === "on" }
    }
  }
  throw new Error("Check the skill command and version with everyplace skills --help.")
}

function printFolder(folder, print) {
  print("\nSKILL.md\n" + folder.body)
  for (const [file, text] of Object.entries(folder.files)) print("\n" + file + "\n" + text)
}

function describe(action, result, print) {
  if (action === "list") {
    if (!result.skills.length) print("No skills yet. Use everyplace skills publish or everyplace skills browse.")
    for (const skill of result.skills) {
      const mode = skill.role === "owner" ? "owner" : skill.role + (skill.following ? " · following" : " · pinned")
      const update = skill.latest === skill.version ? "" : ` · v${skill.latest} available`
      print(`${skill.itemId}  ${skill.name} v${skill.version} · ${mode}${update}`)
    }
    for (const invite of result.invitations) print(`${invite.id}  Invitation to ${invite.name} v${invite.version} from ${invite.from} · ${invite.role}`)
    for (const machine of result.machines) print(`${machine.id}  Computer · ${machine.name}`)
  } else if (action === "browse") {
    if (!result.skills.length) print("No public releases.")
    for (const skill of result.skills) print(`${skill.name} v${skill.version}  ${skill.description}`)
  } else if (action === "preview") {
    print(`${result.name} v${result.version}  ${result.digest}`)
    printFolder(result, print)
  } else if (action === "decline") {
    print("Invitation declined.")
  } else if (action === "show") {
    const { release } = result
    print(`${result.itemId}  ${release.name} v${release.version} · ${result.role}  ${release.digest}`)
    if (result.public) print(`Public release v${result.publicVersion}`)
    if (result.history.length) print("History  " + result.history.map(row => "v" + row.version).join("  "))
    for (const grant of result.grants) print(`${grant.id}  ${grant.email} · ${grant.role} · ${grant.accepted ? "accepted" : "invited"}`)
    printFolder(release, print)
    for (const proposal of result.proposals) {
      print(`\nProposal ${proposal.id} · ${proposal.author} · based on v${proposal.version}`)
      printFolder(proposal, print)
    }
  } else {
    print(`Saved · ${result.itemId}`)
    if (action === "install" || action === "accept") print("Use everyplace skills target to select a computer and agent.")
  }
}

export async function skills(argv, { env, log, post }) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      server: { type: "string" }, workspace: { type: "string" }, version: { type: "string" }, out: { type: "string" },
      yes: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  })
  if (!positionals.length || values.help) {
    log(HELP)
    return 0
  }
  const workspace = values.workspace ?? env.EVERYPLACE_WORKSPACE
  if (!/^ws_[a-z0-9]{1,40}$/.test(workspace)) throw new Error("Set --workspace to the workspace id from Everyplace.")
  const server = new URL(values.server ?? env.EVERYPLACE_SERVER ?? "https://everyplace.dev")
  const local = server.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(server.hostname)
  if ((!local && server.protocol !== "https:") || server.href !== server.origin + "/") throw new Error("Use the HTTPS origin of your Everyplace server.")
  const body = request(positionals, values)
  const print = (line) => log(stripVTControlCharacters(line))
  if (!values.yes && !["list", "show", "browse", "preview"].includes(body.action)) {
    if (values.json) log(JSON.stringify({ preview: true, server: server.origin, workspace, ...body }))
    else {
      print("Preview · " + server.origin + " · " + workspace)
      const { body: text, files, ...details } = body
      log(JSON.stringify(details, null, 2))
      if (files) printFolder({ body: text, files }, print)
      log("Review the change. Repeat with --yes to apply it.")
    }
    return 0
  }
  const token = env.EVERYPLACE_SKILLS_TOKEN
  if (!token) throw new Error("Set EVERYPLACE_SKILLS_TOKEN to a management token from your workspace.")
  const result = await post(server, `/api/workspaces/${workspace}/skills`, body, token, "error")
  if (values.out) saveFolder(values.out, result.release)
  if (values.json) log(JSON.stringify(result))
  else describe(body.action, result, print)
  return 0
}
