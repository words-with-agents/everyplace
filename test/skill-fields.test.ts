import assert from "node:assert/strict"
import { test } from "node:test"
import { isMap, isNode, parseDocument } from "yaml"
import { defineSkill } from "vite-hub/skills"
import { startupCost } from "../shared/doctor.ts"
import { skillName } from "../shared/skill-import.ts"
import { FRONT, OPEN_FRONT, skillDescription, skillFields } from "../shared/skill-fields.ts"
import { editorFields, withField } from "../shared/skill-fields-write.ts"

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

test("zero-dep frontmatter reader matches yaml parseDocument across edge cases", () => {
  const reference = (body: string) => {
    if (!body.startsWith("---") && !body.startsWith("\uFEFF---")) {
      return { name: "", description: "", editable: { name: true, description: true } }
    }
    const front = body.match(FRONT)
    if (!front) {
      const blocked = OPEN_FRONT.test(body)
      return { name: "", description: "", editable: { name: !blocked, description: !blocked } }
    }
    const doc = parseDocument(front[1] ?? "", { logLevel: "silent" })
    const valid = !doc.errors.length && (!doc.contents || isMap(doc.contents)) ? doc : undefined
    const canEdit = (key: "name" | "description") => {
      if (!valid) return false
      const field = valid.get(key, true)
      return !isNode(field) || (!field.anchor && (!field.tag || field.tag === "tag:yaml.org,2002:str"))
    }
    let name = ""
    let description = ""
    if (valid?.contents) {
      try {
        const data = valid.toJS()
        if (data && typeof data === "object" && !Array.isArray(data)) {
          if (typeof data.name === "string") name = data.name
          if (typeof data.description === "string") description = data.description
        }
      } catch {}
    }
    return { name, description, editable: { name: canEdit("name"), description: canEdit("description") } }
  }

  const cases = [
    "",
    "Plain markdown",
    "---\nname: notes\nmetadata:\n  \"author\": me\n---\nBody",
    "---\nname: notes\ntags: [a,,b]\n---\nBody",
    "---\n---\nBody",
    "---\n# comment only\n---\nBody",
    "---\nname: notes\nBody without closing fence",
    "\uFEFF---\r\nname: notes # team\r\ndescription: \"Line 1\\nLine 2\\t\\u0041\"\r\n---\r\nBody",
    "---\nname: 'quoted: # name'\ndescription: 'it''s\n  multi\n\n  line'\n---\nBody",
    "---\ndescription: \"hello\\\n  world\"\n---\nBody",
    "---\ndescription: |\n  line 1\n\n  line 2\n\n---\nBody",
    "---\ndescription: |-\n  line 1\n\n  line 2\n\n---\nBody",
    "---\ndescription: |+\n  line 1\n\n---\nBody",
    "---\ndescription: >\n  line 1\n    indented\n  line 2\n---\nBody",
    "---\ndescription: >-\n  line 1\n  line 2\n\n  para 2\n    indented\n  para 3\n---\nBody",
    "---\ndescription: >2-\n    indented2\n  normal\n---\nBody",
    "---\ndescription: |\n---\nBody",
    "---\ndescription: |+\n\n---\nBody",
    "---\nname: https://example.com/a:b\ndescription: foo#bar # real comment\n---\nBody",
    "---\nname: foo: bar\n---\nBody",
    "---\nname: true\ndescription: 123\n---\nBody",
    "---\nname: !!str true\ndescription: !!int 4\n---\nBody",
    "---\nname: !<tag:yaml.org,2002:str> 42\ndescription: !custom hello\n---\nBody",
    "---\nname: null\ndescription: ~\n---\nBody",
    "---\ndescription:\n  plain\n  multiline\n\n  para 2\n---\nBody",
    "---\nname: notes\nname: dup\n---\nBody",
    "---\n- a\n- b\n---\nBody",
    "---\njust a scalar\n---\nBody",
    "---\ntags:\n  - a\n  - name: nested\n    value: 1\nname: ok\ndescription: works\n---\nBody",
    "---\ntags:\n- same-indent-seq\nname: ok\n---\nBody",
    "---\ntags: [a, b]\nmeta: { x: 1, y: \"hi\" }\nname: ok\n---\nBody",
    "---\n{ name: flow, description: \"hi\", extra: [1, 2] }\n---\nBody",
    "---\nmetadata:\n  usage: &u Reusable description\nname: notes\ndescription: *u\n---\nBody",
    "---\nname: notes\ndescription: &usage Original instructions\nmetadata:\n  usage: *usage\n---\nBody",
    "---\nname: [notes\n---\nBody",
    "---\ndescription: \"unclosed\n---\nBody",
    "---\nname: notes\n\tbad: tab\n---\nBody",
    "---\nname: notes\ndescription: \"ok\" trailing\n---\nBody",
    "---\n\"name\": \"quoted key\"\n'description': 'single key'\n---\nBody",
    "---\nname: notes\n...\n---\nBody",
  ]

  for (const body of cases) {
    const expected = reference(body)
    assert.deepEqual(editorFields(body), expected)
    assert.deepEqual(skillFields(body), expected, `skillFields mismatch for ${JSON.stringify(body)}`)
    assert.equal(skillDescription(body), expected.description, `skillDescription mismatch for ${JSON.stringify(body)}`)
  }
})

