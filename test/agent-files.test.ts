import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { parse } from "valibot"
// @ts-expect-error plain JavaScript package
import { apply } from "../cli/src/apply.mjs"
// @ts-expect-error plain JavaScript package
import { agentFiles } from "../cli/src/agent-files.mjs"
import { AgentFilesBody } from "../server/utils/everyplace-schemas.ts"

const instruction = (body: string) => ({ kind: "instruction", name: "AGENTS.md", body })

/** A home with Claude Code and Codex set up, and no other agent. */
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "agent-files-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, ".claude"))
  mkdirSync(join(home, ".codex"))
  const store = join(home, ".everyplace")
  const claude = join(home, ".claude", "CLAUDE.md")
  const codex = join(home, ".codex", "AGENTS.md")
  return { home, claude, codex, sync: (body: string) => apply({ home, store, items: body ? [instruction(body)] : [] }) }
}

test("apply writes the workspace instructions into each installed agent's global file and keeps the user's text", (t) => {
  const { home, claude, codex, sync } = setup(t)
  writeFileSync(claude, "# Mine\n\nAlways answer in Spanish.\n")

  const first = sync("Run tests with fj.")
  assert.deepEqual(first.conflicts, [])
  assert.equal(readFileSync(claude, "utf8"), "# Mine\n\nAlways answer in Spanish.\n\n<!-- everyplace:begin (edit in Everyplace; text outside this block is yours) -->\nRun tests with fj.\n<!-- everyplace:end -->\n")
  assert.match(readFileSync(codex, "utf8"), /^<!-- everyplace:begin[^\n]*-->\nRun tests with fj\.\n<!-- everyplace:end -->\n$/)
  assert.equal(existsSync(join(home, ".gemini")), false, "an agent that isn't installed gets no folder")

  writeFileSync(claude, readFileSync(claude, "utf8") + "\nA line I added after the block.\n")
  sync("Run tests with fj --light.")
  assert.match(readFileSync(claude, "utf8"), /Spanish\.\n\n<!-- everyplace:begin[^\n]*-->\nRun tests with fj --light\.\n<!-- everyplace:end -->\n\nA line I added/)

  sync("")
  assert.equal(readFileSync(claude, "utf8"), "# Mine\n\nAlways answer in Spanish.\n\n\nA line I added after the block.\n")
  assert.equal(existsSync(codex), false, "a file that held only the block goes with it")
})

test("apply keeps a block the user edited, and a link, and reports both as kept", (t) => {
  const { home, claude, codex, sync } = setup(t)
  sync("One.")
  writeFileSync(codex, readFileSync(codex, "utf8").replace("One.", "One, my way."))
  const elsewhere = join(home, "dotfiles-CLAUDE.md")
  writeFileSync(elsewhere, "Mine.\n")
  rmSync(claude)
  symlinkSync(elsewhere, claude)

  const report = sync("Two.")
  assert.deepEqual(report.kept.sort(), [claude, codex].sort(), "kept files make the sync a conflict")
  assert.match(readFileSync(codex, "utf8"), /One, my way\./)
  assert.equal(readFileSync(elsewhere, "utf8"), "Mine.\n")
})

test("agentFiles reports sizes by default and text only when shared, without secrets", (t) => {
  const { home, claude, sync } = setup(t)
  writeFileSync(claude, "# Mine\n")
  sync("Run tests with fj.")
  const memory = join(home, ".claude", "projects", home.replace(/[^A-Za-z0-9]/g, "-") + "-app", "memory")
  mkdirSync(memory, { recursive: true })
  writeFileSync(join(memory, "MEMORY.md"), "- [Deploys](deploys.md)\n")
  writeFileSync(join(memory, "deploys.md"), "Deploy with token ghp_" + "a".repeat(36) + "\n")

  const metadata = agentFiles({ home, env: {} })
  assert.deepEqual(metadata.map((entry: { agent: string }) => entry.agent), ["claude-code", "codex"])
  const [claudeCode, codexEntry] = metadata
  assert.deepEqual(claudeCode.instructions, { path: "~/.claude/CLAUDE.md", exists: true, bytes: readFileSync(claude).length, lines: 5, everyplace: true })
  assert.deepEqual(claudeCode.memory, { path: "~/.claude/projects/*/memory", inInstructions: undefined, folders: 1, files: 2, bytes: claudeCode.memory.bytes })
  assert.equal(codexEntry.memory.folders, 0)
  assert.doesNotMatch(JSON.stringify(metadata), /Mine|app|Deploys/)
  parse(AgentFilesBody, JSON.parse(JSON.stringify(metadata)))

  const shared = agentFiles({ home, env: {}, share: true })
  assert.equal(shared[0].instructions.text, readFileSync(claude, "utf8"))
  assert.deepEqual(shared[0].memory.indexes, [{ project: "~/app", file: "MEMORY.md", text: "- [Deploys](deploys.md)\n", truncated: undefined }])

  writeFileSync(claude, "export GITHUB_TOKEN=ghp_" + "b".repeat(36) + "\n")
  const withheld = agentFiles({ home, env: {}, share: true })[0].instructions
  assert.equal(withheld.withheld, true)
  assert.equal(withheld.text, undefined)
  parse(AgentFilesBody, JSON.parse(JSON.stringify(agentFiles({ home, env: {}, share: true }))))
})
