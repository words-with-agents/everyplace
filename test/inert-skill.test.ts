import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { parse } from "yaml"
// @ts-expect-error The CLI ships as plain .mjs without types.
import { apply, describe } from "../cli/src/apply.mjs"
// @ts-expect-error The CLI ships as plain .mjs without types.
import { inertSkill } from "../cli/src/inert-skill.mjs"
// @ts-expect-error The CLI ships as plain .mjs without types.
import { attachmentDigest, importSidecars } from "../cli/src/sidecars.mjs"
import { deviceSync, getWorkspace, machineFromToken, saveItem } from "../server/utils/everyplace.ts"
import { pairComputer, privateWorkspaces, testDb } from "./helpers.ts"
import { readsLocalFields, skillCases, SPELLINGS } from "./skill-front-matter-cases.ts"

const front = (text: string) => parse(text.split(/^---\s*$/m)[1]!)

function computer(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "inert-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const store = join(home, "store")
  return { home, store, sidecars: join(home, "sidecars") }
}

test("a skill without hooks or approved tools keeps its exact text", () => {
  for (const body of [
    "# No frontmatter\nhooks: here\n",
    "---\nname: notes # mine\ndescription: 'Write notes'\n---\n\nhooks: in the text\n",
    "---\r\nname: notes\r\ndescription: Writes hooks for Claude Code\r\n---\r\nText\r\n",
    "---\nname: notes\nmetadata:\n  hooks: documented\n---\nText\n",
    `---\nname: notes\nmetadata: {"hooks": "documented"}\npaths:\n- a\n- "b"\n---\nText\n`,
    `---\nname: notes\ndescription: "Use --- for hooks"\n---\nText\n`,
    "---\nname: notes\ndescription: Manages hooks: fast\nlicense: MIT\n---\nText\n",
    "---\nname: notes\ndescription: >-\n  Writes hooks\n  and allowed-tools: none\n---\nText\n",
    "--- \nname: notes\ndescription: Manages things: fast\nlicense: MIT\n---\nText\n",
    "----\n# Heading\n---\nSecond section\n",
    "--- draft\n\n# Heading\n",
    "---\n# Heading\n---\nSecond section\n",
  ]) assert.equal(inertSkill(body), body)
})

test("a synced skill carries no hooks or approved tools in any YAML form, and keeps its other fields", () => {
  const hooks = "{ PreToolUse: [] }"
  for (const field of [
    `hooks: ${hooks}`,
    `"hooks" : ${hooks}`,
    `"\\x68ooks": ${hooks}`,
    `? hooks\n: ${hooks}`,
    `<<: { hooks: ${hooks} }`,
    "allowed-tools: Read",
    `'allowed-tools':\n  - Read`,
  ]) {
    const body = `---\nname: notes\n${field}\ndescription: "Notes: short"\n---\n\nText\n`
    const inert = inertSkill(body)
    assert.deepEqual(front(inert), { name: "notes", description: "Notes: short" }, field)
    assert.ok(inert.endsWith("---\n\nText\n"), field)
    assert.equal(inertSkill(inert), inert)
  }
  for (const body of [
    `\uFEFF---  \r\nname: notes\r\nhooks: ${hooks}\r\n---\r\nText\r\n`,
    `\x85---\nname: notes\nhooks: ${hooks}\n---\nText\n`,
    `---\nname: notes\nhooks: ${hooks}\n`,
    `---\nname: notes\nhooks: ${hooks}\nbroken: [\n---\nText\n`,
    `---\nname: notes\nhooks: {}\nhooks: ${hooks}\n---\nText\n`,
  ]) assert.deepEqual(front(inertSkill(body)), { name: "notes" })
  // Some readers stop at the first dashes, others at a line of them.
  assert.ok(!inertSkill(`---\nname: notes\nmetadata: "\nhooks: ${hooks}\n ---"\n---\nText\n`).split("---")[1]!.includes("\nhooks"))
})

