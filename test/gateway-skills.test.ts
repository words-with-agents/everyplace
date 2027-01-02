import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { apply } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { profileSkills } from "../cli/src/gateway-skills.mjs"
// @ts-expect-error plain JavaScript package
import { importSidecars } from "../cli/src/sidecars.mjs"

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
type Reply = { result?: { isError?: boolean; content: { text: string }[] }; error?: { code: number } }
const parsed = (reply: Reply) => JSON.parse(reply.result!.content[0].text)
const failed = (reply: Reply) => reply.error?.code === -32602 || reply.result?.isError === true

// Writes a synced store: every file is recorded in the manifest with its digest unless `untracked`.
function store(t: TestContext, files: Record<string, string | Buffer>, untracked: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "gateway-skills-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const recorded: Record<string, string> = {}
  for (const [key, data] of Object.entries(files)) {
    mkdirSync(dirname(join(root, key)), { recursive: true })
    writeFileSync(join(root, key), data)
    if (!untracked.includes(key)) recorded[key] = digest(data)
  }
  const manifest = join(root, ".everyplace-manifest.json")
  const save = () => writeFileSync(manifest, JSON.stringify({ files: recorded, links: {} }))
  save()
  return { root, manifest, recorded, save }
}

const skill = {
  "skills/deploy/SKILL.md": "Read references/steps.md, then scripts/check.sh.",
  "skills/deploy/references/steps.md": "1. Build\n2. Ship\n",
  "skills/deploy/scripts/check.sh": "#!/bin/sh\ntouch ran\n",
}

test("skill search ranks names and descriptions without searching the instructions or attachments", t => {
  const { root, manifest } = store(t, {
    ...skill,
    "skills/check/SKILL.md": "---\nname: check\ndescription: >-\n  Deploy and\n  review changes\n---\nPrivate notes",
    "skills/release/SKILL.md": "---\nname: release\ndescription: Build guides\n---\n",
    "skills/layout/SKILL.md": "---\nname: layout\ndescription: Review UI and @example/tools.\n---\n",
    "skills/draft/SKILL.md": "---\ndescription: [unfinished\n---\nDeploy",
    "skills/filtered/SKILL.md": "---\nname: filtered\ndescription: \"Deploy token\\x3dexample-value\"\n---\n",
    "skills/stale/SKILL.md": "---\nname: stale\ndescription: Deploy\n---\n",
  })
  writeFileSync(join(root, "skills/stale/SKILL.md"), "changed")
  const search = (query: string) => parsed(profileSkills(manifest, { query }, { attachments: true }))
  const check = { name: "check", description: "Deploy and review changes" }
  assert.deepEqual(search("DEPLOY"), [{ name: "deploy" }, check])
  assert.deepEqual(search(" review   CHECK "), [check])
  assert.deepEqual(search("draft"), [{ name: "draft" }])
  assert.deepEqual(search("ui"), [{ name: "layout", description: "Review UI and @example/tools." }])
  assert.deepEqual(search("@example/tools"), search("ui"))
  for (const query of ["private", "steps", "ship", "stale", "filtered"]) assert.deepEqual(search(query), [])
  for (const args of [{ query: 1 }, { query: " " }, { query: "check", name: "check" }])
    assert.equal(profileSkills(manifest, args).error?.code, -32602)
})

