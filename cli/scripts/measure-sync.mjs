// Run with node cli/scripts/measure-sync.mjs. Each sync starts a new CLI process.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { loadavg, tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)
const cli = join(import.meta.dirname, "../bin/everyplace.mjs")
const samples = { first: [], unchanged: [], changed: [] }

function skill(index, version = 1) {
  const name = `example-${index}`
  const body = `---\nname: ${name}\ndescription: Example ${index}.\n---\nRevision ${version}.\n`
  return { id: name, kind: "skill", name, body, source: "", version, updatedAt: version }
}

async function measure() {
  const items = Array.from({ length: 500 }, (_, i) => skill(i))
  let revision = 1
  let applied
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/api/device/sync")
    let body = ""
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body)
    applied = request.applied
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ revision, items: request.since === revision ? undefined : items }))
  })
  const home = mkdtempSync(join(tmpdir(), "everyplace-sync-"))
  const data = join(home, "data")
  const env = { HOME: home, EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data, PATH: "", TMPDIR: home }
  async function sync(stage) {
    applied = undefined
    const start = performance.now()
    await run(process.execPath, [cli, "sync"], { cwd: home, env })
    samples[stage].push(Math.round(performance.now() - start))
    assert.equal(applied, revision)
    for (const { name, body } of items) {
      for (const agent of [".agents", ".claude"])
        assert.equal(readFileSync(join(home, agent, "skills", name, "SKILL.md"), "utf8"), body)
    }
  }
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const config = { server: `http://127.0.0.1:${server.address().port}`, workspaceId: "test", machineId: "local", token: "fixture" }
    mkdirSync(data)
    writeFileSync(join(data, "config.json"), JSON.stringify(config), { mode: 0o600 })
    await sync("first")
    await sync("unchanged")
    items[250] = skill(250, ++revision)
    await sync("changed")
  } finally {
    server.close()
    rmSync(home, { recursive: true, force: true })
  }
}

console.log("Load", loadavg())
for (let i = 0; i < 5; i++) await measure()
for (const [stage, times] of Object.entries(samples)) {
  const median = times.toSorted((a, b) => a - b)[2]
  console.log(stage, "ms", times, "median", median)
  if (stage === "unchanged" && median >= 1000) process.exitCode = 1
}
