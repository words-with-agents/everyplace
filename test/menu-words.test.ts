import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const workspace = readFileSync(new URL("../app/components/Workspace.vue", import.meta.url), "utf8")

test("the button that opens the sidebar on a phone says Menu", () => {
  const openers = [...workspace.matchAll(/ref="openMenu"[^>]*?\/>/gs)].map(match => match[0])
  assert.equal(openers.length, 2)
  for (const opener of openers) assert.match(opener, /label="Menu"/)
})

test("usage, logs, scripts and docs are rail items with words, not a row of pictures", () => {
  assert.doesNotMatch(workspace, /v-for="link in activity"/)
  const groups = workspace.slice(workspace.indexOf("const privateGroups = computed"), workspace.indexOf("const privateGroups = computed") + 500)
  assert.match(groups, /\.\.\.activity\.value/)
  for (const label of ["Usage", "Logs", "Scripts", "Docs"]) assert.match(workspace, new RegExp(`shortcut\\("[a-z]+", "${label}"`))
})
