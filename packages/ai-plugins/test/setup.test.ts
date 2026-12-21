import assert from "node:assert/strict"
import { test } from "node:test"
import { getPlugin, plugins, pluginSetup } from "../src/index.ts"

test("the public catalog has unique IDs and HTTPS server addresses", () => {
  for (const plugin of plugins) {
    assert.equal(getPlugin(plugin.id), plugin)
    if (plugin.mcp) assert.equal(new URL(plugin.mcp).protocol, "https:")
  }
})

test("a reviewed store link carries the setup prompt", () => {
  const setup = pluginSetup(["notion"])!
  assert.equal(setup.claudeDirectory, "https://claude.com/connectors/notion")
  const chat = new URL(setup.links.ChatGPT)
  assert.equal(chat.origin + chat.pathname, "https://chatgpt.com/plugins/notion")
  assert.equal(chat.searchParams.get("install"), "")
  assert.equal(chat.searchParams.get("prompt"), setup.prompt)
})

test("an MCP address does not imply a native store listing", () => {
  const setup = pluginSetup(["github"])!
  assert.equal(setup.single?.mcp, "https://api.githubcopilot.com/mcp/")
  assert.equal(setup.claudeDirectory, undefined)
  assert.equal(new URL(setup.links.ChatGPT).pathname, "/")
})

test("saved IDs can only contribute known names once to a new chat", () => {
  const setup = pluginSetup(["gmail", "notion", "gmail", "private&token=secret"])!
  assert.equal(setup.single, undefined)
  assert.equal(setup.claudeDirectory, undefined)
  assert.match(setup.prompt, /Notion, Gmail/)
  assert.doesNotMatch(setup.prompt, /private|secret|Gmail, Gmail/)
  for (const link of Object.values(setup.links)) {
    assert.deepEqual([...new URL(link).searchParams], [["q", setup.prompt]])
  }
  assert.ok(setup.links.Claude.startsWith("https://claude.ai/new?"))
  assert.ok(setup.links.ChatGPT.startsWith("https://chatgpt.com/?"))
  assert.equal(pluginSetup(["unknown"]), undefined)
  assert.equal(pluginSetup([]), undefined)
})
