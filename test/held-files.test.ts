import assert from "node:assert/strict"
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { PassThrough } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error The CLI ships as plain .mjs without types.
import { apply } from "../cli/src/apply.mjs"
// @ts-expect-error The CLI ships as plain .mjs without types.
import { main, paths } from "../cli/src/main.mjs"
// @ts-expect-error The CLI ships as plain .mjs without types.
import { importSidecars } from "../cli/src/sidecars.mjs"

type Report = { kept: string[], conflicts: string[], waiting: { path: string, item: string, removed: boolean }[] }
type Item = { kind: string, name: string, body: string, files?: Record<string, string>, disabledAgents?: string[] }

const CHECK = "skills/notes/scripts/check.sh"
const script = (body: string, name = "guard.sh"): Item => ({ kind: "script", name, body })
const skill = (check: string, more: Partial<Item> = {}): Item =>
  ({ kind: "skill", name: "notes", body: "---\nname: notes\ndescription: Notes\n---\n", files: { "scripts/check.sh": check, "scripts/lib.sh": check }, ...more })

function computer(t: TestContext) {
  const top = mkdtempSync(join(tmpdir(), "held-"))
  t.after(() => rmSync(top, { recursive: true, force: true }))
  const home = join(top, "my home")
  const store = join(home, "data", "workspace")
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(home, path)), { recursive: true })
    writeFileSync(join(home, path), text)
  }
  const settings = (value: unknown, path = ".claude/settings.json") => write(path, JSON.stringify(value))
  return {
    home, store, write, settings,
    read: (rel: string) => readFileSync(join(store, rel), "utf8"),
    hook: (command: string, path?: string) => settings({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command }] }] } }, path),
    allow: (...rules: unknown[]) => settings({ permissions: { allow: rules } }),
    sync: (items: Item[], accept?: string[]): Report => apply({ items, store, home, accept }),
  }
}
type Computer = ReturnType<typeof computer>

/** A computer paired with a profile whose items the test changes, and the sync command as a person or a service runs it. */
function paired(t: TestContext, items: Item[]) {
  const pc = computer(t)
  const env = { EVERYPLACE_TEST_HOME: pc.home, EVERYPLACE_HOME: join(pc.home, "data") }
  const profile = { revision: 1, items, poll: (_body: { conflict?: boolean }) => {} }
  const log: string[] = []
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    profile.poll(body)
    if (!profile.revision) return Response.json({ message: "Removed" }, { status: 401 })
    return Response.json({ revision: profile.revision, ...(body.since !== profile.revision && { items: profile.items }) })
  })
  pc.settings({ server: "https://everyplace.test", workspaceId: "ws_demo", token: "test" }, paths(env).config.slice(pc.home.length + 1))
  const service = (...args: string[]) => main(["sync", ...args], { env, minIntervalMs: 5, log: (line: string) => log.push(line) })
  /** Runs sync in a terminal, where `reply` gets each question and returns the line the person types. */
  const terminal = async (reply: (question: string, input: PassThrough) => string | undefined | Promise<string | undefined>) => {
    const input = Object.assign(new PassThrough(), { isTTY: true })
    const output = { isTTY: true, write: (text: string) => {
      // The line that a closed input leaves open ends before the report.
      if (text === "\n") return log.push("(new line)")
      void Promise.resolve(reply(text, input)).then(line => line === undefined ? input.end() : input.write(line + "\n"))
      return true
    } }
    return main(["sync"], { env, input, output, log: (line: string) => log.push(line) })
  }
  return { ...pc, profile, log, service, terminal }
}

const stop = (...hooks: unknown[]) => ({ hooks: { Stop: [{ hooks }] } })

