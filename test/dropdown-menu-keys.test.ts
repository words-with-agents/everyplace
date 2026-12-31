import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

test("a menu that mounts open takes the keyboard focus", () => {
  // Workspace mounts its deferred menus already open, in place of the button that was pressed.
  // Without a move, focus falls to the page and neither the arrow keys nor Tab reach the items.
  const source = readFileSync(new URL("../app/components/ui/DropdownMenu.vue", import.meta.url), "utf8")
  assert.match(source, /onMounted\(\(\) => \{ if \(props\.defaultOpen\) void menu\.open\(\{ focus: props\.takeFocus \? "first" : "popup" \}\) \}\)/)
  const workspace = readFileSync(new URL("../app/components/Workspace.vue", import.meta.url), "utf8")
  assert.equal(workspace.split(':take-focus="menuOpenedByKeys"').length - 1, 2, "both deferred menus take focus when the keyboard opened them")
  assert.match(workspace, /event\.preventDefault\(\)\n  open\(true\)/)
})
