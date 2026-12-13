import assert from "node:assert/strict"
import { test } from "node:test"
import { workerOrigin } from "../scripts/worker-origin.mjs"

test("the MCP smoke follows the first custom domain and ignores aliases", () => {
  const previous = { pattern: "loadout.wordswithagents.com", custom_domain: true }
  const path = { pattern: "example.com/path/*" }
  const current = { pattern: "everyplace.dev", custom_domain: true }
  assert.equal(workerOrigin({ routes: [previous] }), "https://loadout.wordswithagents.com")
  assert.equal(workerOrigin({ routes: [path, current, previous] }), "https://everyplace.dev")
  assert.throws(() => workerOrigin({ routes: [path] }), /custom domain/)
})
