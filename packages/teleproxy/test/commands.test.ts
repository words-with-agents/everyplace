import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { Readable } from "node:stream"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { lines } from "../src/lines.ts"

const cli = fileURLToPath(new URL("../src/cli" + extname(import.meta.filename), import.meta.url))

async function read(chunks: Buffer[]) {
  const result: string[] = []
  for await (const line of lines(Readable.from(chunks, { objectMode: false }))) result.push(line)
  return result
}

test("lines end only at a newline, in any chunking", async () => {
  const bytes = Buffer.from("a\u2028😀\r\n\nb\u2029c\rd\nlast")
  const expected = ["a\u2028😀", "", "b\u2029c\rd", "last"]
  for (const size of [1, 2, 3, bytes.length]) {
    const chunks = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size))
    assert.deepEqual(await read(chunks), expected)
  }
  assert.deepEqual(await read([Buffer.from("a\n")]), ["a"])
})

test("recover-codex and recover-claude read one JSON line from stdin", async t => {
  const dir = mkdtempSync(join(tmpdir(), "teleproxy-recover-"))
  const requests: Array<{ url?: string, input: Record<string, unknown> }> = []
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const input = JSON.parse(body)
    requests.push({ url: req.url, input })
    if (req.url === "/recover-codex") res.end(JSON.stringify({ ready: true }))
    else res.end(JSON.stringify(input.handoff ? { transcript: "session.jsonl", limited: false, fallbackModel: "sonnet" } : { error: "session_limited" }))
  }).listen(join(dir, "control.sock"))
  await once(server, "listening")
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const run = async (action: string, stdin: string, end = false) => {
    const child = spawn(process.execPath, [cli, action], { env: { ...process.env, TELEPROXY_POOL_DIR: dir }, stdio: "pipe", timeout: 10_000 })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk })
    const closed = once(child, "close")
    // A caller may keep stdin open after the line.
    if (end) child.stdin.end(stdin)
    else child.stdin.write(stdin)
    const [code] = await closed
    return { code, stdout, stderr }
  }
  await Promise.all(["recover-codex", "recover-claude"].map(async action => {
    for (const [separator, ending] of [["\u2028", "\n"], ["\u2029", "\n"], ["\u2028", "\r\n"], ["\u2029", ""]]) {
      const input = { sessionId: `a${separator}b`, model: `m${separator}${ending.length}` }
      const { code, stdout, stderr } = await run(action, JSON.stringify(input) + ending, !ending)
      assert.deepEqual({ code, stdout, stderr }, { code: 0, stdout: '{"ready":true}\n', stderr: "" })
      const sent = requests.filter(r => r.input.model === input.model && (r.url === "/recover-codex") === (action === "recover-codex"))
      assert.equal(sent.length, action === "recover-codex" ? 1 : 2)
      if (action === "recover-codex") assert.deepEqual(sent[0].input, input)
    }
    const empty = await run(action, "", true)
    assert.equal(empty.code, 1)
    assert.match(empty.stderr, /Provide a recovery request on stdin/)
  }))
})
