import { isUtf8 } from "node:buffer"
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { isDeepStrictEqual, parseArgs, stripVTControlCharacters } from "node:util"
import { UnreadableAnswer } from "./usage/failure.mjs"
import { SKILL_NAME, writeFile } from "./files.mjs"
import { mapConcurrent } from "./map-concurrent.mjs"
import { ORG_HELP, describeOrganization, organizationInstall, organizationRequest, organizationSlug } from "./organizations.mjs"

let skillFilesMod, folderDeps
const loadSkillFiles = () => (skillFilesMod ??= import("./skill-files.mjs"))
const loadFolderDeps = () => (folderDeps ??= Promise.all([
  import("./sidecars.mjs"),
  loadSkillFiles(),
  import("./skill-folder.mjs"),
]))

const HELP = `Manage Everyplace skills with everyplace skills <command> [--profile <id>] [--server <url>] [--json]

  list                                      skills, invitations and paired computers
  import <directory> [--org <slug>]         publish new skills and list the exact revisions
  show <item> [--version N] [--out <dir>]   inspect a revision or save it in a new directory
  browse                                    list public skills
  install <name> --version N                add a public release to this profile
  install <org>/<name> [--version N]        pin a team skill in this profile
  update [<org>/<name>]                     refresh one or all installed team skills
  preview <invitation>                      read the skill and all attached files
  accept <invitation> --version N           add the reviewed version to this profile
  decline <invitation>                      dismiss this invitation
  target <item> <machine> <codex|claude> <on|off>   change where a skill syncs
  pin <item> --version N                    update to this revision and stay on it (alias: update)
  follow <item> --version N                 update to this revision and take future updates
  publish <folder> [<item> --version N]     publish a folder or replace a skill based on version N
  publish <folder> --github <owner/repo> --login <user> [--pr | --direct]
    Create a branch, add --pr to open a pull request, or use --direct to update the default branch.
  propose <folder> <item> --version N       submit a change for review
  approve <item> <proposal>                 publish a proposal
  reject <item> <proposal>                  dismiss a proposal
  rollback <item> <restore> --version N     republish an earlier version
  share <item> <email> <read|propose|publish>
  revoke <item> <grant>
  public <item> --version N                 make this revision available to everyone
  private <item> --version N                remove the public listing

Use --org <slug> for import, list, show, publish, propose, approve, reject and rollback.
Team skills use EVERYPLACE_ORG_TOKEN, which selects the installation destination.
Personal skills need --profile <id> and EVERYPLACE_SKILLS_TOKEN.
EVERYPLACE_WORKSPACE and EVERYPLACE_SERVER supply defaults. Preview changes
locally, then repeat with --yes to apply. Run everyplace sync on a selected
computer to fetch the new files.`

async function folderInput(folder) {
  const root = resolve(folder)
  const name = basename(root)
  if (!lstatSync(root).isDirectory() || !SKILL_NAME.test(name) || name.length > 64) {
    throw new Error("Choose a skill folder with a lowercase name, without links.")
  }
  const [{ inspectSidecars }, { checkPublishedName, MAX_FOLDER }, { validateSkillFolder }] = await loadFolderDeps()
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
  const skill = { name, body, files }
  validateSkillFolder(skill)
  return skill
}

async function collection(dir) {
  if (!lstatSync(resolve(dir)).isDirectory()) throw new Error("Choose a directory of skill folders without links.")
  const folders = readdirSync(dir, { withFileTypes: true })
  if (!folders.length || folders.some(entry => !entry.isDirectory())) {
    throw new Error("Choose a directory that contains only skill folders.")
  }
  const items = []
  for (const name of folders.map(entry => entry.name).sort()) items.push(await folderInput(join(dir, name)))
  return items
}

const IMPORT_CONCURRENCY = 5

async function importSkills(folders, send) {
  const { skills } = await send({ action: "list" })
  const existing = new Map(skills.map(skill => [skill.name, skill]))
  const toCheck = folders.filter(folder => existing.has(folder.name))
  await mapConcurrent(toCheck, IMPORT_CONCURRENCY, async ({ name, body, files }) => {
    const current = existing.get(name)
    const { release } = await send({ action: "show", itemId: current.itemId, version: current.version })
    if (release.body !== body || !isDeepStrictEqual({ ...files }, release.files)) {
      throw new Error(`${name} differs from v${current.version}. Review it and use publish to replace it.`)
    }
    existing.set(name, { itemId: current.itemId, version: release.version, digest: release.digest })
  })
  const pins = await mapConcurrent(folders, IMPORT_CONCURRENCY, async folder => {
    const saved = existing.get(folder.name) ?? await send({ action: "publish", ...folder })
    const { itemId } = saved
    const { version, digest } = saved.version ? saved : (await send({ action: "show", itemId, version: 1 })).release
    return { name: folder.name, itemId, version, digest }
  })
  return { skills: pins }
}

async function saveFolder(dir, release) {
  const { releaseFiles } = await loadSkillFiles()
  const files = releaseFiles(release)
  mkdirSync(dir, { mode: 0o700 })
  writeFile(join(dir, "SKILL.md"), release.body)
  for (const [file, text] of files) writeFile(join(dir, file), text)
}

