import assert from "node:assert/strict"
import { test } from "node:test"
import { workerOrigins } from "../scripts/worker-origin.mjs"

test("the MCP smoke checks every custom domain, not path routes", () => {
  const previous = { pattern: "previous.example", custom_domain: true }
  const path = { pattern: "example.com/path/*" }
  const current = { pattern: "everyplace.dev", custom_domain: true }
  assert.deepEqual(workerOrigins({ routes: [previous] }), ["https://previous.example"])
  assert.deepEqual(workerOrigins({ routes: [path, current, previous] }), ["https://everyplace.dev", "https://previous.example"])
  assert.throws(() => workerOrigins({ routes: [path] }), /custom domain/)
})
