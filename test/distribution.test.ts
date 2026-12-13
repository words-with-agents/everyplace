import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pageviewUrl } from "../server/utils/telemetry.ts"
import { HOSTED_ORIGIN } from "../shared/origin.ts"

function pack(t: TestContext, env: Record<string, string>) {
  const out = mkdtempSync(join(tmpdir(), "loadout-zip-"))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  execFileSync(process.execPath, ["scripts/pack-plugins.mjs", out], { env: { ...process.env, LOADOUT_HOST: "", ...env }, stdio: "pipe" })
  const read = (zip: string, file = "*") => execFileSync("unzip", ["-p", join(out, zip), file], { encoding: "utf8" })
  return { read }
}

test("plugin archives point at the self-hosted origin", (t) => {
  const { read } = pack(t, { VITEHUB_PUBLIC_URL: "https://loadout.acme.test/" })
  for (const zip of ["loadout-claude.zip", "loadout-openai.zip"]) {
    assert.equal(JSON.parse(read(zip, ".mcp.json")).mcpServers.loadout.url, "https://loadout.acme.test/mcp")
    assert.match(read(zip, "skills/loadout/SKILL.md"), /https:\/\/loadout\.acme\.test\/docs/)
    assert.doesNotMatch(read(zip), /wordswithagents\.com/)
  }
})

test("the Cloudflare build keeps the hosted origin", (t) => {
  const { read } = pack(t, { LOADOUT_HOST: "cloudflare", VITEHUB_PUBLIC_URL: "https://loadout.acme.test" })
  assert.equal(JSON.parse(read("loadout-claude.zip", ".mcp.json")).mcpServers.loadout.url, HOSTED_ORIGIN + "/mcp")
})

test("an address with a path stops the pack", (t) => {
  assert.throws(() => pack(t, { VITEHUB_PUBLIC_URL: "https://acme.test/loadout" }), /origin without a path/)
})

test("page views carry the deployment origin", () => {
  assert.equal(pageviewUrl("home", "https://loadout.acme.test/"), "https://loadout.acme.test/")
  assert.equal(pageviewUrl("connections", HOSTED_ORIGIN), HOSTED_ORIGIN + "/connections")
  assert.equal(pageviewUrl("add-skill", HOSTED_ORIGIN), HOSTED_ORIGIN + "/skills/new")
  assert.equal(pageviewUrl("signin", HOSTED_ORIGIN), HOSTED_ORIGIN + "/")
})
