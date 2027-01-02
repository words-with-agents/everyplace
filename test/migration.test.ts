import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
import { parseDocument } from "yaml"
import { executorImport } from "../app/utils/executor-import.ts"
// @ts-expect-error plain JavaScript package
import { hasDuplicateJsonKeys } from "../cli/src/files.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { doctorMcp, parseSkillFrontmatter } from "../cli/src/migrate.mjs"

const SECRETS = [
  "sk-live-0123456789abcdefghijklmn", "sk-SECRETVALUE0123456789", "acct-7f3a9c", "tok-SECRET-123456",
  "LITERALSECRET123", "codexsecret999", "ACCOUNT-UUID-1", "me@example.com", "get-token-helper", "ENV-FILE-SECRET",
]
const skill = (name: string, text = "Do the task.") => `---\nname: ${name}\ndescription: ${name} for tests\n---\n${text}\n`

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

test("Doctor counts Codex MCP registrations regardless of TOML notation", (context) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-doctor-"))
  context.after(() => rmSync(home, { recursive: true, force: true }))
  const config = join(home, ".codex", "config.toml")
  assert.deepEqual(doctorMcp(home).codex, { configured: 0, executor: 0 })
  for (const toml of [
    '[mcp_servers.tool]\ncommand = "executor"',
    'mcp_servers.tool.command = "executor"',
    'mcp_servers = { tool = { command = "executor" } }',
  ]) {
    write(config, toml)
    assert.deepEqual(doctorMcp(home).codex, { configured: 1, executor: 1 }, toml)
  }
  write(config, "mcp_servers = {")
  assert.equal(doctorMcp(home).codex, null)

  const profile = join(home, "codex-profile")
  write(join(profile, "config.toml"), '[mcp_servers.tool]\ncommand = "executor"')
  assert.deepEqual(doctorMcp(home, { CODEX_HOME: profile }).codex, { configured: 1, executor: 1 })
})

