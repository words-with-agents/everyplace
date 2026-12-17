import { statfsSync } from "node:fs"
import { homedir } from "node:os"
import { scan, summarize } from "whatfrees"
import { diskCategories } from "./disk-categories.mjs"

// Keep paths, commands and evidence in this process. Report only aggregate bounds and counts.
const report = await scan({ all: true, cache: false, budget: 5 })
const summary = summarize(report)
const { verdicts: { safe }, complete } = summary
const mirrors = report.entries.filter(entry => entry.source === "fleetjobs-mirrors").length
const { blocks, bsize } = statfsSync(homedir())
const disk = { atLeast: safe.atLeast, atMost: safe.atMost, entries: safe.entries, complete, mirrors, total: blocks * bsize, categories: diskCategories(summary) }
process.stdout.write(JSON.stringify(disk), () => process.exit())
