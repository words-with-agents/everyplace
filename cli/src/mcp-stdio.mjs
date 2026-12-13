import { createInterface } from "node:readline"

const error = (code, message) => ({ error: { code, message } })
const versions = ["2025-11-25", "2025-06-18"]

export async function serveTools(input, output, name, tools, call) {
  async function handle({ method, params }) {
    if (method === "initialize") return { result: {
      protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0], capabilities: { tools: {} },
      serverInfo: { name, version: "1.0.0" },
    } }
    if (method === "ping") return { result: {} }
    if (method === "tools/list") return { result: { tools } }
    if (method !== "tools/call") return error(-32601, "Method not found")
    const tool = tools.find(t => t.name === params?.name)
    const args = params?.arguments === undefined ? {} : params.arguments
    if (!tool || !args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(k => !Object.hasOwn(tool.inputSchema.properties, k)))
      return error(-32602, "Unknown tool or invalid arguments")
    return call(tool, args)
  }

  const lines = createInterface({ input, crlfDelay: Infinity })
  for await (const line of lines) {
    let request
    try {
      request = JSON.parse(line)
    } catch {
      output.write(JSON.stringify({ jsonrpc: "2.0", id: null, ...error(-32700, "Parse error") }) + "\n")
      continue
    }
    const valid = request?.jsonrpc === "2.0" && typeof request.method === "string"
    if (valid && request.id === undefined) continue
    const reply = valid && ["number", "string"].includes(typeof request.id)
      ? { id: request.id, ...await handle(request) }
      : { id: null, ...error(-32600, "Invalid Request") }
    await new Promise(resolve => output.write(JSON.stringify({ jsonrpc: "2.0", ...reply }) + "\n", resolve))
  }
}
