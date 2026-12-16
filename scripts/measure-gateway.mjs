// Measures how a headless Claude agent answers documentation questions through one Everyplace gateway.
//   node scripts/measure-gateway.mjs --cli <cli/bin/everyplace.mjs> --label old --runs 3 --out <file> [--task <id>]... [--parallel 2] [--scratch <dir>]
//   node scripts/measure-gateway.mjs --compare <old.json> <new.json>
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"

const tasksFile = new URL("./measure-gateway.tasks.json", import.meta.url)
const timeoutMs = 5 * 60_000
const prefix = "mcp__everyplace__"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    cli: { type: "string" },
    label: { type: "string" },
    runs: { type: "string", default: "3" },
    out: { type: "string" },
    task: { type: "string", multiple: true },
    parallel: { type: "string", default: "1" },
    scratch: { type: "string", default: tmpdir() },
    compare: { type: "boolean" },
  },
})

const normalize = text => text.toLowerCase().replace(/[`"'*]/g, "").replace(/\s+/g, " ").trim().replace(/\.$/, "")

function matches(expected, answer) {
  if (answer === undefined) return false
  if (expected.type === "number") return Number(answer.replace(/[,_\s]/g, "").match(/-?\d+(\.\d+)?/)?.[0]) === expected.value
  if (expected.type === "regex") return new RegExp(expected.value, "i").test(normalize(answer))
  return normalize(answer) === normalize(expected.value)
}

// Counts one stream-json transcript: gateway requests by tool, characters returned, errors and retries.
function count(lines) {
  const events = lines.map(line => JSON.parse(line))
  const init = events.find(event => event.type === "system" && event.subtype === "init")
  const result = events.find(event => event.type === "result")
  const names = new Map()
  const requests = {}
  const errors = {}
  let characters = 0
  let retries = 0
  let lastError
  for (const event of events) {
    for (const block of event.message?.content ?? []) {
      if (block.type === "tool_use" && block.name.startsWith(prefix)) {
        const tool = block.name.slice(prefix.length)
        names.set(block.id, tool)
        requests[tool] = (requests[tool] ?? 0) + 1
        if (lastError === tool) retries++
        lastError = undefined
      }
      if (block.type === "tool_result" && names.has(block.tool_use_id)) {
        const tool = names.get(block.tool_use_id)
        const content = typeof block.content === "string" ? [{ text: block.content }] : block.content ?? []
        characters += content.reduce((sum, part) => sum + (part.text?.length ?? 0), 0)
        if (block.is_error) {
          errors[tool] = (errors[tool] ?? 0) + 1
          lastError = tool
        }
      }
    }
  }
  const usage = result?.usage ?? {}
  const text = result?.result ?? ""
  return {
    apiKeySource: init?.apiKeySource,
    model: init?.model,
    gatewayTools: init?.tools.filter(tool => tool.startsWith(prefix)).map(tool => tool.slice(prefix.length)),
    requests,
    totalRequests: Object.values(requests).reduce((a, b) => a + b, 0),
    characters,
    errors,
    totalErrors: Object.values(errors).reduce((a, b) => a + b, 0),
    retries,
    inputTokens: usage.input_tokens ?? 0,
    cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    turns: result?.num_turns,
    resultError: result ? result.is_error : true,
    answer: text.match(/ANSWER:\s*(.+)\s*$/i)?.[1].trim(),
  }
}

function runOnce(task, run, config) {
  const dir = mkdtempSync(join(config.scratch, `${task.id}-${run}-`))
  const codexHome = join(dir, "codex-home")
  const cwd = join(dir, "cwd")
  for (const path of [codexHome, cwd, join(dir, "everyplace-home")]) mkdirSync(path)
  writeFileSync(join(codexHome, "config.toml"), `[mcp_servers.docs]\nurl = "${config.tasks.server}"\n`)
  const gateway = ["gateway", "--codex-home", codexHome, ...config.tasks.allow.flatMap(path => ["--allow", path])]
  writeFileSync(join(dir, "mcp.json"), JSON.stringify({
    mcpServers: { everyplace: { command: process.execPath, args: [config.cli, ...gateway], env: { EVERYPLACE_HOME: join(dir, "everyplace-home") } } },
  }))
  // Keep only the login: no parent session variables, no user or project settings, CLAUDE.md, hooks or memory.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|ANTHROPIC)/.test(key) || key === "CLAUDE_CONFIG_DIR"))
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1"
  const args = [
    "-p", config.tasks.prompt.replace("{question}", task.question),
    "--model", "sonnet", "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", join(dir, "mcp.json"), "--allowedTools", "mcp__everyplace",
    "--no-session-persistence", "--output-format", "stream-json", "--verbose",
  ]
  const started = performance.now()
  return new Promise(done => {
    const child = spawn("claude", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM") }, timeoutMs)
    child.stdout.on("data", chunk => stdout += chunk)
    child.stderr.on("data", chunk => stderr += chunk)
    child.on("close", code => {
      clearTimeout(timer)
      writeFileSync(join(dir, "transcript.jsonl"), stdout)
      const counted = count(stdout.split("\n").filter(line => line.startsWith("{")))
      const right = !timedOut && matches(task.answer, counted.answer)
      const failure = timedOut ? "timeout" : code ? `exit ${code}: ${stderr.trim().slice(-300)}` : right ? undefined : "wrong answer"
      done({ task: task.id, run, wallMs: Math.round(performance.now() - started), ...counted, right, failure })
    })
  })
}

async function measure() {
  const raw = readFileSync(tasksFile)
  const tasks = JSON.parse(raw)
  const cli = resolve(values.cli)
  const config = { tasks, cli, scratch: mkdtempSync(join(resolve(values.scratch), `measure-${values.label}-`)) }
  const selected = tasks.tasks.filter(task => !values.task || values.task.includes(task.id))
  console.log(`Transcripts go to ${config.scratch}`)
  const jobs = Array.from({ length: Number(values.runs) }, (_, run) => selected.map(task => ({ task, run }))).flat()
  const git = args => execFileSync("git", ["-C", dirname(dirname(cli)), ...args], { encoding: "utf8" }).trim()
  const output = {
    label: values.label,
    cli: { head: git(["rev-parse", "HEAD"]), commit: git(["log", "-1", "--format=%H", "--", "."]), dirty: git(["status", "--porcelain", "--", "."]) !== "" },
    claude: execFileSync("claude", ["--version"], { encoding: "utf8" }).trim(),
    tasksSha256: createHash("sha256").update(raw).digest("hex"),
    startedAt: new Date().toISOString(),
    runs: [],
  }
  const workers = Array.from({ length: Math.min(Number(values.parallel), 2) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const result = await runOnce(job.task, job.run, config)
      if (result.apiKeySource !== "none") throw new Error(`Stopped: run used API key source ${result.apiKeySource}, not the subscription login.`)
      output.runs.push(result)
      writeFileSync(values.out, JSON.stringify(output, null, 2) + "\n")
      console.log(`${result.task} #${result.run}: ${result.right ? "right" : result.failure} in ${result.wallMs} ms, ${result.totalRequests} requests, ${result.characters} chars`)
    }
  })
  await Promise.all(workers)
  output.finishedAt = new Date().toISOString()
  output.runs.sort((a, b) => a.task.localeCompare(b.task) || a.run - b.run)
  writeFileSync(values.out, JSON.stringify(output, null, 2) + "\n")
}

