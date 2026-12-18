import { spawn } from "node:child_process"
import { once } from "node:events"
import { appendFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { availableThread, threadBinding } from "./automation.mjs"
import { hash } from "./files.mjs"
import { running } from "./link-send.mjs"
import { parseThread, showThreadLater, t3Environment, threadRuns } from "./t3-threads.mjs"
import { sendMessageLater, showThread } from "./recovery-t3.mjs"

// Wakes the agent session that is responsible for something in Drop. Drop only knows a session id;
// this finds the session on this machine, whatever tool runs it, and hands it a short message that
// names ids and nothing else. The session reads the details in Drop with its own Drop tools.

const ATTEMPTS = 3
const DELAYS = [500, 2000]
const RESOLVER_MS = 10_000
const POLL_MS = 1000
// Without T3's database a poll runs `t3 thread show`, which costs most of a second. One poll in 15 asks.
const SHOW_EVERY = 15
const T3_FOLLOW_MS = 2 * 60 * 60_000

// Only the drop's owner can cause these two, so a woken Claude Code turn may use the Everyplace gateway.
const OWNER_KINDS = new Set(["private-message", "action"])

const WHAT = {
  comment: event => `comment ${event.messageId}`,
  decision: event => `answer to decision ${event.questionId}`,
  "private-message": event => `private message ${event.messageId}`,
  action: event => `press of button ${event.actionId}`,
}

/** The message a session receives. Built from ids only. */
export function wakeText(event) {
  const what = WHAT[event.kind](event)
  const how = event.kind === "private-message" || event.kind === "action"
    ? `Read it with Drop's read_drop and answer with reply, both with message "${event.messageId}".`
    : "Read it in Drop with your Drop tools and reply there."
  return `Drop ${event.dropId}, version ${event.version}: there is a new ${what}. ${how}`
}

/** The first message of a session started for a drop. Built from ids only. */
export function startText(event) {
  return `Drop ${event.dropId}, version ${event.version}: the owner asked for a new session to work on this drop. Read the drop and its Agent thread in Drop with your Drop tools and reply there.\n`
}

/** The session id the resolver command names for a drop. It reads `{"op":"lookup","drop":"<id>"}` on stdin and prints `{"session":"<id>"}`. */
async function lookup([command, ...args], dropId) {
  try {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], timeout: RESOLVER_MS, killSignal: "SIGKILL" })
    child.stdin.on("error", () => {})
    child.stdin.end(JSON.stringify({ op: "lookup", drop: dropId }))
    let out = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", chunk => { out += chunk })
    const [code] = await once(child, "close")
    if (code !== 0 || child.killed) return null
    const { session } = JSON.parse(out)
    return typeof session === "string" ? session : null
  } catch {
    return null
  }
}

/** The thread as `t3 thread show` reports it, or null when T3 has none. */
function shown(id, thread, t3, options) {
  const view = showThread({ t3, dir: options.t3Dir, thread })
  if (view === null) return null
  if (view?.threadId !== thread) {
    throw Object.assign(new Error("Could not verify the T3 thread"), { code: "t3_lookup_failed", session: id })
  }
  return view
}

/** How many runs a T3 thread has had and whether one runs now, or null when T3 has no such thread. `t3 thread show` answers when the database can't. */
function runsOf(id, thread, t3, options) {
  const state = threadRuns(options.t3Dir, thread)
  if (state) return state.exists ? state : null
  const view = shown(id, thread, t3, options)
  return view && { runs: view.runCount, busy: Boolean(view.activeRunId) }
}

/**
 * The session `id` names, or null when it is gone. A `claude:`, `codex:` or `antigravity:` id needs a
 * transcript on this machine, listed or older; `t3:<thread>` and `t3-thread://v2/<environment>/<thread>`
 * must be a thread T3 knows. A null id asks `options.resolver` (an argv array) for the session of `options.dropId`.
 */
export async function resolveSession(id, options) {
  if (id === null) {
    if (!options.resolver) return null
    const answer = await lookup(options.resolver, options.dropId)
    return answer && resolveSession(answer, options)
  }
  const ref = parseThread(id)
  const t3 = options.env?.EVERYPLACE_T3 || "t3"
  if (ref) {
    if (ref.environmentId && ref.environmentId !== t3Environment(options.t3Dir)) return null
    const thread = ref.threadId
    const found = { tool: "t3", id: `t3:${thread}`, thread, t3 }
    if (!options.reuse) {
      const state = runsOf(id, thread, t3, options)
      return state && { ...found, busy: state.busy, runs: state.runs }
    }
    // Reuse also asks whether the thread is settled, snoozed or waiting for an answer, which only `t3 thread show` says.
    const view = shown(id, thread, t3, options)
    if (!view || !availableThread(view, thread, { allowActive: true })) return null
    const binding = threadBinding(view)
    if (options.binding && options.binding !== binding) return null
    return { ...(binding && { binding }), ...found, busy: Boolean(view.activeRunId), runs: view.runCount }
  }
  if (!/^(claude|codex|antigravity):/.test(id)) return null
  const session = await options.sessions.entry(id)
  if (options.reuse && session?.t3) {
    if (!session.t3.current) return null
    return resolveSession("t3:" + session.t3.threadId, options)
  }
  if (!session) return null
  // T3 runs this session, so the sender hands the wake to its thread. The run count from before the wake tells its run apart.
  const state = session.t3 && runsOf(id, session.t3.threadId, t3, options)
  if (state) return { tool: session.tool, id, via: "t3", thread: session.t3.threadId, t3, busy: state.busy, runs: state.runs }
  const binding = options.reuse && hash(JSON.stringify([session.tool, session.folder, session.path]))
  if (options.binding && options.binding !== binding) return null
  return { tool: session.tool, id, ...(binding && { binding }) }
}

