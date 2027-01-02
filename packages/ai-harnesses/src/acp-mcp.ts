/**
 * ACP agents without HTTP MCP support can run this bridge on the same host as
 * the agent. Only the server environment carries the endpoint and bearer token.
 */
import type { McpServer } from "@agentclientprotocol/sdk/unstable"
import type { OpenOptions } from "./shared.js"

const bridge = String.raw`
const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  authorization: process.env.MCP_AUTHORIZATION,
}
// node:readline also splits at U+2028 and U+2029, which JSON allows inside strings.
async function eachLine(source, handle) {
  const decoder = new TextDecoder()
  let partial = []
  const finish = tail => {
    partial.push(tail)
    const line = partial.join("")
    partial = []
    handle(line.endsWith("\r") ? line.slice(0, -1) : line)
  }
  const feed = text => {
    let start = 0
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      finish(text.slice(start, end))
      start = end + 1
    }
    if (start < text.length) partial.push(text.slice(start))
  }
  for await (const chunk of source) feed(decoder.decode(chunk, { stream: true }))
  feed(decoder.decode())
  if (partial.length) finish("")
}
async function forward(line) {
  const request = JSON.parse(line)
  try {
    const response = await fetch(process.env.MCP_ENDPOINT, { method: "POST", headers, body: line, redirect: "error" })
    if (!response.ok) throw new Error("MCP HTTP " + response.status)
    const session = response.headers.get("mcp-session-id")
    if (session) headers["mcp-session-id"] = session
    if (response.status === 202 || !response.body) return
    const deliver = message => {
      if (request.method === "initialize" && message.result?.protocolVersion) headers["mcp-protocol-version"] = message.result.protocolVersion
      console.log(JSON.stringify(message))
    }
    if (!response.headers.get("content-type")?.includes("text/event-stream")) return deliver(await response.json())
    const dataLines = []
    const flush = () => {
      if (!dataLines.length) return
      const data = dataLines.join("\n")
      dataLines.length = 0
      if (data) deliver(JSON.parse(data))
    }
    await eachLine(response.body, line => {
      if (line === "") flush()
      else if (line.startsWith("data:")) dataLines.push(line.slice(5))
    })
    flush()
  } catch (error) {
    if (request.id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: error.message } }))
  }
}
await eachLine(process.stdin, line => { if (line.trim()) void forward(line) })
`

export async function mcpServers(options: OpenOptions, http: boolean): Promise<McpServer[]> {
  const server = await options.mcp?.()
  if (!server) return []
  const { name = "tools", endpoint, authorizationHeader } = server
  if (http) return [{ type: "http", name, url: endpoint, headers: [{ name: "Authorization", value: authorizationHeader }] }]
  return [{
    name, command: "node", args: ["--input-type=module", "-e", bridge],
    env: [{ name: "MCP_ENDPOINT", value: endpoint }, { name: "MCP_AUTHORIZATION", value: authorizationHeader }],
  }]
}