/** A home directory with hand-made, fleetrc-managed and Everyplace-managed skills and authenticated MCP config. */
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-migrate-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const claude = join(home, ".claude", "skills")
  const agents = join(home, ".agents", "skills")
  write(join(claude, "plain-notes", "SKILL.md"), skill("plain-notes"))
  write(join(agents, "plain-notes", "SKILL.md"), skill("plain-notes"))
  write(join(claude, "with-script", "SKILL.md"), skill("with-script", "Run scripts/run.sh."))
  write(join(claude, "with-script", "scripts", "run.sh"), "echo hi\n")
  write(join(claude, "leaky", "SKILL.md"), skill("leaky", `Use api_key = ${SECRETS[0]} when calling.`))
  write(join(claude, "envy", "SKILL.md"), skill("envy"))
  write(join(claude, "envy", ".env"), `TOKEN=${SECRETS[9]}\n`)
  write(join(claude, "split", "SKILL.md"), skill("split", "Claude copy."))
  write(join(agents, "split", "SKILL.md"), skill("split", "Agents copy."))
  write(join(claude, "untitled", "SKILL.md"), "Just text, no frontmatter.\n")
  write(join(home, "elsewhere", "linked-out", "SKILL.md"), skill("linked-out"))
  symlinkSync(join(home, "elsewhere", "linked-out"), join(claude, "linked-out"))

  // fleetrc keeps its store and state under XDG state and records its links beside them.
  const state = join(home, ".local", "state", "fleetrc")
  const teamReview = join(state, "store", "team", "skills", "team-review")
  const merged = join(state, "store", "team", "skills", "merged-one")
  write(join(teamReview, "SKILL.md"), skill("team-review"))
  write(join(merged, "SKILL.md"), skill("merged-one", "<<<<<<< local\nmine\n=======\ntheirs\n>>>>>>> upstream"))
  symlinkSync(teamReview, join(claude, "team-review"))
  symlinkSync(merged, join(claude, "merged-one"))
  write(join(claude, ".fleetrc-manifest.json"), JSON.stringify({
    version: 1,
    links: { "team-review": { target: teamReview, kind: "symlink", source: "team" }, "merged-one": { target: merged, kind: "symlink", source: "team" } },
  }))
  const now = "2026-12-01T00:00:00.000Z"
  write(join(state, "state.json"), JSON.stringify({
    version: 1,
    sources: { team: { kind: "git", skills: {}, pending: {} } },
    skills: {
      "team-review": { source: "team", dir: teamReview, addedAt: now, changedAt: now },
      "merged-one": { source: "team", dir: merged, addedAt: now, changedAt: now },
    },
    conflicts: { "merged-one": { dir: merged, files: ["SKILL.md"] } },
  }))

  // Everyplace's own sync.
  const store = join(home, ".local", "share", "everyplace", "workspace")
  write(join(store, "skills", "synced", "SKILL.md"), skill("synced"))
  symlinkSync(join(store, "skills", "synced"), join(claude, "synced"))
  write(join(store, ".everyplace-manifest.json"), JSON.stringify({ files: {}, links: { [join(claude, "synced")]: join(store, "skills", "synced") } }))

  write(join(home, ".claude.json"), JSON.stringify({
    oauthAccount: { accountUuid: SECRETS[6], emailAddress: SECRETS[7] },
    mcpServers: {
      linear: { type: "http", url: "https://mcp.linear.app/mcp" },
      executor: { type: "http", url: `https://mcp.executor.sh/mcp?connection=${SECRETS[2]}`, headers: { Authorization: `Bearer ${SECRETS[1]}` } },
      helper: { type: "http", url: "https://api.example.com/mcp", headersHelper: `/opt/bin/${SECRETS[8]}` },
      local: { command: "npx", args: ["-y", "some-server"], env: { API_TOKEN: SECRETS[3] } },
    },
    projects: {
      [join(home, "repo")]: { mcpServers: { github: { type: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer ${GITHUB_TOKEN}" } } } },
    },
  }, null, 2))
  write(join(home, ".codex", "config.toml"), [
    'model = "gpt-5"',
    "",
    "[mcp_servers.linear]",
    'url = "https://mcp.linear.app/mcp"',
    "",
    "[mcp_servers.stripe]",
    'url = "https://mcp.stripe.com"',
    'bearer_token_env_var = "STRIPE_KEY"',
    "",
    '[mcp_servers."raw-headers"]',
    'url = "https://x.example/mcp"',
    `http_headers = { "X-Api-Key" = "${SECRETS[4]}" }`,
    "",
    'http_headers_helper = "/bin/get-token-helper"',
    "[mcp_servers.tool]",
    'command = "node"',
    'args = ["server.js"]',
    "",
    "[mcp_servers.tool.env]",
    `SECRET_TOKEN = "${SECRETS[5]}"`,
    "",
  ].join("\n"))
  return { home, env: { EVERYPLACE_TEST_HOME: home, PATH: "" } }
}

/** Every file's hash and every link's target under `dir`, to prove a run changed nothing. */
function snapshot(dir: string, into: Record<string, string> = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) into[path] = "-> " + readlinkSync(path)
    else if (entry.isDirectory()) snapshot(path, into)
    else into[path] = createHash("sha256").update(readFileSync(path)).digest("hex") + " " + (statSync(path).mode & 0o777)
  }
  return into
}

async function run(env: Record<string, string>, ...args: string[]) {
  const lines: string[] = []
  const code = await main(args, { env, log: (line: string) => lines.push(line) })
  return { code, text: lines.join("\n") }
}

const leaks = (text: string) => SECRETS.filter(secret => text.includes(secret))

