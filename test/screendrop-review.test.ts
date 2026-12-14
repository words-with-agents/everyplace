import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import * as v from "valibot"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

// Input schemas of Screendrop's read tools as its MCP server describes them (catalog read on 2026-12-14).
// Strict objects so a renamed or misspelled field in the skill fails here instead of being ignored by Screendrop.
const Clock = v.picklist(["source", "edited"])
const Seconds = v.pipe(v.number(), v.minValue(0))
const Recording = v.pipe(v.string(), v.regex(/^<recording id>$/, "examples use a placeholder id, never a path"))
const schemas = {
  list_recordings: v.strictObject({ limit: v.optional(v.pipe(v.number(), v.integer())), query: v.optional(v.string()) }),
  get_frame: v.strictObject({ recording: Recording, clock: Clock, time: Seconds, max_size: v.optional(v.pipe(v.number(), v.integer(), v.maxValue(1280))) }),
  get_transcript: v.strictObject({ recording: Recording, include_cut_words: v.optional(v.boolean()), transcribe_if_missing: v.literal(false) }),
  get_input_events: v.strictObject({
    recording: Recording, clock: Clock, start: Seconds, end: Seconds,
    include_cursor: v.literal(false), cursor_hz: v.optional(v.number()),
  }),
}
// Every other tool Screendrop offers edits the project, writes files or opens a window.
const WRITES = [
  "open_in_studio", "remove_items", "redo", "undo", "save_project", "export_audio", "export_video", "edit_transcript",
  "set_speed", "cut", "add_media", "update_project", "update_items", "add_items",
]

const skill = readFileSync("plugins/everyplace/skills/screendrop-review/SKILL.md", "utf8")
const examples = [...skill.matchAll(/```json (\w+)\n([\s\S]*?)```/g)].map(([, tool, body]) => ({ tool: tool!, input: JSON.parse(body!) }))

test("every example parses against the read tool it names", () => {
  assert.deepEqual(examples.map(({ tool }) => tool), Object.keys(schemas))
  for (const { tool, input } of examples) v.parse(schemas[tool as keyof typeof schemas], input)
})

test("the skill reads only and keeps side effects behind the user", () => {
  for (const tool of WRITES) assert.doesNotMatch(skill, new RegExp("`" + tool + "`"), tool)
  assert.match(skill, /Executor is out of scope/)
  assert.match(skill, /Never enable transcription in this skill/)
  assert.match(skill, /Set `include_cursor` to false unless the user asks/)
  assert.match(skill, /Do not save it, upload it, or decode it to a file/)
})

test("preflight discloses local history before listing any recording", () => {
  const preflight = skill.split("## Pick one recording")[0] ?? ""
  assert.match(preflight, /Warn the user before `list_recordings`.*local session history.*metadata and media results/)
  assert.match(preflight, /requires no local session history, stop unless.*active session/)
  assert.match(preflight, /connection check.*separate.*does not verify/)
  assert.match(preflight, /not a guarantee against other retention/)
})

test("a recording is chosen by the user, by id, and never by path or recency", () => {
  assert.match(skill, /continue only when exactly one recording matches.*or the user explicitly chooses one/)
  assert.match(skill, /Compare `total` with the number of returned rows/)
  assert.match(skill, /If the list is incomplete or completeness is unknown, do not infer a unique match/)
  assert.match(skill, /With several, show their names, durations and dates and ask the user to choose\. Never pick by recency alone/)
  assert.match(skill, /Never pass a file or package path/)
  assert.match(skill, /never reuse an id from another session or profile/)
})

test("frame reads never silently substitute raw capture or a clamped time", () => {
  const frameInstructions = skill.split("```json get_frame")[0] ?? ""
  assert.match(frameInstructions, /`clock: "edited"` changes the time mapping, not the pixels/)
  assert.match(frameInstructions, /raw screen capture.*Studio redactions and overlays are not applied/)
  assert.match(frameInstructions, /cannot inspect the rendered edit.*only if the user explicitly agrees/)
  assert.match(frameInstructions, /Before calling `get_frame`, check the requested time against the duration for the chosen clock when known/)
  assert.match(frameInstructions, /Use the returned timestamp.*do not present it as the requested frame/)
})