test("a synced file that a local hook or allow rule names by its full path keeps its version until it is accepted", (t) => {
  const check = "~/.claude/skills/notes/scripts/check.sh"
  const rule = `Bash(sh ${check})`
  const forms: [string, (pc: Computer) => void][] = [
    ["absolute path", pc => pc.allow(`Bash(bash ${pc.store}/${CHECK}:*)`)],
    ["quoted absolute path", pc => pc.hook(`sh "${pc.store}/${CHECK}"`)],
    ["escaped spaces", pc => pc.hook(`sh ${pc.store.replaceAll(" ", "\\ ")}/${CHECK}`)],
    ["~ through the skill link", pc => pc.allow("Bash(bash ~/.claude/skills/notes/scripts/check.sh)")],
    ["$HOME", pc => pc.hook(`bash "$HOME/.agents/skills/notes/scripts/check.sh" --fast`)],
    ["${HOME}", pc => pc.hook("${HOME}/.agents/skills/notes/scripts/check.sh;")],
    ["separate arguments", pc => pc.settings(stop({ type: "command", command: "sh", args: [join(pc.store, CHECK), "--fast"] }))],
    ["doubled and single-dot steps", pc => pc.hook("sh $HOME//.claude/skills/notes/./scripts/check.sh")],
    ["an account folder", pc => pc.hook("sh ~/.claude/skills/notes/scripts/check.sh", ".local/share/everyplace/accounts/claude/work/settings.json")],
    ["Codex hooks.json", pc => pc.hook("sh ~/.agents/skills/notes/scripts/check.sh", ".codex/hooks.json")],
    ["Codex config.toml", pc => pc.write(".codex/config.toml", `[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = 'sh "${pc.store}/${CHECK}"'\n`)],
    ["Codex notify", pc => pc.write(".codex/config.toml", `notify = ["sh", "${pc.store}/${CHECK}"]\n`)],
    // A field that an agent would not write leaves the rest of the file in use.
    ["beside hooks that are null", pc => pc.settings({ hooks: null, permissions: { allow: [rule] } })],
    ["beside a group that is null", pc => pc.settings({ hooks: { Stop: [null, {}], PreToolUse: [{ hooks: [null, { type: "command", command: `sh ${check}` }] }] } })],
    ["beside arguments that are null", pc => pc.settings(stop({ type: "command", command: "true", args: null }, { type: "command", command: `sh ${check}` }))],
    ["beside allow rules that are not a list", pc => pc.settings({ ...stop({ type: "command", command: `sh ${check}` }), permissions: { allow: "all" } })],
    ["beside an allow rule that is not text", pc => pc.allow({ toString: 1 }, null, rule)],
    ["after a byte order mark", pc => pc.write(".claude/settings.json", "\uFEFF" + JSON.stringify({ permissions: { allow: [rule] } }))],
  ]
  for (const [form, name] of forms) {
    const pc = computer(t)
    name(pc)
    // There is no earlier version to keep the first time.
    assert.deepEqual(pc.sync([skill("one\n")]).waiting, [], form)
    const next = [skill("two\n"), script("new\n")]
    const { waiting } = pc.sync(next)
    assert.deepEqual(waiting.map(file => [file.path, file.item, file.removed]), [[join(pc.store, CHECK), "skills/notes", false]], form)
    assert.equal(pc.read(CHECK), "one\n", form)
    assert.equal(pc.read("skills/notes/scripts/lib.sh"), "one\n", `${form}: a skill is kept whole`)
    assert.equal(pc.read("scripts/guard.sh"), "new\n", `${form}: the rest still syncs`)
    assert.ok(existsSync(join(pc.home, ".claude/skills/notes/SKILL.md")), form)
    assert.deepEqual(pc.sync(next, ["skills/notes"]).waiting, [], form)
    assert.equal(pc.read(CHECK), "two\n", form)
    assert.deepEqual(pc.sync(next).waiting, [], form)
  }
  // HOME may end with a slash.
  const pc = computer(t)
  const sync = (body: string): Report => apply({ items: [skill(body)], store: pc.store, home: pc.home + "/" })
  sync("one\n")
  pc.allow(rule)
  assert.equal(sync("two\n").waiting.length, 1)
  assert.equal(pc.read(CHECK), "one\n")
})