test("migrate inventories skills, sidecars, conflicts and MCP auth without changing or leaking anything", async (t) => {
  const { home, env } = fixture(t)
  const before = snapshot(home)
  const { code, text } = await run(env, "migrate", "--json")
  assert.equal(code, 0)
  assert.deepEqual(leaks(text), [])
  const report = JSON.parse(text)
  const skills = Object.fromEntries(report.skills.map((s: any) => [s.name, s]))

  assert.deepEqual(skills["plain-notes"].problems, [])
  assert.equal(skills["plain-notes"].locations.length, 2)
  assert.deepEqual(skills["linked-out"].problems, [])
  assert.deepEqual(skills["team-review"].problems, [])
  assert.deepEqual(skills["team-review"].manager, { program: "fleetrc", source: "team" })
  assert.equal(skills.synced.manager.program, "everyplace")
  assert.match(skills.synced.problems.join(), /already synced by Everyplace/)
  assert.deepEqual(skills["with-script"].sidecars, ["scripts/run.sh"])
  assert.match(skills["with-script"].problems.join(), /sidecar/)
  assert.deepEqual(skills.envy.sensitive, [".env"])
  assert.match(skills.leaky.problems.join(), /secret/)
  assert.match(skills.split.problems.join(), /differs/)
  assert.match(skills["merged-one"].problems.join(), /conflict/)
  assert.match(skills.untitled.problems.join(), /frontmatter/)

  const servers = Object.fromEntries(report.mcp.map((s: any) => [`${s.agent}:${s.name}`, s]))
  assert.equal(Object.keys(servers).length, 9)
  assert.deepEqual(servers["claude-code:linear"].auth, [])
  assert.equal(servers["claude-code:linear"].host, "mcp.linear.app")
  assert.ok(servers["claude-code:executor"].auth.includes("literal header Authorization"))
  assert.ok(servers["claude-code:executor"].auth.includes("URL query"))
  assert.ok(servers["claude-code:executor"].auth.includes("Executor connection"))
  assert.ok(servers["claude-code:helper"].auth.includes("header helper"))
  assert.equal(servers["claude-code:helper"].portable, false)
  assert.ok(servers["claude-code:local"].auth.includes("literal env API_TOKEN"))
  assert.equal(servers["claude-code:github"].scope, "~/repo")
  assert.deepEqual(servers["claude-code:github"].auth, ["header Authorization from GITHUB_TOKEN"])
  assert.equal(servers["claude-code:github"].portable, true)
  assert.deepEqual(servers["codex:stripe"].auth, ["header Authorization from STRIPE_KEY"])
  assert.equal(servers["codex:stripe"].portable, true)
  assert.ok(servers["codex:raw-headers"].auth.includes("literal header X-Api-Key"))
  assert.ok(servers["codex:raw-headers"].auth.includes("header helper"))
  assert.ok(servers["codex:tool"].auth.includes("literal env SECRET_TOKEN"))

  const human = await run(env, "migrate")
  assert.equal(human.code, 0)
  assert.deepEqual(leaks(human.text), [])
  assert.match(human.text, /plain-notes/)
  assert.deepEqual(snapshot(home), before)
})

test("migrate writes an import-compatible bundle of only the selected plain skills", async (t) => {
  const { home, env } = fixture(t)
  const out = join(home, "out", "skills.json")
  const before = snapshot(home)
  const { code, text } = await run(env, "migrate", "--skill", "plain-notes", "--skill", "team-review", "--skill", "linked-out", "--out", out)
  assert.equal(code, 0, text)
  const bundle = readFileSync(out, "utf8")
  assert.deepEqual(leaks(bundle), [])
  assert.equal(statSync(out).mode & 0o777, 0o600)
  assert.ok(JSON.parse(bundle).every((row: object) => !Object.hasOwn(row, "profile")))
  const rows = executorImport(JSON.parse(bundle))
  assert.deepEqual(rows.map(row => [row.kind, row.name]), [["skill", "plain-notes"], ["skill", "team-review"], ["skill", "linked-out"]])
  assert.equal(rows[0]!.body, skill("plain-notes"))
  const after = snapshot(home)
  delete after[out]
  assert.deepEqual(after, before)
  assert.ok(lstatSync(join(home, ".claude", "skills", "team-review")).isSymbolicLink())

  // Never overwrites a file.
  await assert.rejects(run(env, "migrate", "--skill", "plain-notes", "--out", out), /exists/)
})

test("migrate refuses skills with secrets, sidecars or conflicts and writes nothing", async (t) => {
  const { home, env } = fixture(t)
  for (const name of ["leaky", "envy", "with-script", "split", "merged-one", "synced", "missing"]) {
    const out = join(home, `${name}.json`)
    await assert.rejects(run(env, "migrate", "--skill", name, "--out", out), new RegExp(name))
    assert.ok(!existsSync(out))
  }
  await assert.rejects(run(env, "migrate", "--skill", "plain-notes"), /--out/)
})

test("migrate refuses ambiguous selections, private skills, linked files and oversized import files", async (t) => {
  const { home, env } = fixture(t)
  const out = join(home, "skills.json")
  const dir = join(home, ".agents", "skills")
  write(join(dir, "private-notes", "SKILL.md"), skill("private-notes", "<!-- private -->"))
  write(join(dir, "account", "SKILL.md"), skill("account", "acc_12345678-abcd-1234-efab-123456789012"))
  mkdirSync(join(dir, "linked-file"))
  write(join(home, "outside"), skill("linked-file"))
  symlinkSync(join(home, "outside"), join(dir, "linked-file", "SKILL.md"))
  for (const name of ["private-notes", "account", "linked-file"]) {
    await assert.rejects(run(env, "migrate", "--skill", name, "--out", out), new RegExp(name))
  }
  await assert.rejects(run(env, "migrate", "--all", "--skill", "plain-notes", "--out", out), /--all/)
  const args = []
  for (let i = 0; i < 5; i++) {
    const name = "large-" + i
    write(join(dir, name, "SKILL.md"), skill(name, "ñ".repeat(110000)))
    args.push("--skill", name)
  }
  await assert.rejects(run(env, "migrate", ...args, "--out", out), /1 MiB/)
  assert.equal(existsSync(out), false)
})