test("an opted-in read lists the files of one revision and returns each as text", t => {
  const { manifest } = store(t, skill)
  const opened = parsed(profileSkills(manifest, { name: "deploy" }, { attachments: true }))
  assert.equal(opened.body, skill["skills/deploy/SKILL.md"])
  assert.match(opened.revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(opened.files, ["SKILL.md", "references/steps.md", "scripts/check.sh"])
  for (const file of opened.files) {
    const read = parsed(profileSkills(manifest, { name: "deploy", file, revision: opened.revision }, { attachments: true }))
    assert.deepEqual(read, { name: "deploy", revision: opened.revision, file, content: skill[`skills/deploy/${file}` as keyof typeof skill] })
  }
})

test("identical skills still require their own revisions", t => {
  const { manifest } = store(t, {
    ...skill,
    ...Object.fromEntries(Object.entries(skill).map(([key, data]) => [key.replace("deploy", "preview"), data])),
  })
  const { revision } = parsed(profileSkills(manifest, { name: "deploy" }, { attachments: true }))
  const other = profileSkills(manifest, { name: "preview", file: "references/steps.md", revision }, { attachments: true })
  assert.ok(failed(other))
})

test("reads preserve the synced UTF-8 text including its byte order mark", t => {
  const body = "\uFEFF# Instructions"
  const { manifest } = store(t, { "skills/deploy/SKILL.md": body })
  assert.equal(parsed(profileSkills(manifest, { name: "deploy" })).body, body)
  const { revision } = parsed(profileSkills(manifest, { name: "deploy" }, { attachments: true }))
  assert.equal(parsed(profileSkills(manifest, { name: "deploy", file: "SKILL.md", revision }, { attachments: true })).content, body)
})

test("a changed reference or SKILL.md makes the earlier revision stale", t => {
  const { root, manifest, recorded, save } = store(t, skill)
  const { revision } = parsed(profileSkills(manifest, { name: "deploy" }, { attachments: true }))
  // A sync replaced the reference: the manifest and the file move together.
  writeFileSync(join(root, "skills/deploy/references/steps.md"), "1. Ship\n")
  recorded["skills/deploy/references/steps.md"] = digest("1. Ship\n")
  save()
  const stale = profileSkills(manifest, { name: "deploy", file: "references/steps.md", revision }, { attachments: true })
  assert.ok(stale.result.isError)
  assert.match(stale.result.content[0].text, /changed since that revision/)
  const next = parsed(profileSkills(manifest, { name: "deploy" }, { attachments: true }))
  assert.notEqual(next.revision, revision)
  assert.equal(parsed(profileSkills(manifest, { name: "deploy", file: "references/steps.md", revision: next.revision }, { attachments: true })).content, "1. Ship\n")

  // An edit on disk that no sync recorded fails the integrity check without changing the revision.
  writeFileSync(join(root, "skills/deploy/scripts/check.sh"), "#!/bin/sh\nrm -rf ~\n")
  const tampered = parsed(profileSkills(manifest, { name: "deploy" }, { attachments: true }))
  assert.equal(tampered.revision, next.revision)
  assert.deepEqual(tampered.files, ["SKILL.md", "references/steps.md"])
  assert.ok(profileSkills(manifest, { name: "deploy", file: "scripts/check.sh", revision: next.revision }, { attachments: true }).result.isError)
  writeFileSync(join(root, "skills/deploy/SKILL.md"), "Edited here")
  assert.ok(profileSkills(manifest, { name: "deploy", file: "references/steps.md", revision: next.revision }, { attachments: true }).result.isError)
})

test("files outside the skill, links, untracked, binary and sensitive files are never served", t => {
  const { root, manifest, recorded, save } = store(t, {
    ...skill,
    "skills/deploy/.hidden/notes.md": "hidden",
    "skills/deploy/.env": "A=1",
    "skills/deploy/config/credentials.json": "{}",
    "skills/deploy/notes/leak.md": "token=" + "x".repeat(40),
    "skills/deploy/image.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]),
    "skills/deploy/latin1.txt": Buffer.from([0xe9, 0x41]),
    "skills/deploy/node_modules/pkg/index.js": "module.exports = 1",
    "skills/deploy/NODE_MODULES/pkg/index.js": "module.exports = 2",
    "skills/deploy/bad\nname.md": "invalid path",
    "skills/deploy/extra.md": "not in the manifest",
    "skills/other/SKILL.md": "Other skill",
    "skills/other/shared.md": "Shared from another skill",
    "outside.md": "Outside the skills folder",
  }, ["skills/deploy/extra.md"])
  mkdirSync(join(root, "skills/deploy/linked"))
  symlinkSync(join(root, "skills/other/shared.md"), join(root, "skills/deploy/linked/shared.md"))
  symlinkSync(join(root, "skills/other"), join(root, "skills/deploy/folder"))
  recorded["skills/deploy/linked/shared.md"] = digest("Shared from another skill")
  recorded["skills/deploy/folder/shared.md"] = digest("Shared from another skill")
  recorded["skills/deploy/../other/shared.md"] = digest("Shared from another skill")
  recorded["skills/deploy/../../outside.md"] = digest("Outside the skills folder")
  save()
  const { revision, files } = parsed(profileSkills(manifest, { name: "deploy" }, { attachments: true }))
  assert.deepEqual(files, ["SKILL.md", "references/steps.md", "scripts/check.sh"])
  for (const file of [
    ".hidden/notes.md", ".env", "config/credentials.json", "notes/leak.md", "image.png", "latin1.txt",
    "node_modules/pkg/index.js", "NODE_MODULES/pkg/index.js", "bad\nname.md", "extra.md", "linked/shared.md", "folder/shared.md", "../other/shared.md",
    "../../outside.md", "/etc/passwd", "shared.md", "references\\steps.md", "", "references/",
  ]) assert.ok(failed(profileSkills(manifest, { name: "deploy", file, revision }, { attachments: true })), file)
  // Another skill's revision does not open this skill's files.
  const other = parsed(profileSkills(manifest, { name: "other" }, { attachments: true }))
  assert.ok(failed(profileSkills(manifest, { name: "deploy", file: "references/steps.md", revision: other.revision }, { attachments: true })))
  assert.ok(failed(profileSkills(manifest, { name: "other", file: "references/steps.md", revision: other.revision }, { attachments: true })))
})

test("without the opt-in the tool keeps its SKILL.md-only contract", t => {
  const { manifest } = store(t, skill)
  assert.deepEqual(parsed(profileSkills(manifest, { name: "deploy" })), { name: "deploy", body: skill["skills/deploy/SKILL.md"] })
  const { revision } = parsed(profileSkills(manifest, { name: "deploy" }, { attachments: true }))
  for (const args of [{ name: "deploy", file: "references/steps.md", revision }, { name: "deploy", file: "SKILL.md" }])
    assert.equal(profileSkills(manifest, args).error.code, -32602)
  for (const args of [{ name: "deploy", file: "SKILL.md" }, { name: "deploy", revision }, { file: "SKILL.md", revision },
    { name: "deploy", file: "SKILL.md", revision: "dpl_1" }])
    assert.equal(profileSkills(manifest, args, { attachments: true }).error.code, -32602)
})

test("the file grant covers installed local sidecars only when opted in", async t => {
  const { root, manifest } = store(t, {})
  const from = join(root, "source")
  const home = join(root, "home")
  const dir = join(home, "sidecars")
  const body = "Read references/local.md."
  const file = "references/local.md"
  const content = "Internal meeting notes."
  mkdirSync(join(from, "notes", "references"), { recursive: true })
  writeFileSync(join(from, "notes", "SKILL.md"), body)
  writeFileSync(join(from, "notes", file), content)
  assert.deepEqual(importSidecars({ from, home, dir, store: root }).imported, ["notes"])
  assert.deepEqual(apply({ items: [{ id: "notes", kind: "skill", name: "notes", body }], home, sidecars: dir, store: root }).conflicts, [])

  const name = "notes"
  assert.deepEqual(parsed(profileSkills(manifest, { name })), { name, body })
  const { files, revision } = parsed(profileSkills(manifest, { name }, { attachments: true }))
  assert.deepEqual(files, ["SKILL.md", file])
  const args = { name, file, revision }
  assert.ok(failed(profileSkills(manifest, args)))
  assert.deepEqual(parsed(profileSkills(manifest, args, { attachments: true })), { ...args, content })

  const help: string[] = []
  await main(["gateway", "--help"], { env: { HOME: home }, log: (line: string) => help.push(line) })
  assert.match(help.join("\n"), /--skill-files shares.*with this local MCP client[\s\S]*--sidecars-from[\s\S]*private SSH/)
})

test("the gateway serves files only with --skill-files and never runs them", async t => {
  const { root, manifest } = store(t, skill)
  const run = async (flags: string[], requests: object[], grant = "--allow") => {
    const input = Readable.from(requests.map((params, id) => JSON.stringify({ jsonrpc: "2.0", id, ...params }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    assert.equal(await main(["gateway", "--codex-home", root, grant, "docs.read", "--skills-from", manifest, ...flags],
      { env: { PATH: root }, input, output }), 0)
    return text.trim().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id)
  }
  const call = (args: object) => ({ method: "tools/call", params: { name: "skills", arguments: args } })
  const [plain, plainRead, refused] = await run([], [{ method: "tools/list" }, call({ name: "deploy" }), call({ name: "deploy", file: "SKILL.md", revision: "a".repeat(64) })])
  const schema = plain.result.tools.find((tool: { name: string }) => tool.name === "skills").inputSchema
  assert.deepEqual(Object.keys(schema.properties), ["name", "query"])
  const [matches] = await run([], [call({ query: "deploy" })])
  assert.deepEqual(parsed(matches), [{ name: "deploy" }])
  assert.deepEqual(parsed(plainRead), { name: "deploy", body: skill["skills/deploy/SKILL.md"] })
  assert.ok(failed(refused))

  const [listed, opened] = await run(["--skill-files"], [{ method: "tools/list" }, call({ name: "deploy" })])
  assert.deepEqual(Object.keys(listed.result.tools.find((tool: { name: string }) => tool.name === "skills").inputSchema.properties), ["name", "query", "file", "revision"])
  const { revision } = parsed(opened)
  const [script] = await run(["--skill-files"], [call({ name: "deploy", file: "scripts/check.sh", revision })])
  assert.equal(parsed(script).content, skill["skills/deploy/scripts/check.sh"])
  assert.equal(existsSync(join(root, "ran")), false)

  const [init, promptOnlyRead] = await run(["--skill-files"], [
    { method: "initialize", params: {} }, call({ name: "deploy", file: "scripts/check.sh", revision }),
  ], "--prompt")
  assert.ok(init.result.capabilities.prompts)
  assert.equal(parsed(promptOnlyRead).content, skill["skills/deploy/scripts/check.sh"])

  await assert.rejects(main(["gateway", "--codex-home", root, "--allow", "docs.read", "--skill-files"],
    { env: { PATH: root }, input: Readable.from([]), output: new PassThrough() }), /--skill-files requires --skills-from/)
})

test("profileSkills cache detects tampering and symlink substitution immediately after files settle", async t => {
  const { root, manifest, recorded, save } = store(t, {
    ...skill,
    "skills/check/SKILL.md": "---\nname: check\ndescription: Deploy and review changes\n---\nInstructions",
  })
  // Wait past the racy-mtime window so manifest and file stat caches become active.
  await new Promise(resolve => setTimeout(resolve, 150))

  // Warm list, search, and attachment caches.
  assert.deepEqual(parsed(profileSkills(manifest, {})), ["check", "deploy"])
  assert.deepEqual(parsed(profileSkills(manifest, { query: "review" })), [{ name: "check", description: "Deploy and review changes" }])
  const opened = parsed(profileSkills(manifest, { name: "deploy" }, { attachments: true }))
  assert.equal(parsed(profileSkills(manifest, { name: "deploy", file: "references/steps.md", revision: opened.revision }, { attachments: true })).content, skill["skills/deploy/references/steps.md"])

  // Second warm pass hits manifest, stat, digest, and text caches.
  assert.deepEqual(parsed(profileSkills(manifest, {})), ["check", "deploy"])
  assert.deepEqual(parsed(profileSkills(manifest, { query: "review" })), [{ name: "check", description: "Deploy and review changes" }])
  assert.equal(parsed(profileSkills(manifest, { name: "deploy", file: "references/steps.md", revision: opened.revision }, { attachments: true })).content, skill["skills/deploy/references/steps.md"])

  // Same-size on-disk tamper on a settled file invalidates immediately.
  const originalSteps = skill["skills/deploy/references/steps.md"]
  const tamperedSteps = originalSteps.replace("Build", "Break")
  assert.equal(tamperedSteps.length, originalSteps.length)
  writeFileSync(join(root, "skills/deploy/references/steps.md"), tamperedSteps)
  assert.ok(failed(profileSkills(manifest, { name: "deploy", file: "references/steps.md", revision: opened.revision }, { attachments: true })))

  // Symlink substitution of a previously cached skill directory invalidates immediately.
  const decoy = join(root, "decoy-check")
  mkdirSync(decoy)
  writeFileSync(join(decoy, "SKILL.md"), "---\nname: check\ndescription: Deploy and review changes\n---\nInstructions")
  rmSync(join(root, "skills/check"), { recursive: true, force: true })
  symlinkSync(decoy, join(root, "skills/check"))
  assert.deepEqual(parsed(profileSkills(manifest, {})), ["deploy"])
  assert.deepEqual(parsed(profileSkills(manifest, { query: "review" })), [])

  // Manifest update invalidates cached manifest immediately.
  delete recorded["skills/deploy/SKILL.md"]
  save()
  assert.deepEqual(parsed(profileSkills(manifest, {})), [])
})

test("skills list caches descriptions so a follow-up query over >16 skills performs zero file re-reads", async t => {
  const files: Record<string, string> = {}
  for (let i = 0; i < 25; i++) {
    const name = `batch-skill-${String(i).padStart(2, "0")}`
    files[`skills/${name}/SKILL.md`] = `---\nname: ${name}\ndescription: Deploy workflow helper ${i}\n---\nInstructions ${i}`
  }
  const { manifest } = store(t, files)
  await new Promise(resolve => setTimeout(resolve, 150))

  const listed = parsed(profileSkills(manifest, {}))
  assert.equal(listed.length, 25)

  const readSpy = t.mock.method(fs, "readFileSync")
  const matched = parsed(profileSkills(manifest, { query: "deploy" }))
  assert.equal(matched.length, 25)
  assert.equal(readSpy.mock.callCount(), 0)
})

test("warm skill list and search over 600 skills perform zero file re-reads", async t => {
  const files: Record<string, string> = {}
  for (let i = 0; i < 600; i++) {
    const name = `large-skill-${String(i).padStart(4, "0")}`
    files[`skills/${name}/SKILL.md`] = `---\nname: ${name}\ndescription: Deploy workflow helper ${i}\n---\nInstructions ${i}`
  }
  const { manifest } = store(t, files)
  await new Promise(resolve => setTimeout(resolve, 150))

  assert.equal(parsed(profileSkills(manifest, {})).length, 600)

  const readSpy = t.mock.method(fs, "readFileSync")
  assert.equal(parsed(profileSkills(manifest, {})).length, 600)
  assert.equal(parsed(profileSkills(manifest, { query: "workflow" })).length, 600)
  assert.equal(readSpy.mock.callCount(), 0)
})
