export const MAX_TOOL_LIST_BYTES = 2 * 1024 ** 2

const rank = { error: 0, warn: 1, info: 2 } as const
type Severity = keyof typeof rank

// Checks a tools/list the user saved, so it never reaches the server or tests its sign-in.
// is-mcp-ok loads on demand to keep it out of the Connections bundle.
export async function checkToolListFile(text: string, serverName?: string) {
  if (text.length > MAX_TOOL_LIST_BYTES) throw new Error("Choose a file under 2 MB.")
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch {
    throw new Error("This file is not JSON. Save the server's tools/list response as a .json file.")
  }
  const { checkMcpToolList, normalizeToolList, mcpDocsUrl, MCP_CLIENT_LABELS } = await import("is-mcp-ok")
  const { tools } = normalizeToolList(input)
  const rows = checkMcpToolList(input, { serverName })
    .map(d => ({
      code: d.code,
      severity: d.severity as Severity,
      tool: d.tool,
      brief: d.brief,
      fix: d.fix,
      clients: d.clients.map(client => MCP_CLIENT_LABELS[client]),
      docs: mcpDocsUrl(d.code),
    }))
    .toSorted((a, b) => rank[a.severity] - rank[b.severity])
  const counts = { error: 0, warn: 0, info: 0 }
  for (const row of rows) counts[row.severity]++
  return { tools: tools.length, counts, rows }
}

export type ToolListCheck = Awaited<ReturnType<typeof checkToolListFile>>
