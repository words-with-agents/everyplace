const MAX_TOOL_LIST_BYTES = 2 * 1024 ** 2

// Check only the saved tool list, even if the file also contains recorded calls.
export async function checkToolListFile(file: Blob, serverName?: string) {
  if (file.size > MAX_TOOL_LIST_BYTES) throw new Error("Choose a file under 2 MB.")
  const text = await file.text()
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch {
    throw new Error("This file is not JSON. Save the server's tools/list response as a .json file.")
  }
  if (import.meta.server) throw new Error("Tool list checks run in the browser.")
  const { mcpReport, normalizeToolList } = await import("is-mcp-ok")
  return mcpReport(normalizeToolList(input), { serverName })
}
