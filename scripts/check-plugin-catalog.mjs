import { appendFile, writeFile } from "node:fs/promises"
import local from "../public/executor-catalog.json" with { type: "json" }
import { fetchCatalogUpdate } from "../shared/plugin-catalog.ts"
import { inspectCatalog } from "./plugin-catalog.mjs"

const rows = ["| Plugin | Provider | Verified step |", "| --- | --- | --- |"]
let problems = 0
try {
  const previous = await fetchCatalogUpdate()
  const catalog = await inspectCatalog(local, (id, provider, result, failed) => {
    if (failed) problems++
    const row = `| ${id} | ${provider} | ${failed ? "⚠ " : ""}${result} |`
    console.log(row)
    rows.push(row)
  }, { previous })
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(catalog, null, 2) + "\n")
  if (problems) process.exitCode = 1
} finally {
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, rows.join("\n") + "\n")
}
