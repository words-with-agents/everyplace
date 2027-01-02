import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { setImmediate } from "node:timers/promises"
import { parseArgs } from "node:util"
import { applyContext, contextBudget, prepareContext } from "@everyplace/ai-context"
import { jsonLines } from "./json-lines.mjs"

const contextUsage = "everyplace context <snapshot.json> [--prepare | --apply <prepared.json>] or everyplace context --watch"
const handoffUsage = "everyplace handoff [--environment <id> [--project <id>]] [--prompt-file <path>]"

// A local extractive summary. Keep recent turns whole and never call a model with the user's history.
function recent({ messages, maxBytes }) {
  const lines = []
  for (const { role, text } of messages.reverse()) {
    const line = role + ": " + text
    const bytes = Buffer.byteLength(line) + (lines.length ? 1 : 0)
    if (bytes > maxBytes) break
    lines.push(line)
    maxBytes -= bytes
  }
  if (!lines.length) throw new Error("The latest message does not fit in the context budget.")
  return lines.reverse().join("\n")
}

// Snapshots on stdin supersede unfinished work. Only the latest result stays in memory.
async function watch(input, log) {
  let controller, pending, cached
  const lines = jsonLines(input)
  try {
    for await (const line of lines) {
      controller?.abort()
      let snapshot
      try {
        snapshot = JSON.parse(line)
      } catch {
        cached = undefined
        log(JSON.stringify({ state: "error", message: "Invalid snapshot JSON." }))
        continue
      }
      if (cached) {
        try {
          if (contextBudget(snapshot).shouldPrepare) applyContext(snapshot, cached)
          else cached = undefined
        } catch {
          cached = undefined
        }
      }
      if (cached) {
        log(JSON.stringify({ state: "reused", prepared: cached }))
        continue
      }
      controller = new AbortController()
      const { signal } = controller
      pending = prepareContext(snapshot, async request => {
        await setImmediate(undefined, { signal })
        return recent(request)
      }, { signal }).then(prepared => {
        if (signal.aborted) return
        cached = prepared
        log(JSON.stringify({ state: prepared ? "ready" : "idle", prepared }))
      }, error => {
        if (!signal.aborted) log(JSON.stringify({ state: "error", message: error.message }))
      })
    }
    await pending
  } finally {
    controller?.abort()
    lines.close()
  }
}

export async function context(args, { input, log }) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    watch: { type: "boolean" }, prepare: { type: "boolean" }, apply: { type: "string" }, help: { type: "boolean", short: "h" },
  } })
  if (values.help) log(contextUsage)
  else if (values.watch) {
    if (positionals.length || values.prepare || values.apply) throw new Error(contextUsage)
    await watch(input, log)
  } else {
    if (positionals.length !== 1 || (values.prepare && values.apply)) throw new Error(contextUsage)
    const snapshot = JSON.parse(readFileSync(positionals[0], "utf8"))
    if (values.apply) log(applyContext(snapshot, JSON.parse(readFileSync(values.apply, "utf8"))))
    else if (values.prepare) {
      const prepared = await prepareContext(snapshot, recent, { force: true })
      if (!prepared) throw new Error("The context window has no space for a summary.")
      log(JSON.stringify(prepared))
    } else log(JSON.stringify(contextBudget(snapshot)))
  }
  return 0
}

// T3 alone confirms the destination, moves Git and starts the next turn.
function proposeT3Handoff(call, { environmentId, projectId, continuationPrompt }) {
  if (projectId !== undefined && !environmentId) throw new Error("Specify a machine for this project.")
  for (const value of [environmentId, projectId, continuationPrompt])
    if (value !== undefined && !value.trim()) throw new TypeError("Expected non-empty text.")
  const response = call("t3_thread_handoff", { environmentId, projectId, continuationPrompt })
  const result = response?.structuredContent
  if (response?.isError || result?.state !== "proposed" || result.environmentId !== (environmentId ?? null))
    throw new Error("T3 did not confirm the requested handoff proposal. Check the current thread.")
  return { state: "proposed", environmentId: result.environmentId }
}

export async function handoff(args, { env, log }) {
  const { values } = parseArgs({ args, options: {
    environment: { type: "string" }, project: { type: "string" }, "prompt-file": { type: "string" }, help: { type: "boolean", short: "h" },
  } })
  if (values.help) {
    log(handoffUsage)
    return 0
  }
  if (!env.T3_ACP_MCP_ENDPOINT || !env.T3_ACP_MCP_AUTHORIZATION)
    throw new Error("Run this inside a T3 agent with its authenticated MCP bridge.")
  const proposal = proposeT3Handoff((tool, input) => {
    const result = spawnSync(env.EVERYPLACE_T3 || "t3", ["acp-mcp-call", tool, "-"], {
      env: {
        PATH: env.PATH, HOME: env.HOME,
        T3_ACP_MCP_ENDPOINT: env.T3_ACP_MCP_ENDPOINT, T3_ACP_MCP_AUTHORIZATION: env.T3_ACP_MCP_AUTHORIZATION,
      },
      input: JSON.stringify(input), encoding: "utf8", timeout: 30_000,
    })
    if (result.status !== 0) throw new Error("The T3 bridge failed. Check the thread before retrying.")
    try {
      return JSON.parse(result.stdout)
    } catch {
      throw new Error("Invalid T3 bridge response. Check the thread before retrying.")
    }
  }, {
    environmentId: values.environment, projectId: values.project,
    continuationPrompt: values["prompt-file"] ? readFileSync(values["prompt-file"], "utf8") : undefined,
  })
  log(JSON.stringify(proposal))
  return 0
}