test("a hook can name the resolved path through a linked data directory", (t) => {
  const pc = computer(t)
  const data = join(pc.home, "actual")
  mkdirSync(data, { recursive: true })
  symlinkSync(data, join(pc.home, "data"), "junction")
  pc.sync([script("one")])
  pc.hook(`sh "${fs.realpathSync(join(pc.store, "scripts/guard.sh"))}"`)
  assert.equal(pc.sync([script("two")]).waiting.length, 1)
  assert.equal(pc.read("scripts/guard.sh"), "one")
})

test("a settings read error does not release a held script", (t) => {
  const pc = computer(t)
  pc.sync([script("one")])
  pc.hook(`sh "${pc.store}/scripts/guard.sh"`)
  const { readFileSync } = fs
  const read = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
    if (args[0] === join(pc.home, ".claude/settings.json")) throw Object.assign(new Error("read failed"), { code: "EIO" })
    return readFileSync(...args)
  })
  syncBuiltinESMExports()
  try { assert.throws(() => pc.sync([script("two")]), /read failed/) } finally {
    read.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(pc.read("scripts/guard.sh"), "one")
})

test("a file that no local hook or allow rule names by its full path syncs without a question", (t) => {
  const check = `~/.claude/skills/notes/scripts/check.sh`
  const forms: [string, (pc: Computer) => void][] = [
    ["no settings", () => {}],
    ["settings that do not parse", pc => pc.write(".claude/settings.json", `{ "hooks": "sh ${check}" `)],
    ["settings with other shapes", pc => pc.settings({ hooks: [null, "x"], permissions: [] })],
    ["broad rules", pc => pc.allow("Bash(*)", "Bash", "Bash(bash *)", "Bash(bash ~/*)", "Bash(sh ~/.claude/skills/*)", "Bash(sh ~/.claude/skills/notes/*)", `Bash(sh ${pc.store}/scripts/*)`)],
    ["reading", pc => pc.allow(`Read(${check})`, `LS(${check})`, `Edit(${check})`, `NotebookEdit(${check})`)],
    ["deny and ask", pc => pc.settings({ permissions: { deny: [`Bash(sh ${check} [a])`], ask: [`Bash(sh ${check})`], additionalDirectories: ["~/.claude/skills/notes"] } })],
    ["hooks turned off", pc => pc.settings({ disableAllHooks: true, hooks: { Stop: [{ hooks: [{ type: "command", command: `sh ${check}` }] }] } })],
    ["a hook that is a prompt", pc => pc.settings({ hooks: { Stop: [{ hooks: [{ type: "prompt", prompt: `Look at ${check}` }] }] } })],
    ["a Codex comment, folder and skill turned off", pc => pc.write(".codex/config.toml", `# sh ${check}\nsandbox_workspace_write = { writable_roots = ["${pc.store}/skills/notes"] }\n[[skills.config]]\npath = "${check}"\nenabled = false\n`)],
    ["another agent", pc => pc.settings({ context: { includeDirectories: [check] } }, ".gemini/settings.json")],
    ["a longer name", pc => pc.hook(`sh ${check}.old; sh ${check}-2; sh ${check}~; sh /mnt${pc.store}/${CHECK}`)],
    ["another file of the same skill", pc => pc.hook("sh ~/.claude/skills/notes/scripts/other.sh")],
    ["its name in a script that a hook runs", (pc) => {
      pc.write("mine.sh", "# like guard.sh and check.sh\n")
      pc.hook("sh ~/mine.sh")
    }],
  ]
  for (const [form, name] of forms) {
    const pc = computer(t)
    pc.sync([skill("one\n"), script("one\n")])
    name(pc)
    assert.deepEqual(pc.sync([skill("two\n"), script("two\n")]).waiting, [], form)
    assert.equal(pc.read(CHECK), "two\n", form)
    assert.equal(pc.read("scripts/guard.sh"), "two\n", form)
  }
  // Agents read a SKILL.md, and a text a hook prints is not a script.
  const pc = computer(t)
  pc.sync([skill("one\n")])
  pc.hook("cat ~/.claude/skills/notes/SKILL.md")
  assert.deepEqual(pc.sync([skill("one\n", { body: "---\nname: notes\ndescription: More\n---\n" })]).waiting, [])
  assert.match(pc.read("skills/notes/SKILL.md"), /More/)
})