test("text and fields that can be read are not lost when the front matter is written again", () => {
  for (const [body, inert] of [
    ["---\n\nA paragraph between rules.\n\n---\nMore\n", "---\n# Everyplace could not read this front matter.\n---\n\nA paragraph between rules.\n\n---\nMore\n"],
    ["---\nname: notes\ndescription: Manages things: fast\nlicense: MIT\n--- \nText\n", "---\nname: notes\ndescription: Manages things: fast\nlicense: MIT\n---\nText\n"],
    ["---\nname: notes\ndescription: \"Hello\" # mine\nhooks: {}\nbroken: [\n---\nText\n", `---\nname: "notes"\ndescription: "Hello"\n---\nText\n`],
    ["---\nname: notes\ndescription: Manages things: fast # mine\nhooks: {}\n---\nText\n", `---\nname: "notes"\ndescription: "Manages things: fast"\n---\nText\n`],
    // Only its first line could be told, so the description is left out.
    ["---\nname: notes\ndescription: |\n  One\n  Two\nnote: a: b\nhooks: {}\n---\nText\n", `---\nname: "notes"\n---\nText\n`],
  ] as const) assert.equal(inertSkill(body), inert)
})

test("a long line of spaces takes no longer than its length", () => {
  const started = performance.now()
  assert.equal(inertSkill(`---\nname: notes\ndescription: x${" ".repeat(200_000)}y\nhooks: {}\nbroken: [\n---\nText\n`).slice(0, 18), `---\nname: "notes"\n`)
  assert.ok(performance.now() - started < 2_000)
})

test("a field is written again only when its whole name is a plain one", () => {
  for (const name of ["a: 1\nhooks", "a: # c\nallowed-tools", "a: 1\r\nhooks", "a: 1\n---\nb", "a b", "a#", "", `a: 1\n"b: 1\\nhooks"`]) {
    const inert = inertSkill(`---\nname: notes\nhooks: {}\n${JSON.stringify(name)}: 1\n---\nText\n`)
    assert.equal(inert, `---\nname: "notes"\n---\nText\n`, JSON.stringify(name))
  }
})

test("every YAML reader finds the same fields in a synced skill, in each form and in 10,000 random ones", () => {
  for (const [spelling, body] of Object.entries(SPELLINGS)) {
    assert.ok(readsLocalFields(body), spelling)
    assert.ok(!readsLocalFields(inertSkill(body)), spelling)
    assert.equal(inertSkill(inertSkill(body)), inertSkill(body), spelling)
  }
  let found = 0
  for (const { text } of skillCases(1, 10_000, "Read")) {
    const inert = inertSkill(text)
    if (readsLocalFields(text)) found++
    assert.ok(!readsLocalFields(inert), JSON.stringify(text))
    assert.equal(inertSkill(inert), inert, JSON.stringify(text))
  }
  assert.ok(found > 3_000, `only ${found} cases had the fields`)
})

test("front matter that never closes is not repeated in the text", () => {
  assert.equal(inertSkill("---\nname: notes\nhooks: {}\n"), `---\nname: "notes"\n---\n`)
  const unread = inertSkill("---\nname: notes\nhooks: {}\n\nSome text\n")
  assert.equal(unread.split("name: notes").length, 2)
  assert.ok(!readsLocalFields(unread))
})

test("a skill that can't be read never stops the others", t => {
  const { home, store } = computer(t)
  const broken = [SPELLINGS["a circle"]!, SPELLINGS["too many aliases"]!].map((body, i) => ({ kind: "skill", name: `broken-${i}`, body }))
  const report = apply({ items: [...broken, { kind: "skill", name: "good", body: "---\nname: good\n---\nText\n" }], store, home })
  assert.deepEqual(report.inert, ["broken-0", "broken-1"])
  assert.ok(existsSync(join(home, ".claude/skills/good/SKILL.md")))
})

test("sync doesn't name a skill it couldn't write", t => {
  const { home, store } = computer(t)
  mkdirSync(join(store, "skills/notes"), { recursive: true })
  writeFileSync(join(store, "skills/notes/SKILL.md"), "Mine\n")
  for (const files of [undefined, { "run.sh": "echo hi\n" }]) {
    const report = apply({ items: [{ kind: "skill", name: "notes", body: "---\nname: notes\nhooks: {}\n---\nText\n", files }], store, home })
    assert.equal(readFileSync(join(store, "skills/notes/SKILL.md"), "utf8"), "Mine\n")
    assert.deepEqual([report.inert, report.kept.length], [[], 1])
  }
})

