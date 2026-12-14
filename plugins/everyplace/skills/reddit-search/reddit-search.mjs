#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs"

function gatewayMetadata(result) {
  if (result?.isError || !Array.isArray(result?.content) || result.content.length !== 1) return null
  const [block] = result.content
  if (block?.type !== "text" || typeof block.text !== "string") return null
  try { return JSON.parse(block.text) } catch { return null }
}

function unavailable(reason, candidate) {
  return { ok: false, reason, ...(candidate ? { candidate } : {}) }
}

export function checkDiscovery(searchResult, describeResult) {
  const tools = gatewayMetadata(searchResult)
  if (!Array.isArray(tools)) return unavailable("The local Everyplace gateway search result is missing or invalid.")
  const candidates = tools.filter(tool => {
    if (typeof tool?.path !== "string" || !/^[a-z0-9_-]+\.[a-z0-9_-]+$/i.test(tool.path)) return false
    const [server, name] = tool.path.split(".")
    return /reddit/i.test(server) && !/reddit[-_]?ads/i.test(tool.path) && /search/i.test(name)
  })
  if (!candidates.length) return unavailable("No Reddit search tool is available in this local Everyplace gateway profile.")
  if (candidates.length > 1) return unavailable("More than one Reddit search candidate is available; none was selected.")
  const [{ path }] = candidates
  const details = gatewayMetadata(describeResult)
  if (details?.path !== path || details.inputSchema?.type !== "object") {
    return unavailable("No matching gateway describe result with an input schema.", path)
  }
  return unavailable("No verified public-only Reddit provider is supported. A tool description and input schema do not prove that its results are public.", path)
}

function isEntryPoint() {
  if (import.meta.main !== undefined) return import.meta.main
  if (!process.argv[1]) return false
  try { return realpathSync(process.argv[1]) === import.meta.filename } catch { return false }
}

if (isEntryPoint()) {
  const [command, searchFile, describeFile, ...extra] = process.argv.slice(2)
  if (command !== "check" || !searchFile || extra.length) {
    console.error("Usage: node reddit-search.mjs check <search.json> [describe.json]")
    process.exitCode = 2
  } else {
    try {
      const read = file => JSON.parse(readFileSync(file, "utf8"))
      const result = checkDiscovery(read(searchFile), describeFile ? read(describeFile) : undefined)
      console.log(JSON.stringify(result, null, 2))
    } catch {
      console.log(JSON.stringify(unavailable("Could not read the gateway metadata as JSON.")))
    }
    process.exitCode = 1
  }
}
