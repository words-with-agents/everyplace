// Runs scripts for the gateway's `execute`. Keeps up to four warm worker threads with the compiled
// QuickJS WebAssembly module across calls while each run gets a fresh runtime and context.
// Any timeout, worker error, or abnormal exit terminates the thread so untrusted code cannot
// hold the gateway or leak state between runs.
import { Worker } from "node:worker_threads"

export const MAX_SOURCE = 16_384
export const MAX_READS = 30
export const MAX_OUTPUT = 65_536
export const MAX_INPUT = 65_536
const RUN_MS = 2000
const IDLE_MS = 120_000
const CANCEL_MS = 200
const MAX_WARM = 4
const WORKER_URL = new URL("./gateway-code-worker.mjs", import.meta.url)

const warm = []
let active = 0
let nextRunId = 0

function spawnWorker() {
  // The engine loads inside the worker, so a gateway that never runs a script pays nothing.
  return new Worker(WORKER_URL, {
    // Flags meant for the gateway's own process, which a worker may refuse.
    execArgv: [],
    // The thread's own heap is bounded too: a script can make it busy by calling call() in a loop.
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 },
  })
}

function removeSlot(slot) {
  const index = warm.indexOf(slot)
  if (index === -1) return false
  warm.splice(index, 1)
  clearTimeout(slot.timer)
  slot.worker.off("error", slot.onDead)
  slot.worker.off("exit", slot.onDead)
  if (slot.onReady) slot.worker.off("message", slot.onReady)
  return true
}

function takeWarm() {
  const slot = warm.pop()
  if (!slot) return null
  clearTimeout(slot.timer)
  slot.worker.off("error", slot.onDead)
  slot.worker.off("exit", slot.onDead)
  if (slot.onReady) slot.worker.off("message", slot.onReady)
  slot.worker.ref()
  return { worker: slot.worker, fresh: !slot.ready }
}

function parkWarm(worker, ready = true) {
  if (warm.length >= MAX_WARM) {
    void worker.terminate()
    return
  }
  const slot = { worker, ready, timer: null, onDead: null, onReady: null }
  slot.onDead = () => {
    removeSlot(slot)
  }
  if (!ready) {
    slot.onReady = message => {
      if (!message?.ready) {
        if (removeSlot(slot)) void worker.terminate()
        return
      }
      slot.ready = true
      worker.off("message", slot.onReady)
      slot.onReady = null
    }
    worker.on("message", slot.onReady)
  }
  worker.on("error", slot.onDead)
  worker.on("exit", slot.onDead)
  // An idle worker never prevents the CLI or gateway from exiting.
  worker.unref()
  slot.timer = setTimeout(() => {
    if (!removeSlot(slot)) return
    void worker.terminate()
  }, IDLE_MS)
  slot.timer.unref()
  warm.push(slot)
}

export function prewarmWorker() {
  if (warm.length > 0 || active >= MAX_WARM) return false
  parkWarm(spawnWorker(), false)
  return true
}

export async function closeWarm() {
  const slots = warm.splice(0)
  await Promise.all(slots.map(slot => {
    clearTimeout(slot.timer)
    slot.worker.off("error", slot.onDead)
    slot.worker.off("exit", slot.onDead)
    if (slot.onReady) slot.worker.off("message", slot.onReady)
    return slot.worker.terminate()
  }))
}

function encodeResult(result, preStructuredJson) {
  if (result && typeof result === "object" && !Array.isArray(result)
      && result.content !== undefined && result.structuredContent !== undefined) {
    const keys = Object.keys(result)
    if (keys.length === 2 && Object.hasOwn(result, "content") && Object.hasOwn(result, "structuredContent")) {
      const structuredJson = preStructuredJson !== undefined ? preStructuredJson : JSON.stringify(result.structuredContent)
      if (structuredJson !== undefined) {
        const c = result.content
        const block = Array.isArray(c) && c.length === 1 ? c[0] : null
        const blockKeys = block && typeof block === "object" && !Array.isArray(block) ? Object.keys(block) : null
        const sameText = blockKeys !== null && blockKeys.length === 2
          && blockKeys[0] === "type" && blockKeys[1] === "text"
          && block.type === "text" && typeof block.text === "string"
          && block.text === structuredJson
        const reversed = keys[0] === "structuredContent"
        if (sameText) return { split: { structuredJson, sameText: true, reversed } }
        const contentJson = JSON.stringify(c)
        if (contentJson !== undefined) return { split: { contentJson, structuredJson, sameText: false, reversed } }
      }
    }
  }
  return { result: JSON.stringify(result) }
}

/**
 * `read(path, input, position)` resolves to `{ result }` or `{ reply }`. A reply ends the run and
 * is returned as it is, so a script can neither catch a refused read nor learn why it was refused.
 * Returns `{ reply }`, `{ stopped: message }` or `{ text }` with the script's value as JSON.
 */
export async function runScript(code, read, { runMs = RUN_MS } = {}) {
  const taken = takeWarm()
  const fresh = !taken || taken.fresh
  const worker = taken ? taken.worker : spawnWorker()
  active++

  const runId = ++nextRunId
  let left = runMs
  // Messages wait here until the loop below asks for one, so a script that finishes at once is not missed.
  const inbox = []
  let wake
  let broken = false
  const push = message => {
    inbox.push(message)
    if (wake) {
      const resolve = wake
      wake = undefined
      resolve()
    }
  }
  const onDead = () => {
    broken = true
    push({ stopped: "The script stopped: it ran out of memory or stack." })
  }
  worker.on("message", push)
  // The engine ends the thread when a script overruns it. After a normal end the result is already ahead in the inbox.
  worker.on("error", onDead)
  worker.on("exit", onDead)

  // Time counts only while the script has control, not while the engine loads or a read is in flight.
  const turn = async (timed, limit = left) => {
    if (!inbox.length) {
      const began = performance.now()
      let timer
      await new Promise(resolve => {
        wake = resolve
        if (timed) timer = setTimeout(resolve, limit)
      })
      wake = undefined
      clearTimeout(timer)
      if (timed) left -= performance.now() - began
    }
    if (timed && left <= 0) {
      broken = true
      return { stopped: "The script ran for more than 2 seconds." }
    }
    return inbox.shift() ?? { stopped: "The script ran for more than 2 seconds." }
  }

  let reusable = false
  try {
    if (fresh) {
      const ready = await turn(false)
      if (!ready.ready) return { stopped: "The script engine could not start." }
    }
    worker.postMessage({ id: runId, code })
    let message = await turn(true)
    for (let reads = 1; message.read; reads++) {
      const outcome = await read(message.read.path, message.read.input, reads)
      if (outcome.reply) {
        if (!broken) {
          worker.postMessage({ id: runId, cancel: true })
          const ack = await turn(true, Math.min(left, CANCEL_MS))
          if (!broken && ack.id === runId && ack.cancelled && !ack.recycle) reusable = true
        }
        return outcome
      }
      worker.postMessage({ id: runId, ...encodeResult(outcome.result, outcome.structuredJson) })
      message = await turn(true)
    }
    if (!broken && message.id === runId && !message.recycle) reusable = true
    return message.text !== undefined ? { text: message.text } : { stopped: message.stopped }
  } finally {
    active--
    worker.off("message", push)
    worker.off("error", onDead)
    worker.off("exit", onDead)
    if (reusable && !broken) parkWarm(worker)
    else await worker.terminate()
  }
}