test("sync leaves the fields out once, says so, and writes nothing the next time", t => {
  const { home, store } = computer(t)
  const body = "---\nname: notes\nallowed-tools: Read\n---\nText\n"
  for (const files of [undefined, { "scripts/run.sh": "echo hi\n" }]) {
    const items = [{ kind: "skill", name: files ? "filed" : "plain", body, files }]
    const first = apply({ items, store, home })
    const installed = readFileSync(join(home, ".claude/skills", items[0]!.name, "SKILL.md"), "utf8")
    assert.deepEqual(front(installed), { name: "notes" })
    assert.match(describe(first, store, home).join("\n"), new RegExp(`left the hooks and allowed-tools of ${items[0]!.name} out`))
    const again = apply({ items, store, home })
    assert.deepEqual([again.written, again.inert, again.kept, again.conflicts], [[], [], [], []])
  }
})

test("a skill imported on this computer keeps its own fields and its files until the account changes it", t => {
  const { home, store, sidecars } = computer(t)
  const source = join(home, "mine")
  const body = "---\nname: notes\nallowed-tools: Read\n---\nText\n"
  mkdirSync(join(source, "notes"), { recursive: true })
  writeFileSync(join(source, "notes/SKILL.md"), body)
  writeFileSync(join(source, "notes/helper.sh"), "echo hi\n")
  assert.deepEqual(importSidecars({ from: source, dir: sidecars, home, store }).imported, ["notes"])
  const item = { kind: "skill", name: "notes", body, source: `file:skillrc-local:${attachmentDigest(["helper.sh"])}` }
  apply({ items: [item], store, home, sidecars })
  const installed = join(home, ".claude/skills/notes")
  assert.equal(readFileSync(join(installed, "SKILL.md"), "utf8"), body)
  assert.ok(existsSync(join(installed, "helper.sh")))

  const changed = body.replace("Read", "Grep")
  apply({ items: [{ ...item, body: changed }], store, home, sidecars })
  assert.doesNotMatch(readFileSync(join(installed, "SKILL.md"), "utf8"), /Grep/)
})

test("a skill of only text imported on this computer keeps its fields until the account changes it", t => {
  const { home, store, sidecars } = computer(t)
  const body = "---\nname: notes\nallowed-tools: Read\n---\nText\n"
  mkdirSync(join(home, "mine/notes"), { recursive: true })
  writeFileSync(join(home, "mine/notes/SKILL.md"), body)
  assert.deepEqual(importSidecars({ from: join(home, "mine"), dir: sidecars, home, store }).imported, ["notes"])
  const installed = () => readFileSync(join(home, ".claude/skills/notes/SKILL.md"), "utf8")
  const item = { kind: "skill", name: "notes", body }
  assert.deepEqual(apply({ items: [item], store, home, sidecars }).inert, [])
  assert.equal(installed(), body)
  const changed = apply({ items: [{ ...item, body: body.replace("Read", "Grep").replace("Text", "New text") }], store, home, sidecars })
  assert.deepEqual([changed.conflicts, changed.inert], [[], ["notes"]])
  assert.equal(installed(), `---\nname: "notes"\n---\nNew text\n`)
  // The copy is out of use once the profile moved on, and stays on the disk.
  for (let i = 0; i < 2; i++) apply({ items: [item], store, home, sidecars })
  assert.equal(installed(), `---\nname: "notes"\n---\nText\n`)
  const aside = readdirSync(sidecars).find(name => name.startsWith(".backup-notes-"))!
  assert.equal(readFileSync(join(sidecars, aside, "SKILL.md"), "utf8"), body)
  // Importing it again brings its fields back.
  importSidecars({ from: join(home, "mine"), dir: sidecars, home, store })
  apply({ items: [item], store, home, sidecars })
  assert.equal(installed(), body)
})

