import assert from "node:assert/strict"
import { test } from "node:test"
import { defineSkill } from "vite-hub/skills"
import { startupCost } from "../shared/doctor.ts"
import { skillName } from "../shared/skill-import.ts"
import { skillDescription, skillFields, withField } from "../shared/skill-fields.ts"

const notes = "---\nname: notes # team\ndescription: >-\n  Summarize the conversation\n  and highlight pending decisions.\n---\n\nBody"

test("imports and Doctor read the same name and description as a published skill", () => {
  const skill = defineSkill({ "SKILL.md": notes })
  const cost = (body: string) => startupCost({
    revision: 1, machines: [],
    items: [{ id: "1", kind: "skill", name: "notes", body, source: "", version: 1, updatedAt: 0 }],
  }).total
  assert.equal(skillName(notes, "fallback"), skill.name)
  assert.equal(cost(notes), cost(`---\nname: notes\ndescription: ${skill.description}\n---\n`))
  assert.equal(skillName("---\nname: notes # unfinished\n---\n", "fallback"), "notes")
  assert.equal(skillName("# Notes\nname: example", "fallback"), "fallback")
})

test("visual edits replace the whole YAML value and keep comments, metadata and Markdown", () => {
  for (const previous of [">-\n  old\n  text", "|\n  old\n  text", "'old: # text'", '"old"']) {
    const body = `\uFEFF---\nname: notes # team\ndescription: ${previous}\nmetadata:\n  owner: team\n---\n\n# Notes\n`.replaceAll("\n", "\r\n")
    const description = "New: # instructions\nAnd another line."
    const updated = withField(withField(body, "description", description), "name", "summary")
    const skill = defineSkill({ "SKILL.md": updated })
    assert.equal(skill.description, description)
    assert.equal(skill.name, "summary")
    assert.deepEqual(skill.frontmatter.metadata, { owner: "team" })
    assert.match(updated, /^\uFEFF---\r\nname: summary # team\r\n/)
    assert.ok(updated.endsWith("---\r\n\r\n# Notes\r\n"))
  }
})

test("drafts can gain fields one at a time without rewriting malformed YAML", () => {
  const draft = withField("Body", "description", "true")
  assert.equal(defineSkill({ "SKILL.md": withField(draft, "name", "notes") }).description, "true")
  const trailing = withField(notes, "description", "New instructions\n\n")
  assert.equal(defineSkill({ "SKILL.md": trailing }).description, "New instructions\n\n")
  const broken = "---\nname: [notes\n---\nBody"
  assert.equal(withField(broken, "description", "Notes"), broken)
})

test("an anchored field remains readable but is edited in Markdown to preserve references", () => {
  const body = "---\nname: notes\ndescription: &usage Original instructions\nmetadata:\n  usage: *usage\n---\nBody"
  const updated = withField(body, "description", "New instructions")
  assert.deepEqual(defineSkill({ "SKILL.md": updated }).frontmatter.metadata, { usage: "Original instructions" })
  assert.equal(skillFields(body).description, "Original instructions")
  assert.deepEqual(skillFields(body).editable, { name: true, description: false })
  assert.equal(updated, body)
  assert.equal(skillFields(withField(body, "name", "summary")).name, "summary")
})

test("a non-string tag requires Markdown rather than discarding visual edits", () => {
  const body = "---\nname: notes\ndescription: !!int 4\n---\nBody"
  assert.equal(withField(body, "description", "New instructions"), body)
  assert.equal(skillFields(body).editable.description, false)
})

test("skillDescription matches skillFields across valid, aliased, malformed and plain bodies", () => {
  const cases = [
    notes,
    "---\nmetadata:\n  usage: &u Reusable description\nname: notes\ndescription: *u\n---\nBody",
    "---\ndescription: [unfinished\n---\nDeploy",
    "---\nname: notes\nBody without closing fence",
    "---\nname: notes\ndescription: !!int 4\n---\nBody",
    "Plain Markdown body without frontmatter",
    "\uFEFF---\r\nname: notes\r\ndescription: \"Line 1\\nLine 2\"\r\n---\r\nBody",
  ]
  for (const body of cases) {
    assert.equal(skillDescription(body), skillFields(body).description)
  }
  assert.equal(skillDescription("---\ndescription: [unfinished\n---\nDeploy"), "")
  assert.equal(skillDescription("---\nmetadata:\n  usage: &u Reusable description\nname: notes\ndescription: *u\n---\nBody"), "Reusable description")
  assert.equal(skillFields("Plain Markdown body").editable.description, true)
  assert.equal(skillFields("---\nname: notes\nBody").editable.description, false)
})