test("one malformed skill leaves nested metadata, quotes and multiline descriptions intact", async (t) => {
  const { home, env } = fixture(t)
  const dir = join(home, ".agents", "skills")
  const body = `---
name: notes
description: >
  Review a teammate's "draft".
metadata:
  category: review
---
Read the draft.
`
  write(join(dir, "notes", "SKILL.md"), body)
  write(join(dir, "broken", "SKILL.md"), "---\nname: broken\ndescription: [unfinished\n---\n")
  const out = join(home, "skills.json")
  await run(env, "migrate", "--skill", "notes", "--out", out)
  assert.equal(JSON.parse(readFileSync(out, "utf8"))[0].body, body)
  await assert.rejects(run(env, "migrate", "--skill", "broken", "--out", out), /frontmatter/)
})

test("a named skill can mark its local files as required without exporting any of them", async t => {
  const { home, env } = fixture(t)
  const out = join(home, "skills.json")
  await run(env, "migrate", "--skill", "with-script", "--with-sidecars", "--out", out)
  const json = readFileSync(out, "utf8")
  const [row] = executorImport(JSON.parse(json))
  assert.ok(row && "localFiles" in row && typeof row.localFiles === "string")
  assert.equal(row.localFiles, createHash("sha256").update(JSON.stringify(["scripts/run.sh"])).digest("hex"))
  assert.doesNotMatch(json, /echo hi/)
  await assert.rejects(run(env, "migrate", "--all", "--with-sidecars", "--out", out), /--skill/)
  await assert.rejects(run(env, "migrate", "--skill", "envy", "--with-sidecars", "--out", out), /secret/)
})

test("migrate fingerprints the package files but leaves installed dependencies local", async t => {
  const { home, env } = fixture(t)
  const scripts = join(home, ".claude/skills/with-script/scripts")
  const modules = join(scripts, "node_modules")
  const bundle = async (name: string) => {
    const out = join(home, name)
    await run(env, "migrate", "--skill", "with-script", "--with-sidecars", "--out", out)
    return readFileSync(out, "utf8")
  }
  write(join(scripts, "package.json"), "{}")
  write(join(scripts, "package-lock.json"), "{}")
  const clean = await bundle("clean.json")
  write(join(modules, "dep/index.js"), "local")
  symlinkSync("dep/index.js", join(modules, "tool"))
  assert.equal(await bundle("installed.json"), clean)
  rmSync(join(scripts, "package.json"))
  await assert.rejects(bundle("no-project.json"), /cannot be imported/)
  symlinkSync("package-lock.json", join(scripts, "package.json"))
  await assert.rejects(bundle("linked-package.json"), /cannot be imported/)
  rmSync(join(scripts, "package.json"))
  write(join(scripts, "package.json"), "{}")
  rmSync(modules, { recursive: true })
  symlinkSync(home, modules)
  await assert.rejects(bundle("linked-modules.json"), /cannot be imported/)
})

test("migration refuses attachments the local importer cannot copy", async t => {
  const { home, env } = fixture(t)
  const dir = join(home, ".claude", "skills", "with-script")
  symlinkSync(join(dir, "scripts", "run.sh"), join(dir, "helper.sh"))
  const out = join(home, "links.json")
  await assert.rejects(run(env, "migrate", "--skill", "with-script", "--with-sidecars", "--out", out), /cannot be imported/)
  assert.ok(!existsSync(out))
})

test("migrate --all bundles only ready skills assigned to the selected profile", async t => {
  const { home, env } = fixture(t)
  const profiles = join(home, "profiles.json")
  write(profiles, JSON.stringify({ Work: ["team-review", "leaky"], Travel: ["plain-notes"] }))
  for (const [profile, expected] of [["Work", "team-review"], ["Travel", "plain-notes"]] as const) {
    const out = join(home, profile + ".json")
    const { text } = await run(env, "migrate", "--profiles", profiles, "--profile", profile, "--all", "--out", out)
    assert.match(text, /Choose the destination profile in Everyplace/)
    const bundle = JSON.parse(readFileSync(out, "utf8"))
    assert.equal(bundle[0].profile, profile)
    const rows = executorImport(bundle, "", profile)
    assert.deepEqual(rows.map(row => row.name), [expected])
  }
})