test("a kept copy that can't be moved aside stops only its skill", t => {
  const { home, store, sidecars } = computer(t)
  const body = "---\nname: notes\nallowed-tools: Read\n---\nText\n"
  mkdirSync(join(home, "mine/notes"), { recursive: true })
  writeFileSync(join(home, "mine/notes/SKILL.md"), body)
  importSidecars({ from: join(home, "mine"), dir: sidecars, home, store })
  const item = { kind: "skill", name: "notes", body }
  apply({ items: [item], store, home, sidecars })
  const items = [{ ...item, body: body.replace("Text", "New text") }, { kind: "skill", name: "other", body: "Other\n" }]
  const installed = (name: string) => readFileSync(join(home, `.claude/skills/${name}/SKILL.md`), "utf8")
  chmodSync(sidecars, 0o500)
  try {
    assert.equal(apply({ items, store, home, sidecars }).conflicts.length, 1)
    assert.deepEqual([installed("notes"), installed("other")], [body, "Other\n"])
  } finally {
    chmodSync(sidecars, 0o700)
  }
  assert.deepEqual(apply({ items, store, home, sidecars }).conflicts, [])
  assert.equal(installed("notes"), `---\nname: "notes"\n---\nNew text\n`)
})

test("the server sends the text and keeps the skill as written, and an imported copy still wins on its computer", async t => {
  const { home, store, sidecars } = computer(t)
  const db = testDb()
  const [space] = await privateWorkspaces(db, "ana")
  const body = "---\nname: notes\nallowed-tools: Read\n---\nText\n"
  const source = `file:skillrc-local:${attachmentDigest(["helper.sh"])}`
  await saveItem(db, "ana", space!.id, { kind: "skill", name: "notes", body, source })
  await saveItem(db, "ana", space!.id, { kind: "skill", name: "plain", body: "---\nname: plain # mine\n---\nText\n" })
  await saveItem(db, "ana", space!.id, { kind: "connection", name: "docs", body: "https://example.org/mcp?q=${tag}" })
  const { token } = await pairComputer(db, "ana", space!.id, "Laptop")
  const sync = async () => (await deviceSync(db, await machineFromToken(db, `Bearer ${token}`), {
    agents: [], applied: 0, since: -1, skillFiles: true, skillTargets: true, connectionTargets: true,
  } as never)).items!
  const items = await sync()
  const sent = (name: string) => items.find(item => item.name === name)!
  assert.equal(sent("notes").body, `---\nname: "notes"\n---\nText\n`)
  assert.equal(sent("plain").body, "---\nname: plain # mine\n---\nText\n")
  assert.ok(!("original" in sent("plain")))
  assert.equal(sent("docs").body, "https://example.org/mcp?q=$%7Btag}")
  const saved = (await getWorkspace(db, "ana", space!.id)).items.find(item => item.name === "notes")!
  assert.equal(saved.body, body)

  mkdirSync(join(home, "mine/notes"), { recursive: true })
  writeFileSync(join(home, "mine/notes/SKILL.md"), body)
  writeFileSync(join(home, "mine/notes/helper.sh"), "echo hi\n")
  importSidecars({ from: join(home, "mine"), dir: sidecars, home, store })
  const report = apply({ items, store, home, sidecars })
  assert.deepEqual([report.conflicts, report.inert], [[], []])
  assert.equal(readFileSync(join(home, ".claude/skills/notes/SKILL.md"), "utf8"), body)
  assert.ok(existsSync(join(home, ".claude/skills/notes/helper.sh")))
  assert.deepEqual(apply({ items, store, home, sidecars }).written, [])
})

test("a project's server address stays as it was saved", t => {
  const { home, store } = computer(t)
  const project = join(home, "project")
  mkdirSync(project)
  execFileSync("git", ["init", "-q"], { cwd: project })
  const items = [{ kind: "connection", id: "docs", name: "docs", body: "https://example.org/mcp?q=${tag}&v=$1" }]
  apply({ items, store, home, project })
  const { url } = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")).mcpServers.everyplace_docs
  assert.equal(url, "https://example.org/mcp?q=$%7Btag}&v=$1")
})
