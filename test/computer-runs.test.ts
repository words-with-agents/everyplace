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

test("every mix of computers names the first one closest to ready, or nothing when one can run", () => {
  const agents = [{}, { claude: true }, { claude: false }, { codex: true }, { claude: false, codex: true }, { t3: true }, { t3: false }, { t3: false, claude: true }]
  const kinds = [undefined, { on: false, agents: {} }, ...agents.map(found => ({ on: true, agents: found }))]
  const pool = [...kinds.map((runs, i) => computer(`c${i}`, runs)), computer("same", { on: true, agents: {} }), computer("skills", kinds[3], true)]
  // How close each text is to ready. A computer alone can only ever name itself.
  const rank = (text: string) => /signed out|^Sign in/.test(text) ? 0 : /need T3|installed to run|has no agent/.test(text) ? 1 : text.startsWith("Runs are off") ? 2 : 3
  let compared = 0
  for (const open of [true, false]) {
    for (const provider of ["", "codex", "claudeAgent", "gemini"]) {
      for (const needsT3 of [false, true]) {
        const alone = new Map(pool.map(machine => [machine, runBlocker([machine], "", open, provider, needsT3)]))
        for (const a of pool) for (const b of pool) for (const c of pool) {
          const mix = [a, b, c]
          const able = mix.filter(machine => !machine.skillsOnly)
          const blockers = able.map(machine => alone.get(machine))
          const expected = !able.length
            ? alone.get(a)
            : blockers.includes(undefined) ? undefined : blockers.toSorted((x, y) => rank(x!.text) - rank(y!.text))[0]
          assert.deepEqual(runBlocker(mix, "", open, provider, needsT3), expected)
          assert.deepEqual(runBlocker(mix, b.id, open, provider, needsT3), b.skillsOnly ? undefined : alone.get(b), "a chosen computer answers for itself")
          compared++
        }
        assert.equal(runBlocker(pool, "gone", open, provider, needsT3), undefined)
      }
    }
  }
  assert.equal(compared, 2 * 4 * 2 * pool.length ** 3)
})
