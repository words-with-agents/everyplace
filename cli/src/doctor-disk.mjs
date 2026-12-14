import { scan, summarize } from "whatfrees"

// Keep paths, commands and evidence in this process. Report only aggregate bounds and counts.
const report = await scan({ all: true, cache: false, budget: 5 })
const { verdicts: { safe }, complete } = summarize(report)
const mirrors = report.entries.filter(entry => entry.source === "fleetjobs-mirrors").length
process.stdout.write(JSON.stringify({ atLeast: safe.atLeast, atMost: safe.atMost, entries: safe.entries, complete, mirrors }), () => process.exit())
