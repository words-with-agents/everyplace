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
const EXPIRED = "The script did not finish within the 45 seconds one request has. Retry with fewer reads in one script."
const OVERRAN = "The script ran for more than 2 seconds."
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
 * `deadline` is when the request ends, on the `performance.now()` clock. `read` has to end by then itself, so its
 * reply can name the read that was too slow.
 * Returns `{ reply }`, `{ stopped: message }` or `{ text }` with the script's value as JSON.
 */
export async function runScript(code, read, { runMs = RUN_MS, deadline = Infinity } = {}) {
  const taken = takeWarm()
  const fresh = !taken || taken.fresh
  const worker = taken ? taken.worker : spawnWorker()
  active++

  const runId = ++nextRunId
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

  const withinDeadline = async pending => {
    if (!Number.isFinite(deadline)) return pending
    let timer
    try {
      return await Promise.race([pending, new Promise(resolve => {
        timer = setTimeout(resolve, Math.max(0, deadline - performance.now()))
      })])
    } finally {
      clearTimeout(timer)
    }
  }
  const arrival = async ms => {
    if (inbox.length) return
    let timer
    await new Promise(resolve => {
      wake = resolve
      if (Number.isFinite(ms)) timer = setTimeout(resolve, ms)
    })
    wake = undefined
    clearTimeout(timer)
  }
  const stop = stopped => {
    broken = true
    return { stopped }
  }

  // The limit is CPU time of the worker's thread, so waiting for a CPU or for a read costs the script nothing.
  let base
  let left = runMs
  const charge = ({ user, system }) => {
    const used = (user + system) / 1000
    base ??= used
    left = runMs - (used - base)
  }
  const turn = async timed => {
    while (true) {
      const began = performance.now()
      const rest = deadline - began
      if (rest <= 0) return stop(EXPIRED)
      if (inbox.length) break
      await arrival(timed ? Math.min(left, rest) : rest)
      if (!timed) continue
      // Node 23 and early Node 24 lack worker CPU sampling. Keep the previous elapsed-time limit there.
      if (!worker.cpuUsage) {
        left -= performance.now() - began
        if (left <= 0) return stop(OVERRAN)
        continue
      }
      if (inbox.length || performance.now() >= deadline) continue
      // A looping script sends nothing, so ask its thread, which answers even then. One without a CPU answers late.
      worker.cpuUsage().then(usage => {
        charge(usage)
        wake?.()
      }, () => {})
      await arrival(deadline - performance.now())
      if (!inbox.length && left <= 0) return stop(OVERRAN)
    }
    const message = inbox.shift()
    if (worker.cpuUsage && message.cpu) charge(message.cpu)
    return left <= 0 ? stop(OVERRAN) : message
  }

  let reusable = false
  try {
    if (fresh) {
      const ready = await turn(false)
      if (ready.stopped === EXPIRED) return ready
      if (!ready.ready) return { stopped: "The script engine could not start." }
    }
    worker.postMessage({ id: runId, code })
    let message = await turn(false)
    if (message.started) message = await turn(true)
    for (let reads = 1; message.read; reads++) {
      const outcome = await read(message.read.path, message.read.input, reads)
      if (outcome.reply) {
        if (!broken) {
          worker.postMessage({ id: runId, cancel: true })
          await arrival(Math.max(0, Math.min(CANCEL_MS, deadline - performance.now())))
          const ack = inbox.shift()
          if (ack?.id === runId && ack.cancelled && !ack.recycle) reusable = true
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
    else await withinDeadline(worker.terminate())
  }
}