test("migrate accepts a profile JSON file with a BOM and carriage-return whitespace", async t => {
  const { home, env } = fixture(t)
  const profiles = join(home, "profiles.json")
  write(profiles, '\uFEFF{\r"Work"\r:\r["team-review"]\r}')
  const { text } = await run(env, "migrate", "--profiles", profiles, "--profile", "Work", "--json")
  assert.equal(JSON.parse(text).profile, "Work")
})

test("migrate explains exclusions and refuses a mixed bundle even with local files enabled", async t => {
  const { home, env } = fixture(t)
  const profiles = join(home, "profiles.json")
  write(profiles, JSON.stringify({ Personal: ["plain-notes"], Work: ["with-script"] }))
  const args = ["migrate", "--profile", "Personal", "--profiles", profiles]
  const { text } = await run(env, ...args, "--json")
  const report = JSON.parse(text)
  assert.equal(report.profile, "Personal")
  assert.deepEqual(leaks(text), [])
  assert.match((await run(env, ...args)).text, /ready skills for the Executor profile Personal/)

  const out = join(home, "skills.json")
  for (const [name, reason] of [["with-script", /assigned to another Executor profile/], ["linked-out", /not assigned to an Executor profile/]] as const) {
    const row = report.skills.find((skill: { name: string }) => skill.name === name)
    assert.match(row.problems.join(), reason)
    await assert.rejects(run(env, ...args, "--skill", "plain-notes", "--skill", name, "--with-sidecars", "--out", out), reason)
    assert.ok(!existsSync(out))
  }
  await run(env, "migrate", "--profiles", profiles, "--profile", "Work", "--skill", "with-script", "--with-sidecars", "--out", out)
  const [row] = JSON.parse(readFileSync(out, "utf8"))
  assert.equal(row.name, "with-script")
  assert.equal(typeof row.localFiles, "string")
  assert.equal(row.profile, "Work")
})

test("migrate rejects partial, repeated or ambiguous profile selections before writing", async t => {
  const { home, env } = fixture(t)
  const out = join(home, "skills.json")
  const profiles = join(home, "profiles.json")
  const args = ["migrate", "--all", "--out", out]
  const both = ["--profiles", profiles, "--profile", "Work"]
  await assert.rejects(run(env, "sync", ...both), /only to everyplace migrate/)
  for (const flags of [["--profile", "Work"], ["--profiles", profiles], [...both, "--profile", "Personal"], [...both, "--profiles", profiles]]) {
    await assert.rejects(run(env, ...args, ...flags), /together, once each/)
  }
  await assert.rejects(run(env, ...args, ...both), /--profiles/)
  for (const data of [
    '{"Work": ["plain-notes"], "Personal": ["plain-notes"]}',
    '{"Work": ["team-review", "team-review"]}', '{"Work": [], "Work": ["team-review"]}',
    '{"Work": [], "W\\u006frk": ["team-review"]}',
    '{"Work": ["team-review"], 10: ["team-review"], "10": ["plain-notes"]}',
    '{"Work": ["team-review"],}',
    '{"Personal": ["plain-notes"]}', '{"Work": "team-review"}', '{"Work": ["../plain-notes"]}', '{',
  ]) {
    write(profiles, data)
    await assert.rejects(run(env, ...args, ...both), /--profiles/)
    assert.ok(!existsSync(out))
  }
})

test("an old manager's manifest cannot offer an adopted skill for import again", async (t) => {
  const { home, env } = fixture(t)
  const file = join(home, ".claude", "skills", ".fleetrc-manifest.json")
  const old = JSON.parse(readFileSync(file, "utf8"))
  old.links.synced = { ...old.links["team-review"] }
  write(file, JSON.stringify(old))
  const { text } = await run(env, "migrate", "--json")
  const adopted = JSON.parse(text).skills.find((s: { name: string }) => s.name === "synced")
  assert.equal(adopted.manager.program, "everyplace")
  assert.ok(adopted.problems.includes("already synced by Everyplace"))

  const path = join(home, ".claude", "skills", "synced")
  rmSync(path)
  write(join(path, "SKILL.md"), skill("synced", "My replacement"))
  const local = await run(env, "migrate", "--json")
  const replacement = JSON.parse(local.text).skills.find((s: { name: string }) => s.name === "synced")
  assert.ok(!replacement.problems.includes("already synced by Everyplace"))
})

