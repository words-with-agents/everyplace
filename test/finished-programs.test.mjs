// A program the CLI started can end and leave a server on its output, ignore a stop, or never say what it was asked for.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "node:test"
import { resolveSession } from "../cli/src/connect-host.mjs"
import { signIn } from "../cli/src/connection-oauth.mjs"
import { execute } from "../cli/src/webhooks.mjs"

const HOURS = 60 * 60_000

/** A folder where programs write their pid to `<name>.pid`. Those that still run when the test ends are killed. */
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-programs-"))
  t.after(() => {
    for (const name of readdirSync(root).filter(name => name.endsWith(".pid"))) {
      try {
        const pid = Number(readFileSync(join(root, name), "utf8"))
        if (pid > 0) process.kill(pid, "SIGKILL")
      } catch (error) {
        if (error.code !== "ESRCH") throw error
      }
    }
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

const savePid = (file, pid) => `require("fs").writeFileSync(${JSON.stringify(file)}, String(${pid}));`

/** Code that starts a server which holds this program's output for a minute. */
const leavesServer = (root, log = false) => `
  const server = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => { if (${log}) console.log(123) }, 300); setTimeout(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true })
  server.unref()
  ${savePid(join(root, "server.pid"), "server.pid")}`

const node = (code, options) => execute(process.execPath, ["-e", code], { input: "", ...options })

test("a webhook run ends with its agent, and keeps all of its output, when the agent leaves a server running", { timeout: 20_000 }, async t => {
  const lines = []
  const { code, stdout, timedOut } = await node(`${leavesServer(folder(t))} process.stdout.write("x".repeat(60_000) + "end"); process.exitCode = 3`, { onLine: (_, line) => lines.push(line) })
  assert.deepEqual(lines, [stdout])
  assert.deepEqual([code, stdout.length, stdout.endsWith("end"), timedOut], [3, 60_003, true, false])
})

test("a server that an agent left running lives on and can keep logging after the run ended", { timeout: 20_000 }, async t => {
  const root = folder(t), lines = join(root, "lines")
  const server = `setInterval(() => process.stdout.write("x".repeat(60_000), error => error || require("fs").appendFileSync(${JSON.stringify(lines)}, ".")), 25)`
  const { code } = await node(`
    const server = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(server)}], { stdio: ["ignore", "inherit", "inherit"], detached: true })
    server.unref()
    ${savePid(join(root, "server.pid"), "server.pid")}`)
  const logged = statSync(lines).size
  await upTo(() => assert.ok(statSync(lines).size > logged + 20, "more than a pipe holds"))
  assert.equal(code, 0)
})

test("after two hours a run is asked to stop, and one that does not is killed", { timeout: 20_000 }, async t => {
  const root = folder(t), up = join(root, "agent.pid"), stopped = join(root, "stopped")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const deaf = node(`process.on("SIGTERM", () => { ${savePid(stopped, "process.pid")} }); ${savePid(up, "process.pid")} setInterval(() => {}, 1000)`)
  await upTo(() => assert.ok(Number(readFileSync(up)) > 0))
  t.mock.timers.tick(2 * HOURS)
  await upTo(() => readFileSync(stopped))
  let ended = false
  deaf.then(() => { ended = true })
  t.mock.timers.tick(29_000)
  await sleep(300)
  assert.equal(ended, false, "an agent that is saving its session is left alone")
  t.mock.timers.tick(1000)
  const { code, timedOut } = await deaf
  assert.deepEqual([code, timedOut], [null, true])
})

/** Waits for `read` to work, without the clock that a test holds still. */
async function upTo(read) {
  for (let tries = 0; ; tries++) {
    try {
      return read()
    } catch (error) {
      if (tries === 200) throw error
      await sleep(25)
    }
  }
}

test("a Drop resolver that leaves a helper running still names its session", { timeout: 20_000 }, async t => {
  const script = `${leavesServer(folder(t), true)} console.log(JSON.stringify({ session: "claude:abc" }))`
  const session = await resolveSession(null, { resolver: [process.execPath, "-e", script], dropId: "d", sessions: { entry: async id => ({ tool: "claude", asked: id }) } })
  assert.deepEqual(session, { tool: "claude", id: "claude:abc" })
})

for (const [name, wait, outcome] of [
  ["never prints an address", 90_000, /Codex did not print a sign-in address for notes in 90 seconds.*notes\.test/],
  ["prints its address after 80 seconds", 80_000, /Sign-in cancelled/],
]) {
  test(`a sign-in where Codex ${name}`, { timeout: 20_000 }, async t => {
    const root = folder(t), go = join(root, "go"), up = join(root, "codex.pid")
    mkdirSync(join(root, "bin"))
    writeFileSync(join(root, "bin", "codex"), `#!${process.execPath}
const fs = require("fs")
${wait === 90_000 ? `process.on("SIGTERM", () => {}); ${leavesServer(root)}` : ""}
${savePid(up, "process.pid")}
setInterval(() => fs.existsSync(${JSON.stringify(go)}) && console.log("https://notes.test/authorize?state=s&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fc"), 50)
`, { mode: 0o755 })
    const { PATH } = process.env
    process.env.PATH = `${join(root, "bin")}:${PATH}`
    t.after(() => { process.env.PATH = PATH })
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const input = new PassThrough(), output = new PassThrough()
    let shown = ""
    output.on("data", chunk => { shown += chunk })
    const oauth = { client_id: "c", callback_url: "http://127.0.0.1:1/c" }
    const done = assert.rejects(signIn("notes", { url: "https://notes.test/mcp", oauth }, {}, { home: root, env: process.env, input, output }), outcome)
    await upTo(() => assert.ok(Number(readFileSync(up)) > 0))
    t.mock.timers.tick(wait)
    writeFileSync(go, "")
    if (wait < 90_000) await upTo(() => assert.match(shown, /authorize/))
    input.end()
    await done
  })
}
