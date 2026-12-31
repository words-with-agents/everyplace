import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"

const launcher = new URL("../packages/teleproxy/src/claude-launch.mjs", import.meta.url).href
const LIMIT = { skip: process.platform === "win32", timeout: 20_000 }

/** Starts `claude -p` through Teleproxy, where `claude` runs `script`. */
async function launch(t: TestContext, script: string, flags: string[], reader = "cat") {
  const dir = mkdtempSync(join(tmpdir(), "print-")), home = join(dir, "claude", "one"), pids = join(dir, "pids")
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "settings.json"), "{}\n", { mode: 0o600 })
  mkdirSync(join(dir, "bin"))
  writeFileSync(join(dir, "bin", "claude"), `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("2.1.302 (Claude Code)"); process.exit() }
const leave = code => {
  const left = require("node:child_process").spawn(process.execPath, ["-e", code], { stdio: ["ignore", "inherit", "ignore"], detached: true })
  require("node:fs").appendFileSync(${JSON.stringify(pids)}, left.pid + "\\n")
  left.unref()
}
${script}`, { mode: 0o755 })
  const service = createServer((request, response) => {
    request.resume().on("end", () => response.end(JSON.stringify({ name: "one", registration: "a".repeat(64) })))
  }).listen(join(dir, "control.sock"))
  await once(service, "listening")
  const child = spawn("sh", ["-c", `{ "$@"; echo "ended $?" >&2; } | { ${reader}; }`, "sh", process.execPath, "--input-type=module", "-e",
    `import { runPoolClaude } from ${JSON.stringify(launcher)}; process.exitCode = await runPoolClaude(process.argv[1], process.argv.slice(2), process.env)`,
    "--", dir, "-p", ...flags], { stdio: "pipe", detached: true, env: { HOME: dir, PATH: `${join(dir, "bin")}:${process.env.PATH}` } })
  t.after(() => {
    try { process.kill(-child.pid!, "SIGKILL") } catch { /* It ended with the test. */ }
    for (const pid of existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n") : [])
      try { process.kill(Number(pid), "SIGKILL") } catch { /* It ended with the test. */ }
    service.close()
    rmSync(dir, { recursive: true, force: true })
  })
  child.stdin.end()
  let output = "", errors = ""
  child.stdout.on("data", chunk => { output += chunk })
  child.stderr.on("data", chunk => { errors += chunk })
  await once(child, "close")
  return { output, errors }
}

const SILENT = "setInterval(() => {}, 1000)", CHATTY = "setInterval(() => console.log('still here'), 100)"
describe("the end of claude -p", { concurrency: true }, () => {
  for (const [mode, flags] of [["text", []], ["json", ["--output-format", "json"]], ["stream-json", ["--input-format", "stream-json", "--output-format", "stream-json"]]] as const) {
    for (const [kind, left] of [["silent", SILENT], ["chatty", CHATTY]] as const) {
      test(`claude -p in ${mode} mode ends when Claude does, and not with a ${kind} program it left running`, LIMIT, async t => {
        const { output, errors } = await launch(t, `leave(${JSON.stringify(left)}); console.log('{"type":"result","result":"Done"}'); process.exitCode = 3`, [...flags])
        assert.equal(errors, "ended 3\n")
        assert.match(output, /^\{"type":"result","result":"Done"\}\n/)
      })
    }
  }

  // Claude can end with 200 KB of its answer still on the way.
  for (const flags of [["--output-format", "json"], ["--input-format", "stream-json", "--output-format", "stream-json"]]) {
    test(`a reader that stops for seconds at a time gets everything Claude wrote (${flags.at(-1)})`, LIMIT, async t => {
      const stall = "sleep 3; head -c 40000;"
      const { output } = await launch(t, `process.stdout.write(Array.from({ length: 14_000 }, (_, i) => '{"line":' + i + '}\\n').join(""))`, flags, `${stall} ${stall} ${stall} cat`)
      assert.equal(output.split("\n").length - 1, 14_000)
    })
  }
})
