import { createInterface } from "node:readline"
import { localUsage } from "./index.mjs"

const date = { type: "string", description: "Inclusive UTC day, YYYY-MM-DD" }
const getUsage = {
  name: "get_local_usage",
  description: "Read this account's local history across all projects. Returns up to 50 daily totals and 50 events per page. Follow nextPage.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: { from: date, to: date, page: { type: "integer", minimum: 1, maximum: 1_000_000 } },
  },
}
const share = {
  name: "share_usage",
  description: "With approval, send changed daily totals and names from all projects for the last 30 UTC days to the paired workspace.",
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}

const error = (code, message) => ({ error: { code, message } })
const versions = ["2025-11-25", "2025-06-18"]

// A local client can neither select a filesystem path nor choose the upload destination.
export async function serveUsage(input, output, where, upload) {
  const tools = upload ? [getUsage, share] : [getUsage]
  async function handle({ method, params }) {
    if (method === "initialize") return { result: {
      protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0], capabilities: { tools: {} },
      serverInfo: { name: "loadout-usage", version: "1.0.0" },
    } }
    if (method === "ping") return { result: {} }
    if (method === "tools/list") return { result: { tools } }
    if (method !== "tools/call") return error(-32601, "Method not found")
    const tool = tools.find(t => t.name === params?.name)
    const args = params?.arguments ?? {}
    if (!tool || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(k => !Object.hasOwn(tool.inputSchema.properties, k)))
      return error(-32602, "Unknown tool or invalid arguments")
    try {
      let value
      if (tool === share) {
        await upload()
        value = { synced: true }
      } else {
        value = await localUsage(where, { page: 1, ...args })
      }
      return { result: { content: [{ type: "text", text: JSON.stringify(value) }] } }
    } catch {
      return { result: { isError: true, content: [{ type: "text", text: tool === share ? "Could not share usage. Check pairing." : "Check the date range, page and local usage files." }] } }
    }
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
