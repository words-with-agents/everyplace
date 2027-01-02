import { execFile } from "node:child_process"
import { once } from "node:events"
import { createServer, type ServerResponse } from "node:http"
import { performance } from "node:perf_hooks"
import { text } from "node:stream/consumers"
import { expect, onTestFinished, test } from "vitest"
import { mcpServers } from "../src/acp-mcp.js"

async function runBridge(
  handler: (response: ServerResponse, body: string) => void | Promise<void>,
  request = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
) {
  const server = createServer(async (req, res) => {
    const body = await text(req)
    if (req.headers.authorization !== "Bearer secret") {
      res.writeHead(401).end()
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    void Promise.resolve(handler(res, body)).catch(() => res.end())
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => { server.close() })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No port")
  const [serverSpec] = await mcpServers({
    cwd: process.cwd(),
    threadId: "test",
    runtimeMode: "approval-required",
    environment: {},
    settings: {},
    onConnect() {},
    mcp: async () => ({ endpoint: `http://127.0.0.1:${address.port}/mcp`, authorizationHeader: "Bearer secret" }),
  }, false)
  if (!serverSpec || "type" in serverSpec) throw new Error("Expected stdio bridge")
  const env = { ...process.env, ...Object.fromEntries(serverSpec.env.map(({ name, value }) => [name, value])) }
  return await new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, serverSpec.args, { env, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`))
      else resolve(stdout)
    })
    child.stdin!.end(request)
  })
}

test("parses split CRLF, multiline data, comments, multiple events per chunk, and trailing EOF event", async () => {
  const chunks = [
    ": keep-alive\r\nevent: message\r",
    '\ndata: {"jsonrpc":"2.0","id":1,\r',
    '\ndata: "result":{"a":1}}\r\n\r',
    '\nevent: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"b":2}}\n\n'
      + 'id: 3\nretry: 1000\ndata: {"jsonrpc":"2.0","id":3,"result":{"c":3}}\n\n'
      + 'data: {"jsonrpc":"2.0","id":4,"result":{"d":"trail',
    'ing"}}',
  ]
  const stdout = await runBridge(async res => {
    for (const chunk of chunks) {
      res.write(chunk)
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    res.end()
  })
  const messages = stdout.trim().split("\n").map(line => JSON.parse(line))
  expect(messages).toEqual([
    { jsonrpc: "2.0", id: 1, result: { a: 1 } },
    { jsonrpc: "2.0", id: 2, result: { b: 2 } },
    { jsonrpc: "2.0", id: 3, result: { c: 3 } },
    { jsonrpc: "2.0", id: 4, result: { d: "trailing" } },
  ])
})

test("streams a 4 MB SSE event in 4 KB chunks in linear time", async () => {
  const payload = "x".repeat(4 * 1024 * 1024)
  const frame = Buffer.from(`event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"blob":"${payload}"}}\n\n`)
  const started = performance.now()
  const stdout = await runBridge(async res => {
    const step = 4096
    for (let i = 0; i < frame.byteLength; i += step) {
      if (!res.write(frame.subarray(i, i + step))) await once(res, "drain")
    }
    res.end()
  })
  const elapsed = performance.now() - started
  const parsed = JSON.parse(stdout.trim())
  expect(parsed.id).toBe(1)
  expect(parsed.result.blob.length).toBe(payload.length)
  expect(parsed.result.blob).toBe(payload)
  expect(elapsed).toBeLessThan(5000)
})

test("forwards a request with U+2028 and U+2029 whole and keeps them in the reply", async () => {
  const note = "before\u2028middle\u2029after é"
  const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { note } })
  const bodies: string[] = []
  const stdout = await runBridge((res, body) => {
    bodies.push(body)
    res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: JSON.parse(body).params })}\n\n`)
  }, request + "\r\n")
  expect(bodies).toEqual([request])
  expect(JSON.parse(stdout)).toEqual({ jsonrpc: "2.0", id: 1, result: { note } })
})