test("triage detects legacy consumers without printing config values or changing files", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-triage-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home }
  write(join(home, ".config", "everyplace", "teleproxy.env"), [
    'TELEPROXY_UPSTREAM_URL="http://127.0.0.1:18317"',
    "TELEPROXY_MESSAGES_PORT=18317",
    `TELEPROXY_CLIENT_TOKEN=${SECRETS[4]}`,
  ].join("\n"))
  const settings = join(home, ".claude", "settings.json")
  const original = JSON.stringify({
    env: { ANTHROPIC_BASE_URL: "http://localhost:18317", ANTHROPIC_AUTH_TOKEN: SECRETS[1] },
    hooks: { SessionStart: [{ hooks: [{ command: "fleetrc sync" }] }] },
  })
  write(settings, original)
  write(join(home, ".codex", "config.toml"), [
    'model_provider = "studio"',
    'model_providers.studio.base_url = "http://127.0.0.1:8319/v1"',
    'model_providers.studio.model_catalog_url = "http://localhost:8317/v1/models"',
    `mcp_servers.private.command = "/home/${SECRETS[7]}/executor"`,
  ].join("\n"))
  const lines: string[] = []
  assert.equal(await main(["triage", "--json"], { env, log: (s: string) => lines.push(s) }), 2)
  const report = JSON.parse(lines.join("\n"))
  assert.equal(report.routes.codex, "loopback-8319")
  assert.equal(report.routes.claude, "loopback-18317")
  assert.equal(report.routes.catalog, "loopback-8317")
  assert.equal(report.routes.service, "loopback-18317")
  assert.equal(report.mcp.codex.executor, 1)
  for (const id of ["codex-catalog", "claude-gateway", "fleetrc", "messages", "executor"])
    assert.ok(report.review.some((item: { id: string }) => item.id === id), id)
  for (const value of [...SECRETS, home, "http://", "studio"]) assert.ok(!lines.join("").includes(value))
  assert.equal(readFileSync(settings, "utf8"), original)
  assert.deepEqual(readdirSync(home).sort(), [".claude", ".codex", ".config"])
})

test("triage keeps working on unreadable input and never prints parser errors", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-triage-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, TELEPROXY_UPSTREAM_URL: "http://localhost:8317", EVERYPLACE_POOL_KEY_FILE: "private" }
  write(join(home, ".claude", "settings.json"), `{ "${SECRETS[1]}":`)
  write(join(home, ".codex", "config.toml"), `model_provider = "${SECRETS[2]}`)
  write(join(home, ".codex", "hooks.json"), '{"hooks":{"SessionStart":[{"hooks":[{"command":"fleetrc sync"}]}]}}')
  const lines: string[] = []
  assert.equal(await main(["triage"], { env, log: (s: string) => lines.push(s) }), 2)
  const text = lines.join("\n")
  for (const id of ["codex-config", "claude-settings", "fleetrc", "quota", "upstream"]) assert.ok(text.includes(`[${id}]`))
  for (const value of [...SECRETS, home, "http://"]) assert.ok(!text.includes(value))
})

test("triage follows the selected Codex profile and keeps the guide available offline", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-triage-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, TELEPROXY_POOL_DIR: join(home, "pool") }
  write(join(home, ".codex", "config.toml"), [
    'model_provider = "old"', 'profile = "active"', 'profiles.active.model_provider = "new"',
    'model_providers.old.base_url = "http://localhost:8317/v1"',
    'model_providers.new.base_url = "http://localhost:8319/v1"',
    'model_providers.new.model_catalog_url = "http://localhost:8319/v1/models"',
  ].join("\n"))
  const lines: string[] = []
  const run = (...args: string[]) => main(["triage", ...args], { env, log: (s: string) => lines.push(s) })
  assert.equal(await run("--json"), 0)
  assert.deepEqual(JSON.parse(lines.pop()!).routes, { claude: "default", codex: "loopback-8319", catalog: "loopback-8319", upstream: "default", service: "default" })
  assert.equal(await run("--guide"), 0)
  assert.match(lines.pop()!, /everyplace triage --json/)
  await assert.rejects(run("--json", "--guide"), /everyplace triage/)
  await assert.rejects(run("--apply"), /Unknown option/)
  assert.equal(existsSync(env.TELEPROXY_POOL_DIR), false)
})

