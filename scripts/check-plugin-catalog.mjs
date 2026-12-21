import { appendFile, writeFile } from "node:fs/promises"
import { fetchCatalogUpdate } from "../shared/plugin-catalog.ts"
import { inspectCatalog, unresolvedApps } from "./plugin-catalog.mjs"

const rows = ["| Plugin | Provider | Verified step |", "| --- | --- | --- |"]
let problems = 0
let complete = true
try {
  const previous = await fetchCatalogUpdate()
  const catalog = await inspectCatalog((id, provider, result, failed) => {
    if (failed) problems++
    if (failed && id === "directory") complete = false
    const row = `| ${id} | ${provider} | ${failed ? "⚠ " : ""}${result} |`
    console.log(row)
    rows.push(row)
  }, { previous })
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(catalog, null, 2) + "\n")
  if (complete && process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, "research=" + unresolvedApps(catalog).join(",") + "\n")
  }
  if (problems) process.exitCode = 1
} finally {
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, rows.join("\n") + "\n")
}
