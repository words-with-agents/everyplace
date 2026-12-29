import assert from "node:assert/strict"
import { test } from "node:test"
import { runBlocker, runSettings } from "../shared/computer-runs.ts"

const computer = (name: string, runs?: object, skillsOnly = false) => ({ id: name, name, skillsOnly, setup: { runs } }) as Parameters<typeof runBlocker>[0][number]
const ready = computer("Ready", { on: true, agents: { claude: false, codex: true } })
const out = computer("Out", { on: true, agents: { claude: false } })
const bare = computer("Bare", { on: true, agents: {} })
const off = computer("Off", { on: false, agents: {} })
const old = computer("Old")
const skills = computer("Skills", undefined, true)

test("the form says what is missing before a run can start, for the computer closest to ready", () => {
  assert.equal(runBlocker([off, out, ready], "", true), undefined)
  assert.match(runBlocker([old, off, bare, out], "", true)!.text, /^The agent on Out is signed out/)
  assert.match(runBlocker([old, off, bare], "", true)!.text, /^Bare has no agent/)
  assert.equal(runBlocker([ready, off], "Off", true)!.command, "everyplace webhooks enable")
  assert.match(runBlocker([skills], "", true)!.text, /only sync skills/)
})

test("an older CLI is only a problem for a run that leaves something to the computer", () => {
  assert.match(runBlocker([old], "", true)!.text, /^Old needs the latest/)
  assert.equal(runBlocker([old], "", false), undefined)
})

test("a run without settings reads as words, not as empty separators", () => {
  assert.equal(runSettings({ provider: "", model: "", project: "" }), "Default agent · No project")
  assert.equal(runSettings({ provider: "codex", model: "gpt-6.3", project: "site" }), "codex · gpt-6.3 · site")
})

test("the selected provider needs its own signed-in agent or T3", () => {
  assert.match(runBlocker([], "", true)!.text, /Pair a computer/)
  assert.match(runBlocker([ready], "", true, "claudeAgent")!.text, /Sign in to claude/)
  assert.equal(runBlocker([ready], "", true, "codex"), undefined)
})

test("model options and worktrees require T3 even with a signed-in local agent", () => {
  assert.match(runBlocker([ready], "", true, "", true)!.text, /need T3/)
})
