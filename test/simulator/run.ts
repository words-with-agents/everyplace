import { spawn } from "node:child_process"
import { parseArgs } from "node:util"
import { loadCli } from "./process.ts"
import { runWorld } from "./world.ts"

/**
 * Runs one world, or with `--worlds` that many from `--seed` on, each in its own process and `--workers` at a time.
 * `--cli` and `--previous` are folders that hold a `cli` folder: the CLI to test, and the one that some computers still
 * run. It prints the last `--tail` events before a broken promise and exits with 1.
 */
const { values } = parseArgs({ options: {
  seed: { type: "string", default: "1" }, days: { type: "string", default: "365" }, computers: { type: "string", default: "10" },
  cli: { type: "string", default: "." }, previous: { type: "string" }, tail: { type: "string", default: "25" },
  stories: { type: "boolean", default: false }, worlds: { type: "string" }, workers: { type: "string", default: "4" },
} })
const started = performance.now()
const seed = Number(values.seed)

async function one() {
  const at = (folder: string) => loadCli(new URL(`${folder}/cli/`, `file://${process.cwd()}/`))
  const cli = await at(values.cli)
  const previous = values.previous ? await at(values.previous) : undefined
  const { broken, trace, count, events, day } = await runWorld({ seed, days: Number(values.days), computers: Number(values.computers), cli, previous, stories: values.stories })
  if (broken) for (const line of events.slice(-Number(values.tail))) console.log(line)
  console.log(JSON.stringify({ seed, trace, day, seconds: seconds(), broken: broken && `${broken.promise}: ${broken.message}`, count }))
  if (broken) process.exitCode = 1
}

const seconds = () => Math.round((performance.now() - started) / 1000)

async function many(worlds: number) {
  const { worlds: _, workers, seed: __, ...rest } = values
  const args = Object.entries(rest).flatMap(([name, value]) => value === undefined || value === false ? [] : value === true ? [`--${name}`] : [`--${name}`, value])
  const total: Record<string, number> = {}
  let next = seed
  let broken = 0
  await Promise.all(Array.from({ length: Number(workers) }, async () => {
    while (next < seed + worlds) {
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", import.meta.filename, "--seed", String(next++), ...args], { stdio: ["ignore", "pipe", "inherit"] })
      let output = ""
      for await (const chunk of child.stdout) output += chunk
      const result = output.trim().split("\n").at(-1)!
      console.log(result.startsWith("{") ? result.replace(/,"count".*/, "}") : `A world did not finish: ${child.spawnargs.join(" ")}`)
      if (!result.startsWith("{") || JSON.parse(result).broken) broken++
      else for (const [name, count] of Object.entries(JSON.parse(result).count as Record<string, number>)) total[name] = (total[name] ?? 0) + count
    }
  }))
  console.log(JSON.stringify({ worlds, computers: worlds * Number(values.computers), days: Number(values.days), broken, seconds: seconds(), count: total }))
  if (broken) process.exitCode = 1
}

if (values.worlds) await many(Number(values.worlds))
else await one()
