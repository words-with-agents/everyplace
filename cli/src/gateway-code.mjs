// Runs one script for `execute` under gateway --code. Each script gets its own worker thread
// (gateway-code-worker.mjs), so a script that never yields cannot hold the gateway, and whatever
// memory it took goes back when the thread ends.
import { Worker } from "node:worker_threads"

export const MAX_SOURCE = 16_384
export const MAX_READS = 30
export const MAX_OUTPUT = 32_768
export const MAX_INPUT = 65_536
const RUN_MS = 2000

/**
 * `read(path, input, position)` resolves to `{ result }` or `{ reply }`. A reply ends the run and
 * is returned as it is, so a script can neither catch a refused read nor learn why it was refused.
 * Returns `{ reply }`, `{ stopped: message }` or `{ text }` with the script's value as JSON.
 */
export async function runScript(code, read) {
  // The engine loads inside the worker, so a gateway that never runs a script pays nothing.
  const worker = new Worker(new URL("./gateway-code-worker.mjs", import.meta.url), {
    workerData: code,
    // Flags meant for the gateway's own process, which a worker may refuse.
    execArgv: [],
    // The thread's own heap is bounded too: a script can make it busy by calling call() in a loop.
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 },
  })
  let left = RUN_MS
  // Messages wait here until the loop below asks for one, so a script that finishes at once is not missed.
  const inbox = []
  let wake
  const push = message => {
    inbox.push(message)
    wake?.()
  }
  worker.on("message", push)
  // The engine ends the thread when a script overruns it. After a normal end the result is already ahead in the inbox.
  for (const event of ["error", "exit"]) worker.on(event, () => push({ stopped: "The script stopped: it ran out of memory or stack." }))
  // Time counts only while the script has control, not while the engine loads or a read is in flight.
  const turn = async timed => {
    if (!inbox.length) {
      const began = performance.now()
      let timer
      await new Promise(resolve => {
        wake = resolve
        if (timed) timer = setTimeout(resolve, left)
      })
      clearTimeout(timer)
      if (timed) left -= performance.now() - began
    }
    return (timed && left <= 0 ? undefined : inbox.shift()) ?? { stopped: "The script ran for more than 2 seconds." }
  }
  try {
    let message = await turn(false)
    if (!message.ready) return { stopped: "The script engine could not start." }
    message = await turn(true)
    for (let reads = 1; message.read; reads++) {
      const outcome = await read(message.read.path, message.read.input, reads)
      if (outcome.reply) return outcome
      worker.postMessage(JSON.stringify(outcome.result))
      message = await turn(true)
    }
    return message
  } finally {
    await worker.terminate()
  }
}
