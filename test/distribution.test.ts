import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { pageviewUrl } from "../server/utils/telemetry.ts"
import { HOSTED_ORIGIN } from "../shared/origin.ts"

function pack(t: TestContext, env: Record<string, string>) {
  const out = mkdtempSync(join(tmpdir(), "everyplace-zip-"))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  execFileSync(process.execPath, ["scripts/pack-plugins.mjs", out], { env: { ...process.env, EVERYPLACE_HOST: "", ...env }, stdio: "pipe" })
  const read = (zip: string, file = "*") => execFileSync("unzip", ["-p", join(out, zip), file], { encoding: "utf8" })
  const skills = (zip: string) => execFileSync("unzip", ["-Z1", join(out, zip), "skills/*"], { encoding: "utf8" })
    .trim().split("\n").filter(path => !path.endsWith("/")).sort()
  return { read, skills }
}

test("plugin archives ship the Everyplace and design-sheet skills and point at the self-hosted origin", (t) => {
  const { read, skills } = pack(t, { VITEHUB_PUBLIC_URL: "https://everyplace.acme.test/" })
  for (const zip of ["everyplace-claude.zip", "everyplace-openai.zip"]) {
    assert.equal(JSON.parse(read(zip, ".mcp.json")).mcpServers.everyplace.url, "https://everyplace.acme.test/mcp")
    assert.match(read(zip, "skills/everyplace/SKILL.md"), /https:\/\/everyplace\.acme\.test\/docs/)
    assert.deepEqual(skills(zip), ["skills/design-sheet/SKILL.md", "skills/design-sheet/assets/template.html", "skills/everyplace/SKILL.md"])
    assert.doesNotMatch(read(zip), /everyplace\.dev/)
  }
})

test("the Cloudflare build keeps the hosted origin", (t) => {
  const { read } = pack(t, { EVERYPLACE_HOST: "cloudflare", VITEHUB_PUBLIC_URL: "https://everyplace.acme.test" })
  assert.equal(JSON.parse(read("everyplace-claude.zip", ".mcp.json")).mcpServers.everyplace.url, HOSTED_ORIGIN + "/mcp")
})

test("packs in quick succession never keep a file of the one before", (t) => {
  const out = mkdtempSync(join(tmpdir(), "everyplace-repack-"))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const zips = ["everyplace-claude.zip", "everyplace-openai.zip"]
  // The addresses have the same length, and several packs fit in one second, so sizes and times match.
  for (const host of ["aaa", "bbb", "aaa", "bbb"]) {
    const env = { VITEHUB_PUBLIC_URL: `https://${host}.acme.test` }
    execFileSync(process.execPath, ["scripts/pack-plugins.mjs", out], { env: { ...process.env, EVERYPLACE_HOST: "", ...env }, stdio: "pipe" })
    const clean = pack(t, env)
    for (const zip of zips) assert.equal(execFileSync("unzip", ["-p", join(out, zip)], { encoding: "utf8" }), clean.read(zip), `${host} ${zip}`)
  }
  assert.deepEqual(readdirSync(out).sort(), zips)
})

test("an address with a path stops the pack", (t) => {
  assert.throws(() => pack(t, { VITEHUB_PUBLIC_URL: "https://acme.test/everyplace" }), /origin without a path/)
})

test("page views carry the deployment origin", () => {
  assert.equal(pageviewUrl("home", "https://everyplace.acme.test/"), "https://everyplace.acme.test/")
  assert.equal(pageviewUrl("connections", HOSTED_ORIGIN), HOSTED_ORIGIN + "/connections")
  assert.equal(pageviewUrl("add-skill", HOSTED_ORIGIN), HOSTED_ORIGIN + "/skills/new")
  assert.equal(pageviewUrl("signin", HOSTED_ORIGIN), HOSTED_ORIGIN + "/")
})
