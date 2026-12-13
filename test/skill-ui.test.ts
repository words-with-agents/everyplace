import { deepStrictEqual } from "node:assert"
import { test } from "node:test"
import { availableUpdates, changedFiles, skillFiles } from "../app/utils/skill-review.ts"
import { skillSource } from "../app/utils/skill-source.ts"

test("review includes added and removed empty files and omits unchanged references", () => {
  const skill = { name: "test", body: "same", files: { "empty.md": "", "references/list.md": "ok" } }
  deepStrictEqual(changedFiles(skill, { ...skill, files: { "new.md": "", "references/list.md": "ok" } }), [
    { path: "empty.md", before: "", after: undefined },
    { path: "new.md", before: undefined, after: "" },
  ])
})

test("review compares SKILL.md and changes in nested files verbatim", () => {
  deepStrictEqual(changedFiles(
    { name: "test", body: "intro", files: { "scripts/test.sh": "ls" } },
    { name: "test", body: "intro\n", files: { "scripts/test.sh": "ls -l" } },
  ), [
    { path: "SKILL.md", before: "intro", after: "intro\n" },
    { path: "scripts/test.sh", before: "ls", after: "ls -l" },
  ])
})

test("an invitation preview shows SKILL.md and each attached file, including empty files", () => {
  const skill = { name: "test", body: "Review this", files: { "references/notes.md": "", "scripts/check.sh": "ls" } }
  deepStrictEqual([...skillFiles(skill)], [["SKILL.md", "Review this"], ["references/notes.md", ""], ["scripts/check.sh", "ls"]])
})

test("only pinned skills with a newer version show an update", () => {
  deepStrictEqual(availableUpdates([
    { itemId: "new", version: 2, latest: 3, following: false },
    { itemId: "current", version: 3, latest: 3, following: false },
    { itemId: "following", version: 2, latest: 3, following: true },
  ]), new Map([["new", 3]]))
})

test("the skill tree groups by repository, package or index, independent of paths and versions", () => {
  const sources = [
    "github:team/tools/skills/review#main", "github:team/tools/docs#v2", "github:other/tools",
    "npm:@studio/tools@2.0.0/skills/notes", "npm:demo/skills/review", "index:https://example.org/skills",
    "file:skillrc-local:abc", "", "org:design", "github:legacy",
  ]
  deepStrictEqual(sources.map(source => skillSource({ source }).label), [
    "team/tools", "team/tools", "other/tools", "@studio/tools", "demo", "example.org",
    "Imported files", "Written here", "design", "github:legacy",
  ])
  deepStrictEqual(skillSource({ source: "", shared: true }).label, "Shared with me")
})

test("the skill tree keeps same-host indexes and a same-named package separate", () => {
  const sources = [
    "index:https://example.org/skills", "index:https://example.org/other", "npm:example.org",
    "index:https://EXAMPLE.ORG/skills", "npm:example.org@2/skills/demo",
  ]
  deepStrictEqual(sources.map(source => skillSource({ source }).key), [
    "index:https://example.org/skills", "index:https://example.org/other", "npm:example.org",
    "index:https://example.org/skills", "npm:example.org",
  ])
})