test("denied access and missing media stop that part without a substitute", () => {
  const entries = [...skill.matchAll(/^\| (.+?) \| (.+?) \|$/gm)].slice(2).map(([, when, action]) => [when, action] as const)
  const rows = Object.fromEntries(entries)
  assert.match(rows["`isError` or an access error on `list_recordings`"] ?? "", /Stop\..*Do not retry on another profile/)
  assert.match(rows["`isError` on a read with the chosen id"] ?? "", /Do not list again to find a replacement/)
  assert.match(rows["`get_frame` returns no image block"] ?? "", /returned no image for that time/)
  const noTranscript = "`get_transcript` reports that no transcript is available (`isError`)"
  assert.match(rows[noTranscript] ?? "", /No existing transcript or captions.*do not retry with transcription enabled/)
  assert.ok(entries.findIndex(([when]) => when === noTranscript) < entries.findIndex(([when]) => when === "`isError` on a read with the chosen id"))
  assert.match(rows["`get_transcript` succeeds with no words"] ?? "", /Use existing captions if they answer the request.*no usable text/)
  assert.match(rows["`get_input_events` has no events"] ?? "", /returned no clicks or shortcuts/)
  assert.match(skill, /Never fill a gap with a guess, another recording or a nearby time/)
})

// Profile selection relies on `everyplace connections check`. Drive it with a synthetic Codex profile
// holding a direct Screendrop server, one reached through Executor, and one whose app isn't running.
function codex(t: TestContext, configured: unknown[], runtime: unknown[]) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-screendrop-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "workspace"))
  writeFileSync(join(root, "workspace", "connections.json"), "[]")
  writeFileSync(join(root, "codex"), `#!${process.execPath}
if (process.argv.slice(2).join(" ") === "mcp list --json") console.log(${JSON.stringify(JSON.stringify(configured))})
else require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  if (method === "initialized") return
  const result = method === "initialize" ? {} : method === "thread/start" ? { thread: { id: "thread" } } : { data: ${JSON.stringify(runtime)}, nextCursor: null }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  return async () => {
    const lines: string[] = []
    const env = { PATH: root, EVERYPLACE_HOME: root, CODEX_HOME: join(root, "profile") }
    const code = await main(["connections", "check", "--json"], { env, log: (line: string) => lines.push(line) })
    assert.doesNotMatch(lines.join("\n"), /private/)
    return { code, rows: JSON.parse(lines.join("\n")).connections as { name: string, status: string, executor: boolean, origin: string }[] }
  }
}

const stdio = (name: string, command: string) => ({ name, enabled: true, transport: { type: "stdio", command, args: ["private"] } })
const live = (name: string, runtimeStatus = "connected") => ({ name, authStatus: "unsupported", runtimeStatus, tools: { list_recordings: {}, get_frame: {} } })

test("only a discovered, direct Screendrop row passes the profile check", async t => {
  const check = codex(t, [
    stdio("screendrop", "/private/Screendrop.app/mcp"),
    stdio("screendrop-executor", "/private/bin/executor"),
    stdio("screendrop-closed", "/private/Screendrop.app/mcp"),
  ], [live("screendrop"), live("screendrop-executor"), live("screendrop-closed", "failed")])
  const { code, rows } = await check()
  // Another row's Executor flag sets exit 2; the skill judges the Screendrop row alone.
  assert.equal(code, 2)
  const usable = rows.filter(row => row.status === "discovered" && !row.executor)
  assert.deepEqual(usable.map(({ origin, name }) => [origin, name]), [["local", "screendrop"]])
  assert.deepEqual(rows.map(({ name, status, executor }) => [name, status, executor]), [
    ["screendrop", "discovered", false], ["screendrop-executor", "discovered", true], ["screendrop-closed", "failed", false],
  ])
  assert.match(skill, /It must be `discovered` with `executor` false/)
  assert.match(skill, /If there is no such row, more than one, a `\[hidden\]` name, or a status other than `discovered`, stop/)
})
