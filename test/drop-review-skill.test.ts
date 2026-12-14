import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import * as v from "valibot"

// Input schemas of Drop's MCP tools at vite-hub/drop b2951204 (server/mcp/tools, server/utils/publish.ts).
// Strict objects so a renamed or misspelled field in the skill fails here instead of being stripped by Drop.
const Agent = v.union([v.string(), v.looseObject({ harness: v.optional(v.string()), model: v.optional(v.string()) })])
const Version = v.pipe(v.number(), v.integer(), v.minValue(1))
const Publish = v.strictObject({
  publicationIntent: v.optional(v.picklist(["explicit", "implicit", "unknown"])),
  notify: v.optional(v.boolean()),
  agent: v.optional(Agent),
  markdown: v.optional(v.string()),
  images: v.optional(v.array(v.object({ name: v.string() }))),
  title: v.optional(v.string()),
  slug: v.optional(v.pipe(v.string(), v.minLength(1))),
  previous: v.optional(v.string()),
  base: v.optional(Version),
  changelog: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  lifetime: v.optional(v.picklist(["temporary", "review", "keep"])),
  share: v.optional(v.picklist(["private", "team", "team_edit", "public", "public_comment"])),
  resolves: v.optional(v.array(v.strictObject({ n: Version, updatedAt: Version }))),
  resources: v.optional(v.array(v.unknown())),
  folder: v.optional(v.string()),
})
const Reply = v.strictObject({
  id: v.string(),
  comment: v.optional(Version),
  question: v.optional(v.string()),
  body: v.pipe(v.string(), v.minLength(1), v.maxLength(4000)),
  resolve: v.optional(v.boolean()),
  agent: v.optional(Agent),
})

const skill = readFileSync("plugins/everyplace/skills/drop-review/SKILL.md", "utf8")
const examples = (tool: string) => [...skill.matchAll(new RegExp("```json " + tool + "\\n([\\s\\S]*?)```", "g"))].map(match => JSON.parse(match[1]!))
const [first, next, nextAndClose] = examples("publish").map(input => v.parse(Publish, input))
const [answer] = examples("reply").map(input => v.parse(Reply, input))
const OWNER_ONLY = ["share", "lifetime", "keepReason", "folder", "slug", "position", "label"] as const

test("the first publish stays private, temporary and unannounced", () => {
  assert.ok(first)
  assert.equal(first.share, "private")
  assert.equal(first.lifetime, "temporary")
  assert.equal(first.publicationIntent, "explicit")
  for (const key of ["previous", "base", "folder", "notify", "resources", "images"] as const) assert.equal(first[key], undefined, key)
})

test("the next version is pinned to the version read and keeps the drop's settings and images", () => {
  assert.ok(next)
  assert.ok(next.previous)
  assert.equal(next.base, 1)
  // Drop refuses these from anyone but the owner, and an owner passing them changes the drop.
  for (const key of OWNER_ONLY) assert.ok(!(key in next), key)
  assert.match(next.markdown ?? "", /\.\/chart\.png/)
  assert.equal(next.images, undefined)
})

test("a reply names exactly one thread and leaves it open", () => {
  assert.ok(answer)
  assert.equal((answer.comment === undefined) !== (answer.question === undefined), true)
  assert.equal(answer.resolve, undefined)
})

test("the ordinary revision leaves threads open; approved closure uses a timestamp guard", () => {
  assert.equal(next?.resolves, undefined)
  assert.ok(nextAndClose)
  assert.ok(nextAndClose.previous)
  assert.equal(nextAndClose.base, 1)
  assert.deepEqual(nextAndClose.resolves, [{ n: 1, updatedAt: 1760000000000 }])
  for (const updatedAt of [undefined, "1760000000000", 0, 1.5]) {
    assert.equal(v.safeParse(Publish, { ...nextAndClose, resolves: [{ n: 1, updatedAt }] }).success, false)
  }
  assert.equal(v.safeParse(Publish, { ...nextAndClose, resolves: [1] }).success, false)
})

test("the skill keeps writes off Executor and the read-only gateway and fails closed", () => {
  assert.match(skill, /everyplace connections check --json/)
  assert.match(skill, /`discovered`, with auth `oAuth` and `executor` false/)
  assert.match(skill, /Do not retry with the new number/)
  assert.match(skill, /Never publish a copy/)
  assert.doesNotMatch(skill, /--allow drop\.(publish|reply)/)
})

test("the skill binds preflight to the active registration and requires full revision source", () => {
  assert.match(skill, /session was launched with that profile/)
  assert.match(skill, /`server` registration/)
  assert.match(skill, /An unrelated browser sign-in is not proof/)
  assert.match(skill, /metadata alone is not source/)
  assert.match(skill, /ask for the original Markdown for that exact version/)
})

test("an unverified grant requires reauthorization and account confirmation", () => {
  assert.ok(skill.includes('CODEX_HOME="<profile>" codex mcp login "<server>"'))
  assert.match(skill, /the Drop consent page opened by that login shows the intended account/)
  assert.match(skill, /If consent is skipped or the page doesn't identify the account, keep writes blocked/)
  assert.ok(skill.includes("Wait for that same login command to report success before restarting"), "browser approval alone must not permit restart")
  assert.ok(skill.includes("If it fails or is still pending, keep writes blocked even if discovery reports `oAuth`"), "discovery must not override incomplete login")
  assert.match(skill, /confirm which account the consent page showed and which registration they authorized/)
})

test("the skill pins source reads and distinguishes publishing from thread closure", () => {
  assert.match(skill, /`read_file` with the Drop's `\/d\/` link pinned to the version you read \(`\?v=<version>`\), not the raw `\/f\/` link/)
  assert.match(skill, /Report closure only if Drop lists that thread in `resolved`/)
  assert.match(skill, /If Drop lists it in `changed`, report that the revision was published but the thread wasn't closed/)
})
