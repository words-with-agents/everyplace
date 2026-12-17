#!/usr/bin/env node
import { parseArgs } from "node:util"
import { sessionSearch } from "./index.mjs"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { project: { type: "string" }, help: { type: "boolean", short: "h" } },
})
if (values.help || !values.project || positionals.length !== 1) {
  console.log('ai-session-index --project <directory> "search phrase"')
  if (!values.help) process.exitCode = 1
} else {
  const search = sessionSearch({ project: values.project })
  console.log(JSON.stringify(search({ query: positionals[0] })))
}