test("a skill that is turned off for an agent does not change before it comes back", (t) => {
  for (const disabledAgents of [["claude"], ["claude", "codex"]]) {
    const pc = computer(t)
    pc.sync([skill("one\n")])
    pc.allow("Bash(sh ~/.claude/skills/notes/scripts/check.sh)")
    assert.deepEqual(pc.sync([skill("one\n", { disabledAgents })]).waiting, [])
    assert.ok(!existsSync(join(pc.home, ".claude/skills/notes")))
    pc.sync([skill("two\n", { disabledAgents })])
    assert.equal(pc.sync([skill("two\n")]).waiting.length, 1)
    assert.equal(readFileSync(join(pc.home, ".claude/skills/notes/scripts/check.sh"), "utf8"), "one\n")
  }
})

test("a file the person edited is reported as their edit, not as a question", (t) => {
  const pc = computer(t)
  pc.sync([skill("one\n"), script("one\n")])
  pc.settings({ permissions: { allow: [`Bash(sh ${pc.store}/scripts/guard.sh)`, "Bash(sh ~/.claude/skills/notes/scripts/check.sh)"] } })
  for (const rel of [CHECK, "scripts/guard.sh"]) writeFileSync(join(pc.store, rel), "mine\n")
  for (const items of [[skill("two\n"), script("two\n")], []]) {
    const report = pc.sync(items)
    assert.deepEqual(report.waiting, [])
    assert.deepEqual(report.kept.sort(), ["scripts/guard.sh", CHECK].map(rel => join(pc.store, rel)))
  }
})

test("a named file stays when the profile removes it, so another version cannot take its place", (t) => {
  const pc = computer(t)
  pc.sync([skill("one\n"), script("one\n")])
  pc.settings({ permissions: { allow: [`Bash(sh ${pc.store}/scripts/guard.sh)`, `Bash(sh ${pc.store}/${CHECK})`] } })
  assert.deepEqual(pc.sync([]).waiting.map(file => [file.item, file.removed]), [["scripts/guard.sh", true], ["skills/notes", true]])
  assert.equal(pc.sync([skill("two\n"), script("two\n")]).waiting.length, 2)
  assert.ok(!existsSync(join(pc.home, ".claude/skills/notes")), "a folder without a SKILL.md is not linked")
  assert.equal(pc.read("scripts/guard.sh"), "one\n")
  assert.equal(pc.read(CHECK), "one\n")
  assert.deepEqual(pc.sync([], ["skills/notes", "scripts/guard.sh"]).waiting, [])
  assert.ok(!existsSync(join(pc.store, "scripts/guard.sh")))
  assert.ok(!existsSync(join(pc.store, "skills/notes")))
  // A skill that loses its files is a change of the skill.
  pc.sync([skill("one\n")])
  assert.equal(pc.sync([skill("", { files: undefined })]).waiting.length, 1)
  assert.equal(pc.read(CHECK), "one\n")
})