// The sender refuses these before it starts anything, so the wake was not sent.
const NOT_SENT = new Set(["host:session_unknown", "host:send_unsupported"])

async function send(session, event, options) {
  const text = wakeText(event)
  if (session.tool === "t3") {
    const out = await sendMessageLater({ t3: session.t3, dir: options.t3Dir, thread: session.thread, text })
    if (out.timedOut || (options.reuse && out.uncertain)) return "uncertain"
    if (!out.ok) throw new Error("T3 did not take the message")
    return session.busy ? "queued" : "delivered"
  }
  const result = await options.sender.send(options.sessions, { id: session.id, text }, {
    signal: new AbortController().signal,
    waitForReceipt: true,
  }, { ownerTools: OWNER_KINDS.has(event.kind) }).catch(error => {
    // A turn this link started still runs. The feed queues the wake until it ends.
    if (error.code === "host:session_busy") return { busy: true }
    throw error
  })
  // T3 queues a message for a thread that is running.
  return result.busy || (result.via === "t3" && session.busy) ? "queued" : result.accepted ? "delivered" : "uncertain"
}

/** Whether a T3 run started after the wake and none runs now. False when the thread is gone, or after two hours. */
async function t3TurnEnded(session, options) {
  const { pollMs = POLL_MS } = options
  for (let poll = 1; poll * pollMs <= T3_FOLLOW_MS; poll++) {
    await wait(pollMs, undefined, { ref: false })
    let state = threadRuns(options.t3Dir, session.thread)
    if (!state) {
      if (poll % SHOW_EVERY) continue
      const view = await showThreadLater({ t3: session.t3, dir: options.t3Dir, thread: session.thread })
      state = view === null ? { exists: false } : view && { exists: true, runs: view.runCount, busy: Boolean(view.activeRunId) }
    }
    if (state?.exists === false) return false
    if (state?.runs > session.runs && !state.busy) return true
  }
  return false
}

/**
 * Hands `options.onTurn` the session's current turn, as ids and numbers a restart can follow with
 * `turnEnded`, and a promise of whether it ended: its process exits, or its T3 run completes.
 */
function followTurn(session, options) {
  if (!options.onTurn) return
  if (session.thread) {
    const thread = session.tool !== "t3" && { thread: session.thread }
    return options.onTurn({ session: session.id, ...thread, runs: session.runs }, t3TurnEnded(session, options))
  }
  const turn = options.sender.turn(session.id)
  options.onTurn({ session: session.id, ...(turn && { pid: turn.pid, started: turn.started }) }, turn ? turn.ended.then(() => true) : Promise.resolve(true))
}

/** Whether a turn `onTurn` reported before a restart has ended. A process that is still running holds it. */
export async function turnEnded(turn, options) {
  const { pollMs = POLL_MS } = options
  if (turn.runs !== undefined) return t3TurnEnded({ t3: options.env?.EVERYPLACE_T3 || "t3", thread: turn.thread ?? parseThread(turn.session).threadId, runs: turn.runs }, options)
  while (turn.pid && running(turn.pid, turn.started)) await wait(pollMs, undefined, { ref: false })
  return true
}

/** One line per wake without confirmed receipt: ids and the reason, never the message. */
function missed(file, event, session, reason) {
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, JSON.stringify({ event: event.id, session, at: new Date().toISOString(), reason }) + "\n")
}

/**
 * Wakes the session named by `options.session` (or, when null, found through `options.resolver`).
 * Tries `options.attempts` times, 3 by default, waiting `options.delays` between tries. After the
 * last failure the wake goes to `options.missedFile`, which defaults to a file next to the link's state.
 */
export async function deliver(event, options) {
  const { attempts = ATTEMPTS, delays = DELAYS, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = options
  let id = options.session ?? null
  let session
  let reason = "send_failed"
  let status = "failed"
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await sleep(delays[Math.min(attempt, delays.length) - 1])
    try {
      // A reused session is checked again before each try: the thread may have started waiting for an answer.
      if (!session || options.reuse) session = await resolveSession(id, { ...options, dropId: event.dropId })
      if (!session) return { status: "gone", via: null, session: id }
      id = session.id
      // Drop retries known non-sends. Keep the route until the active run finishes.
      if (options.reuse && session.busy) return { status: "failed", via: session.tool, session: id }
      const outcome = await send(session, event, options).catch(error => {
        if (!options.reuse || session.tool === "t3" || NOT_SENT.has(error.code)) throw error
        return "uncertain"
      })
      if (outcome !== "uncertain") {
        followTurn(session, options)
        return { status: outcome, via: session.via ?? session.tool, session: id, ...(session.binding && { binding: session.binding }) }
      }
      // An unconfirmed wake may already have arrived. Don't submit it twice.
      status = outcome
      reason = session.tool === "t3" && !options.reuse ? "t3_send_timeout" : "receipt_unknown"
      break
    } catch (error) {
      // A session that is gone, or that can't take messages at all, would refuse every try.
      if (NOT_SENT.has(error.code)) return { status: "gone", via: session.tool, session: id }
      reason = error.code ?? "send_failed"
      if (reason === "t3_lookup_failed") id = error.session
    }
  }
  missed(options.missedFile ?? join(options.where.data, "link", "missed-wakes.jsonl"), event, id, reason)
  return { status, via: session?.tool ?? (reason === "t3_lookup_failed" ? "t3" : null), session: id }
}
