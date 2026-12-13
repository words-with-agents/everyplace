import { serveTools } from "../mcp-stdio.mjs"
import { localUsage } from "./index.mjs"

const date = { type: "string", description: "Inclusive UTC day, YYYY-MM-DD" }
const getUsage = {
  name: "get_local_usage",
  description: "Read this account's local history across all projects. Returns up to 50 daily totals and 50 events per page. Follow nextPage.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      from: date, to: date, page: { type: "integer", minimum: 1, maximum: 1_000_000 },
      sampleSkills: { type: "boolean", description: "Return only the first of every three calls per skill with adjacent activity, an execution assessment and optional current skill checks. Completion does not establish task success. Up to 50 samples per page." },
    },
  },
}
const share = {
  name: "share_usage",
  description: "With approval, send changed daily totals and names from all projects for the last 30 UTC days to the paired workspace.",
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}

// A local client can neither select a filesystem path nor choose the upload destination.
export async function serveUsage(input, output, where, upload) {
  const tools = upload ? [getUsage, share] : [getUsage]
  return serveTools(input, output, "everyplace-usage", tools, async (tool, args) => {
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
  })
}