const median = numbers => {
  const sorted = numbers.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function compare(files) {
  const arms = files.map(file => JSON.parse(readFileSync(file, "utf8")))
  const metrics = {
    "gateway requests": run => run.totalRequests,
    "characters returned to the agent": run => run.characters,
    "input tokens (incl. cache)": run => run.inputTokens + run.cacheCreationTokens + run.cacheReadTokens,
    "output tokens": run => run.outputTokens,
    "wall time (s)": run => run.wallMs / 1000,
    "tool errors": run => run.totalErrors,
    retries: run => run.retries,
  }
  console.log(`| Median per run | ${arms.map(arm => `${arm.label} (${arm.cli.commit.slice(0, 7)})`).join(" | ")} |`)
  console.log(`| --- |${arms.map(() => " ---: |").join("")}`)
  for (const [name, pick] of Object.entries(metrics)) console.log(`| ${name} | ${arms.map(arm => median(arm.runs.map(pick))).join(" | ")} |`)
  // Most runs have no error, so the median hides them.
  console.log(`| runs with a tool error | ${arms.map(arm => `${arm.runs.filter(run => run.totalErrors).length}/${arm.runs.length}`).join(" | ")} |`)
  console.log(`| right answers | ${arms.map(arm => `${arm.runs.filter(run => run.right).length}/${arm.runs.length}`).join(" | ")} |`)
  const ids = [...new Set(arms.flatMap(arm => arm.runs.map(run => run.task)))]
  console.log(`\n| Task: median requests, characters, right | ${arms.map(arm => arm.label).join(" | ")} |`)
  console.log(`| --- |${arms.map(() => " --- |").join("")}`)
  for (const id of ids) {
    console.log(`| ${id} | ${arms.map(arm => {
      const runs = arm.runs.filter(run => run.task === id)
      return `${median(runs.map(run => run.totalRequests))}, ${median(runs.map(run => run.characters))}, ${runs.filter(run => run.right).length}/${runs.length}`
    }).join(" | ")} |`)
  }
  if (new Set(arms.map(arm => arm.tasksSha256)).size > 1) console.log("\nThe arms used different task files.")
  console.log("\nFailures:")
  for (const arm of arms) {
    for (const run of arm.runs.filter(run => run.failure)) console.log(`- ${arm.label} ${run.task} #${run.run}: ${run.failure}, answer ${JSON.stringify(run.answer)}`)
  }
}

if (values.compare) compare(positionals)
else await measure()