test("Doctor counts Executor only in the selected Claude account", (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-doctor-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profile = join(home, "profile")
  write(join(profile, ".claude.json"), JSON.stringify({ mcpServers: { tool: { command: "executor" } } }))
  assert.deepEqual(doctorMcp(home, { CLAUDE_CONFIG_DIR: profile }).claude, { configured: 1, executor: 1 })
  assert.deepEqual(doctorMcp(home).claude, { configured: 0, executor: 0 })
})

for (const source of ["shell", "service"]) {
  test(`triage flags a Codex standby in the ${source} even with a new primary`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "everyplace-triage-"))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const settings = {
      TELEPROXY_UPSTREAM_URL: "http://localhost:8319",
      TELEPROXY_CODEX_FALLBACK_PORT: "18317",
      TELEPROXY_CODEX_FALLBACK_KEY_FILE: join(home, SECRETS[0]),
    }
    const env = { EVERYPLACE_TEST_HOME: home }
    if (source === "shell") Object.assign(env, settings)
    else write(join(home, ".config", "everyplace", "teleproxy.env"), Object.entries(settings).map(([key, value]) => key + "=" + value).join("\n"))
    const lines: string[] = []
    assert.equal(await main(["triage", "--json"], { env, log: (s: string) => lines.push(s) }), 2)
    assert.equal(JSON.parse(lines[0]).review[0].id, "codex-fallback")
    assert.ok(!lines[0].includes(SECRETS[0]))
  })
}

test("migrate deduplicates symlinked skill directory analysis while keeping per-folder name checks", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-migrate-dedup-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const target = join(home, "shared-skills", "shared-one")
  write(join(target, "SKILL.md"), skill("shared-one"))
  write(join(target, "scripts", "helper.sh"), "echo ok\n")
  for (const dir of [join(home, ".claude", "skills"), join(home, ".agents", "skills"), join(home, ".codex", "skills")]) {
    mkdirSync(dir, { recursive: true })
    symlinkSync(target, join(dir, "shared-one"))
  }
  // An alias symlink pointing to the same real directory with a mismatched folder name must still flag name mismatch.
  symlinkSync(target, join(home, ".claude", "skills", "wrong-alias"))
  const { code, text } = await run({ EVERYPLACE_TEST_HOME: home, PATH: "" }, "migrate", "--json")
  assert.equal(code, 0)
  const report = JSON.parse(text)
  const shared = report.skills.find((s: { name: string }) => s.name === "shared-one")
  const alias = report.skills.find((s: { name: string }) => s.name === "wrong-alias")
  assert.equal(shared.locations.length, 3)
  assert.deepEqual(shared.sidecars, ["scripts/helper.sh"])
  assert.ok(!shared.problems.some((p: string) => p.includes("frontmatter name")))
  assert.ok(alias.problems.some((p: string) => p.includes("frontmatter name")))
})

test("parseSkillFrontmatter fast path matches yaml.parseDocument across plain, complex and malformed YAML", () => {
  const ref = (front: string | undefined) => {
    const doc = parseDocument(front ?? "")
    const description = doc.get("description")
    if (doc.errors.length || typeof description !== "string" || !description.trim()) {
      return { valid: false, name: undefined }
    }
    return { valid: true, name: doc.get("name") }
  }
  const cases: Array<string | undefined> = [
    undefined,
    "",
    "name: plain-skill\ndescription: A plain single-line description",
    "name: crlf-skill\r\ndescription: Works with CRLF and URLs https://example.test/a/b\r\nlicense: MIT\r\nversion: 1",
    "name: extra-blank\n\ndescription: With blank line and unicode ñandú — ok   ",
    "name: \"quoted-name\"\ndescription: 'Single quoted description'",
    "name: apostrophe\ndescription: Review a user's draft",
    "name: block-folded\ndescription: >\n  Folded multiline\n  description text",
    "name: block-literal\ndescription: |\n  Literal multiline\n  description text",
    "name: with-comment\ndescription: Useful skill # trailing comment",
    "# leading comment\nname: comment-top\ndescription: Valid skill",
    "name: flow-seq\ndescription: [not, a, string]",
    "name: flow-map\ndescription: { a: b }",
    "name: nested\ndescription: Valid\nmetadata:\n  category: review",
    "name: dup\nname: dup-2\ndescription: Duplicate key must error",
    "name: bool-desc\ndescription: true",
    "name: null-desc\ndescription: null",
    "name: tilde-desc\ndescription: ~",
    "name: num-desc\ndescription: 42",
    "name: 123\ndescription: Numeric name",
    "name: colon-space\ndescription: Bad: nested mapping",
    "name: broken\ndescription: [unfinished",
    "description: Missing name is still valid frontmatter",
    "name: whitespace-desc\ndescription:    ",
    "name: control\ndescription: has\x00null",
  ]
  for (const front of cases) {
    assert.deepEqual(parseSkillFrontmatter(front), ref(front), `mismatch for: ${JSON.stringify(front)}`)
  }
})