async function request(args, { version }) {
  const [action, itemId, second, third, fourth] = args
  const count = args.length - 1
  if (action === "import" && count === 1 && !version) return { action, skills: await collection(itemId) }
  if (action === "show" && count === 1) return { action, itemId, version }
  if (action === "publish" && count === 1 && !version) return { action, ...await folderInput(itemId) }
  if (version) {
    if (["publish", "propose"].includes(action) && count === 2) return { action, ...await folderInput(itemId), itemId: second, version }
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

function describe(action, result, print, org) {
  if (action === "import") {
    for (const skill of result.skills) print(`${org ? org + "/" : ""}${skill.name}@${skill.version}  ${skill.itemId}  ${skill.digest}`)
  } else if (action === "list") {
    if (!result.skills.length) print(org ? `No skills yet. Use everyplace skills import <directory> --org ${org}.` : "No skills yet. Use everyplace skills publish or everyplace skills browse.")
    for (const skill of result.skills) {
      const mode = org || skill.role === "owner" ? skill.role : skill.role + (skill.following ? " · following" : " · pinned")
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

export async function skills(argv, { command, env, log, post }) {
  const membership = command === "org"
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      org: { type: "string" }, server: { type: "string" }, workspace: { type: "string" }, profile: { type: "string" },
      ...(membership ? {} : {
        version: { type: "string" }, out: { type: "string" }, github: { type: "string" }, login: { type: "string" },
        pr: { type: "boolean" }, direct: { type: "boolean" },
      }),
      yes: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  })
  if (!positionals.length || values.help) {
    log(membership ? ORG_HELP : HELP)
    return 0
  }
  if (values.github !== undefined || values.login !== undefined || values.pr || values.direct) {
    if (positionals[0] !== "publish" || positionals.length !== 2 || !values.github || !values.login ||
      ["org", "version", "out", "workspace", "profile", "server"].some(key => values[key] !== undefined)) {
      throw new Error("Use skills publish <folder> --github <owner/repo> --login <user> separately from profile publishing.")
    }
    const [{ publishGithubSkill }, skill] = await Promise.all([import("./github.mjs"), folderInput(positionals[1])])
    const result = await publishGithubSkill(skill, values)
    if (values.json) log(JSON.stringify(result))
    else if (result.preview) {
      log(`Preview · github.com/${result.repo} · ${result.login}`)
      for (const path of result.paths) log(stripVTControlCharacters(path))
      const action = {
        branch: "write these files to a new branch",
        pr: "open a pull request from a new branch",
        direct: "update the default branch directly",
      }[result.mode]
      log(`Check the repository visibility. Repeat with --yes to ${action}.`)
    } else if (result.unchanged) log("These files already match the default branch.")
    else if (result.mode === "direct") log(`Updated the default branch at ${result.url}`)
    else if (result.mode === "pr") log(`Opened a pull request at ${result.url}`)
    else log(`Review the branch at ${result.url}`)
    return 0
  }
  if (values.workspace !== undefined && values.profile !== undefined) throw new Error("Use --profile or --workspace, not both.")
  const workspace = values.workspace ?? values.profile ?? env.EVERYPLACE_WORKSPACE
  const server = new URL(values.server ?? env.EVERYPLACE_SERVER ?? "https://everyplace.dev")
  const local = server.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(server.hostname)
  if ((!local && server.protocol !== "https:") || server.href !== server.origin + "/") throw new Error("Use the HTTPS origin of your Everyplace server.")
  const { org, out } = values
  if (org !== undefined) organizationSlug(org)
  if (out !== undefined && (positionals[0] !== "show" || !out)) throw new Error("Use --out <new-folder> with show.")
  const version = values.version === undefined ? undefined : Number(values.version)
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) throw new Error("Specify a positive version.")
  const direct = membership ? organizationRequest(positionals, org) : organizationInstall(positionals, { org, version })
  const organization = Boolean(direct || org)
  if ((!organization || workspace !== undefined) && !/^ws_[a-z0-9]{1,40}$/.test(workspace))
    throw new Error("Set --profile to the profile id from Everyplace.")
  const body = direct ?? await request(positionals, { version })
  const library = direct ? undefined : org
  if (library && !["list", "show", "publish", "propose", "review", "rollback", "import"].includes(body.action)) {
    throw new Error("This command does not support --org.")
  }
  const print = (line) => log(stripVTControlCharacters(line))
  if (!values.yes && !["list", "show", "browse", "preview", "members"].includes(body.action)) {
    if (values.json) log(JSON.stringify({ preview: true, server: server.origin, workspace, org: library, ...body }))
    else {
      print(["Preview", server.origin, workspace, library].filter(Boolean).join(" · "))
      const { body: text, files, skills, ...details } = body
      log(JSON.stringify(details, null, 2))
      if (files) printFolder({ body: text, files }, print)
      for (const skill of skills ?? []) {
        print("\n" + skill.name)
        printFolder(skill, print)
      }
      log("Review the change. Repeat with --yes to apply it.")
    }
    return 0
  }
  const key = organization ? "EVERYPLACE_ORG_TOKEN" : "EVERYPLACE_SKILLS_TOKEN"
  if (!env[key]) throw new Error(`Set ${key} to a management token from ${organization ? "Organization CLI" : "Invitations and CLI"}.`)
  const path = !workspace ? "/api/organizations" : `/api/workspaces/${workspace}/${organization ? "organizations" : "skills"}`
  const send = input => post(server, path, library ? { action: "skills", slug: library, input } : input, env[key], "error")
  const result = body.action === "import" ? await importSkills(body.skills, send) : await send(body)
  if (body.action === "decline" && result?.ok !== true) throw new UnreadableAnswer()
  if (out) await saveFolder(out, result.release)
  if (values.json) log(JSON.stringify(result))
  else if (direct) describeOrganization(body.action, result, print)
  else describe(body.action, result, print, library)
  return 0
}
