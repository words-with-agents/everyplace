import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { connectCodex } from "../src/codex-rpc.ts"
import { launchProcess } from "../src/shared.ts"

let cleanup: (() => Promise<void>) | undefined
afterEach(() => cleanup?.())

/** A harness that starts a server on its own output. With `stays`, it also ignores a closed stdin and SIGTERM. */
async function harness(stays: boolean) {
  const cwd = await mkdtemp(join(tmpdir(), "harness-close-"))
  const command = join(cwd, "harness")
  const saved = join(cwd, "pids")
  await writeFile(command, `#!${process.execPath}
const server = require("node:child_process").spawn("sleep", ["60"], { stdio: ["ignore", "inherit", "inherit"], detached: true })
server.unref()
require("node:fs").writeFileSync(${JSON.stringify(saved)}, server.pid + " " + process.pid)
${stays ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" : "process.stdin.on('data', () => console.log(JSON.stringify({ id: 1, result: {} })))"}
console.log("{}")
`, { mode: 0o700 })
  cleanup = async () => {
    for (const pid of (await readFile(saved, "utf8")).split(" ")) {
      try { process.kill(Number(pid), "SIGKILL") }
      catch { /* It ended by itself. */ }
    }
    await rm(cwd, { force: true, recursive: true })
  }
  return { command, environment: process.env }
}

const test = it.skipIf(process.platform === "win32")

for (const [name, stays, limit] of [["ends when asked", false, 2000], ["has to be killed", true, 4500]] as const) {
  test(`closing a harness that ${name} does not wait for the server it left`, async () => {
    const options = await harness(stays)
    const { child, close } = launchProcess({ ...options, settings: {} }, options.command, [])
    await new Promise(resolve => child.stdout.once("data", resolve))
    const started = performance.now()
    await close()
    expect(performance.now() - started).toBeLessThan(limit)
  }, 8000)
}

test("closing Codex does not wait for the server it left", async () => {
  const connection = connectCodex({ ...await harness(false), args: [] })
  await connection.initialize()
  await connection.close()
}, 8000)