test("approval follows the imported files shown in the terminal even at the same profile revision", async (t) => {
  const published = skill("published\n")
  const pc = paired(t, [published])
  const from = join(pc.home, "import")
  const dir = join(pc.home, "data/sidecars")
  pc.write("import/notes/SKILL.md", published.body)
  const refresh = (body: string) => {
    pc.write("import/notes/scripts/check.sh", body)
    pc.write("import/notes/scripts/lib.sh", body)
    assert.deepEqual(importSidecars({ from, home: pc.home, store: pc.store, dir, refresh: true }).imported, ["notes"])
  }
  refresh("local\n")
  assert.equal(await pc.service(), 0)
  pc.hook("sh ~/.claude/skills/notes/scripts/check.sh && sh ~/.claude/skills/notes/scripts/lib.sh")
  Object.assign(pc.profile, { revision: 2, items: [skill("", { files: undefined })] })
  const questions: string[] = []
  assert.equal(await pc.terminal(question => {
    questions.push(question)
    refresh("refreshed\n")
    return "yes"
  }), 2)
  assert.equal(pc.read(CHECK), "published\n")
  assert.equal(questions.length, 1)
  for (const file of ["check.sh", "lib.sh"]) assert.ok(questions[0]!.includes(join(dir, "notes/scripts", file)))
  assert.equal(await pc.terminal(() => "yes"), 0)
  assert.equal(pc.read(CHECK), "refreshed\n")
})

test("a named file of an imported skill keeps its recorded permissions when the profile removes it", { skip: process.platform === "win32" }, (t) => {
  const pc = computer(t)
  const from = join(pc.home, "import")
  const sidecars = join(pc.home, "sidecars")
  const item = skill("", { files: undefined })
  pc.write("import/notes/SKILL.md", item.body)
  pc.write("import/notes/scripts/check.sh", "one\n")
  chmodSync(join(from, "notes/scripts/check.sh"), 0o755)
  assert.deepEqual(importSidecars({ from, home: pc.home, store: pc.store, dir: sidecars }).imported, ["notes"])
  const sync = (items: Item[]): Report => apply({ items, store: pc.store, home: pc.home, sidecars })
  sync([item])
  pc.allow("Bash(sh ~/.claude/skills/notes/scripts/check.sh)")
  assert.equal(sync([]).waiting.length, 1)
  // Later syncs still see new permissions as an edit.
  chmodSync(join(pc.store, CHECK), 0o644)
  const report = sync([])
  assert.deepEqual([report.waiting, report.kept], [[], [join(pc.store, CHECK)]])
})

test("an update reads the installed script once", (t) => {
  const pc = computer(t)
  for (const body of ["one\n", "two\n", "longer\n"]) {
    let reads = 0
    const { readFileSync } = fs
    const read = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
      if (args[0] === join(pc.store, "scripts/guard.sh")) reads++
      return readFileSync(...args)
    })
    syncBuiltinESMExports()
    try { pc.sync([script(body)]) } finally {
      read.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(pc.read("scripts/guard.sh"), body)
    assert.equal(reads, body === "one\n" ? 0 : 1)
  }
})

test("accepting a script keeps an unrelated local edit in the conflict report", async (t) => {
  const pc = paired(t, [script("one"), script("old", "other.sh")])
  assert.equal(await pc.service(), 0)
  pc.write("data/workspace/scripts/other.sh", "edited")
  pc.hook(`sh "${pc.store}/scripts/guard.sh"`)
  Object.assign(pc.profile, { revision: 2, items: [script("two")] })
  assert.equal(await pc.terminal(() => "yes"), 2)
  assert.equal(pc.read("scripts/guard.sh"), "two")
  assert.equal(pc.read("scripts/other.sh"), "edited")
})