test("hasDuplicateJsonKeys matches yaml.parseDocument JSON duplicate-key detection across tricky RFC 8259 cases", () => {
  const ref = (text: string) => parseDocument(text.replace(/\r\n?/g, "\n"), { schema: "json", logLevel: "silent" }).errors.length > 0
  const deepValid = '{"a":'.repeat(200) + "1" + "}".repeat(200)
  const deepDup = '{"a":'.repeat(200) + '{"k":1,"k":2}' + "}".repeat(200)
  const cases = [
    "{}",
    "[]",
    '["a","a"]',
    '"plain"',
    "123",
    "null",
    '{"a":1,"b":2}',
    '{"a":1,"a":2}',
    '{"a":1,"b":2,"a":3}',
    '{"a":1,"\\u0061":2}',
    '{"Work":[],"W\\u006frk":[]}',
    '{"\\u0041":1,"A":2}',
    '{"😀":1,"\\ud83d\\ude00":2}',
    '{"\\uD83D\\uDE00":1,"\\ud83d\\ude00":2}',
    '{"😀":1,"😁":2}',
    '{"__proto__":1}',
    '{"__proto__":1,"__proto__":2}',
    '{"__proto__":1,"\\u005f_proto__":2}',
    '{"constructor":1,"toString":2,"hasOwnProperty":3}',
    '{"constructor":1,"constructor":2}',
    '{"a\\"b":1,"a\\"b":2}',
    '{"a\\\\":1,"a\\\\":2}',
    '{"a\\\\\\"b":1,"a\\\\\\"b":2}',
    '{"a\\\\u0061":1,"a":2}',
    '{"a\\/b":1,"a/b":2}',
    '{"\\n":1,"\\u000a":2}',
    '{"\\t":1,"\\u0009":2}',
    '{"":1,"":2}',
    '{"":1," ":2}',
    '{"a":"{\\"x\\":1,\\"x\\":2}","b":2}',
    '{"a":{"a":1},"b":[{"a":1},{"a":2}]}',
    '{"a":[1,{"b":{"c":1,"c":2}}]}',
    '{"a":{"b":1},"a":2}',
    '{\r\n\t"a"\r:\r1\r,\r"b"\r:\r[1,{"k":1,"k":2}]\r}',
    deepValid,
    deepDup,
  ]
  for (const text of cases) {
    assert.doesNotThrow(() => JSON.parse(text), `fixture must be valid JSON: ${text}`)
    assert.equal(hasDuplicateJsonKeys(text), ref(text), `mismatch for: ${text}`)
  }
})

test("one malformed Claude MCP entry is reported and the other servers are still listed", async (t) => {
  const { home, env } = fixture(t)
  const file = join(home, ".claude.json")
  const config = JSON.parse(readFileSync(file, "utf8"))
  const inventory = async () => {
    const { code, text } = await run(env, "migrate", "--json")
    assert.equal(code, 0)
    return JSON.parse(text)
  }
  const expected = await inventory()
  assert.deepEqual(doctorMcp(home).claude, { configured: 4, executor: 1 })
  for (const scope of [config, config.projects[join(home, "repo")]]) {
    for (const bad of [null, 42, "text", [], { type: { toString: null }, url: "https://example.com/mcp" }, { env: { TOKEN: { toString: null } } }]) {
      scope.mcpServers.bad = bad
      writeFileSync(file, JSON.stringify(config))
      const report = await inventory()
      assert.deepEqual(report.mcp, expected.mcp)
      assert.deepEqual(report.problems, [...expected.problems, "~/.claude.json has an invalid MCP server"])
      const { code, text } = await run(env, "migrate")
      assert.equal(code, 0)
      assert.match(text, /claude-code user linear/)
      assert.match(text, /has an invalid MCP server/)
      // The doctor counts only the user's servers, and a count it cannot trust is unknown.
      assert.deepEqual(doctorMcp(home).claude, scope === config ? null : { configured: 4, executor: 1 })
    }
    delete scope.mcpServers.bad
  }
})