test("skillFields caches more than 512 distinct skills without reparsing on subsequent passes", () => {
  const bodies = Array.from({ length: 1000 }, (_, i) => `---\nname: skill-${i}\ndescription: Description for skill ${i}\n---\n\nBody ${i}\n`)
  for (const body of bodies) skillFields(body)

  // Every parse miss allocates a seen-key Set in parseBlockMap; cache hits never parse.
  const origAdd = Set.prototype.add
  let keyAdds = 0
  Set.prototype.add = function (...args) {
    keyAdds++
    return origAdd.apply(this, args)
  }
  try {
    for (let i = 0; i < bodies.length; i++) {
      const parsed = skillFields(bodies[i]!)
      assert.equal(parsed.name, `skill-${i}`)
      assert.equal(parsed.description, `Description for skill ${i}`)
      parsed.editable.name = false
    }
    assert.equal(skillFields(bodies[0]!).editable.name, true, "mutating returned editable flags does not poison cache")
  } finally {
    Set.prototype.add = origAdd
  }
  assert.equal(keyAdds, 0, "all 1,000 warmed skills should hit fieldCache without reparsing")
})

test("trailing blanks are trimmed from plain values, before comments and in long headers", () => {
  const fields = (header: string) => skillFields(`---\n${header}\n---\nBody`)
  for (const [value, expected] of [
    ["Check a page", "Check a page"],
    ["Check a page  \t ", "Check a page"],
    ["Check a page \t # note", "Check a page"],
    ["Check a page\t# note  ", "Check a page"],
    ["Check  \t a page", "Check  \t a page"],
    ["Check a#b  ", "Check a#b"],
    ["Check a page\u00A0", "Check a page\u00A0"],
    ["\"Check a page\" \t", "Check a page"],
    ["  # note", ""],
    [" \t ", ""],
  ] as const) {
    const { name, description } = fields(`name: review \t\ndescription: ${value}`)
    assert.deepEqual([name, description], ["review", expected], JSON.stringify(value))
    // The same line in a 250 KB header, with blanks inside, at the end and before a comment.
    const blanks = " \t".repeat(125_000)
    for (const license of [`a${blanks}b`, `a${blanks}`, `a${blanks}# note`]) {
      const long = fields(`name: review\ndescription: ${value}\nlicense: ${license}`)
      assert.deepEqual([long.name, long.description], ["review", expected])
    }
  }
})

test("a 250 KB run of blanks costs about the same as 250 KB of text", () => {
  const time = (fill: string) => {
    const body = `---\nname: review\ndescription: Check a page\nlicense: a${fill.repeat(250 * 1024)}b\n---\nBody`
    const start = performance.now()
    assert.equal(skillFields(body).description, "Check a page")
    return performance.now() - start
  }
  time("x")
  // Quadratic trimming takes tens of seconds here, so the margin allows for a busy computer.
  const elapsed = time(" ")
  assert.ok(elapsed < 1000, `took ${elapsed} ms`)
})