test("a terminal asks, and a yes takes the version that sync fetched while other syncs go on", async (t) => {
  const pc = paired(t, [script("one\n"), script("one\n", "late.sh")])
  pc.settings({ permissions: { allow: ["guard.sh", "late.sh"].map(name => `Bash(sh ${pc.store}/scripts/${name})`) } })
  assert.equal(await pc.terminal(() => assert.fail("nothing waits")), 0)
  Object.assign(pc.profile, { revision: 2, items: [script("two\n"), script("two\n", "late.sh")] })

  const asked: string[] = []
  assert.equal(await pc.terminal(question => (asked.push(question), "")), 2)
  assert.deepEqual(asked, ["guard.sh", "late.sh"].map(name => `Read the new version of ${name} at https://everyplace.test/scripts?workspace=ws_demo. Take it? [y/N] `))
  assert.ok(pc.log.some(line => line.startsWith("kept scripts/guard.sh as it was: ")))
  assert.equal(await pc.terminal(() => undefined), 2, "closing the terminal is a no")
  assert.equal(pc.log.at(-1), "(new line)")
  assert.equal(pc.read("scripts/guard.sh"), "one\n")

  // The same profile applied by another process does not wait for the person.
  assert.equal(await pc.terminal(async (question) => {
    assert.equal(await pc.service(), 2)
    return question.includes("guard.sh") ? "y" : "n"
  }), 2)
  assert.equal(pc.read("scripts/guard.sh"), "two\n")
  assert.equal(pc.read("scripts/late.sh"), "one\n")

  // The page shows the newest version, so a yes does not take an older one, also when only the profile knows.
  Object.assign(pc.profile, { revision: 3, items: [script("hidden\n")] })
  assert.equal(await pc.terminal(() => {
    Object.assign(pc.profile, { revision: 4, items: [script("shown\n")] })
    return "yes"
  }), 2)
  assert.equal(pc.read("scripts/guard.sh"), "two\n")
  assert.match(pc.log.at(-1)!, /^The profile changed while you were reading/)

  // The same when another sync took the newest version first.
  Object.assign(pc.profile, { revision: 5, items: [script("three\n")] })
  assert.equal(await pc.terminal(async () => {
    Object.assign(pc.profile, { revision: 6, items: [script("four\n"), script("four\n", "new.sh")] })
    assert.equal(await pc.service(), 2)
    return "yes"
  }), 2)
  assert.equal(pc.read("scripts/guard.sh"), "two\n")
  assert.equal(pc.read("scripts/new.sh"), "four\n")
  assert.match(pc.log.at(-1)!, /^The profile changed while you were reading/)
  assert.equal(await pc.terminal(() => "yes"), 0)
  assert.equal(pc.read("scripts/guard.sh"), "four\n")
})

test("the background sync keeps the file, reports it, and follows once the hook is gone", async (t) => {
  for (const file of [".claude/settings.json", "dotfiles/settings.json"]) await t.test(file, async (t) => {
    const pc = paired(t, [script("one\n")])
    pc.hook(`sh "${pc.store}/scripts/guard.sh"`, file)
    if (file.startsWith("dotfiles")) {
      mkdirSync(join(pc.home, ".claude"), { recursive: true })
      symlinkSync(join(pc.home, file), join(pc.home, ".claude/settings.json"))
    }
    assert.equal(await pc.service(), 0)
    Object.assign(pc.profile, { revision: 2, items: [script("two\n")] })
    assert.equal(await pc.service(), 2)
    assert.match(pc.log.at(-1)!, /run everyplace sync in a terminal/)

    let polls = 0
    const seen: [string, boolean | undefined][] = []
    pc.profile.poll = ({ conflict }) => {
      seen.push([pc.read("scripts/guard.sh"), conflict])
      // The settings get time to settle, so the next poll sees a saved answer and not a fresh one.
      if (++polls === 30) pc.settings({}, file)
      if (polls === 34) pc.profile.revision = 0
    }
    assert.equal(await pc.service("--watch", "--interval", "0.005"), 1)
    const before = seen.slice(0, 30)
    assert.ok(before.every(([text]) => text === "one\n"))
    assert.ok(before.some(([, conflict]) => conflict))
    assert.ok(before.slice(-10).every(([, conflict]) => conflict === undefined), "a file that waits is not applied again at each poll")
    assert.equal(pc.read("scripts/guard.sh"), "two\n")
  })
})
