import { spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { availableThread, route, runnerScope, threadBinding } from "./automation.mjs"
import { hash, writeFile } from "./files.mjs"
import { running } from "./link-send.mjs"
import { parseThread, showThreadLater, t3Database, t3Environment, threadRuns } from "./t3-threads.mjs"
import { sendMessageLater, t3Home, t3ProjectNames, t3ProjectNamesKey, t3Projects, t3StartModel } from "./recovery-t3.mjs"
import { directory, ended, hasRunner, installedRunners, plan, runners } from "./webhooks.mjs"

// The host Everyplace Connect wakes sessions through. An app only knows a session id; this finds the
// session on this machine, whatever tool runs it, and hands it a short message that names ids and
// nothing else. The session reads the details in the app with its own tools.
// The reader's state lives in `connectDir(where)`: the package keeps `apps/<origin>/` and `listener.json`,
// and this host keeps `feed.json` (resolver, session reuse, start runner), `starts.json` and `host.json`.

export const connectDir = where => join(where.data, "drop")
export const readJson = file => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined
export const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + "\n")
export const hostFiles = dir => ({ config: join(dir, "feed.json"), starts: join(dir, "starts.json"), status: join(dir, "host.json") })

const ATTEMPTS = 3
const DELAYS = [500, 2000]
const RESOLVER_MS = 10_000
const POLL_MS = 1000
// Without T3's database a poll runs `t3 thread show`, which costs most of a second. One poll in 15 asks.
const SHOW_EVERY = 15
const T3_FOLLOW_MS = 2 * 60 * 60_000
const T3_PATH_TTL_MS = 30_000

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
async function lookup([command, ...args], dropId, timeoutMs = RESOLVER_MS) {
  let timer
  try {
    let timedOut = false
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] })
    timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    child.once("exit", () => clearTimeout(timer))
    timer.unref?.()
    child.stdin.on("error", () => {})
    child.stdin.end(JSON.stringify({ op: "lookup", drop: dropId }))
    let out = ""
    child.stdout.setEncoding("utf8")
    let exited = false
    const collect = chunk => {
      out += chunk
      if (exited) keepResponse()
    }
    // A helper may log to the same pipe once the resolver has finished.
    function keepResponse() {
      try {
        JSON.parse(out)
        child.stdout.off("data", collect)
      } catch {} // The last chunk may still be in the pipe.
    }
    child.stdout.on("data", collect)
    child.once("exit", () => {
      exited = true
      keepResponse()
    })
    const code = await ended(child)
    if (code !== 0 || child.killed || timedOut) return null
    const { session } = JSON.parse(out)
    return typeof session === "string" ? session : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** The thread as `t3 thread show` reports it, or null when T3 has none. */
async function shown(id, thread, t3, options) {
  const view = await showThreadLater({ t3, dir: options.t3Dir, thread })
  if (view === null) return null
  if (view?.threadId !== thread) {
    throw Object.assign(new Error("Could not verify the T3 thread"), { code: "t3_lookup_failed", session: id })
  }
  return view
}

/** How many runs a T3 thread has had and whether one runs now, or null when T3 has no such thread. `t3 thread show` answers when the database can't. */
async function runsOf(id, thread, t3, options) {
  const state = threadRuns(options.t3Dir, thread)
  if (state) return state.exists ? state : null
  const view = await shown(id, thread, t3, options)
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
    const answer = await lookup(options.resolver, options.dropId, options.resolverMs)
    return answer && resolveSession(answer, options)
  }
  const ref = parseThread(id)
  const t3 = options.env?.EVERYPLACE_T3 || "t3"
  if (ref) {
    if (ref.environmentId && ref.environmentId !== t3Environment(options.t3Dir)) return null
    const thread = ref.threadId
    const found = { tool: "t3", id: `t3:${thread}`, thread, t3 }
    if (!options.reuse) {
      const state = await runsOf(id, thread, t3, options)
      return state && { ...found, busy: state.busy, runs: state.runs }
    }
    // Reuse also asks whether the thread is settled, snoozed or waiting for an answer, which only `t3 thread show` says.
    const view = await shown(id, thread, t3, options)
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
  const state = session.t3 && await runsOf(id, session.t3.threadId, t3, options)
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

const PER_HOUR = 6
const HOUR_MS = 60 * 60_000
// A start is remembered this long, so an app that sends it again after a restart never runs it twice.
const KEEP_STARTS_MS = 24 * HOUR_MS

const NO_PROJECT = "Drop asked for a new session without a project."
const BUSY = "Another session that Drop started is still running, so a new one did not start."
const LIMITED = `Drop asked for more than ${PER_HOUR} new sessions in an hour, so this one did not start.`
const NOT_FOLDER = "The project Drop named is not a folder on this computer."
const NO_MATCH = name => `No T3 project on this computer matches ${name}.`
const MANY_MATCH = name => `More than one T3 project on this computer matches ${name}. Give Drop the project's folder instead.`
const NO_STATE = "T3's projects could not be read on this computer. Press Start again in Drop."
const NO_MODEL = "T3 needs a model to go with the provider. Set one with everyplace drop enable --start-model <name>."

/**
 * Runs a `start` event: the owner pressed "Start a session" on a drop whose session is gone. Connect calls it only
 * for an app that may start sessions. It returns as soon as the runner knows the new session id, as `tool:id`; the
 * run goes on in the background and only its exit is logged. It runs one start at a time, at most 6 an hour, and
 * never runs one event id twice, even after a restart. `context.onTurn` hears of a run that named its session, and when it exits.
 */
export function startHandler({ dir, where, env, logger, now = Date.now }) {
  const files = hostFiles(dir)
  let running = false

  const note = (error) => writeJson(files.status, { ...readJson(files.status), startError: error })
  const refuse = (event, error) => {
    note(error)
    logger.info({ dropStart: { event: "refused", id: event.id } })
    return { status: "failed" }
  }

  return async function start(event, { origin, onTurn }) {
    const config = readJson(files.config) ?? {}
    const at = now()
    const starts = (readJson(files.starts) ?? []).filter(entry => at - entry.at < KEEP_STARTS_MS)
    const earlier = starts.find(entry => entry.origin === origin && entry.id === event.id)
    if (earlier) return earlier.ack ?? { status: "failed" }
    if (!event.project) return refuse(event, NO_PROJECT)
    if (running) return refuse(event, BUSY)
    if (starts.filter(entry => at - entry.at < HOUR_MS).length >= PER_HOUR) return refuse(event, LIMITED)
    let { project } = event
    if (isAbsolute(project) && !directory(project)) return refuse(event, NOT_FOLDER)
    let { provider, model } = config.start ?? {}
    const chosen = plan({ project, provider, options: {} }, installedRunners(env))
    if (chosen.error) return refuse(event, chosen.error)
    if (chosen.runner === "t3" && provider && !model) return refuse(event, NO_MODEL)
    if (chosen.runner === "t3") {
      const t3 = t3Home(env, where.home)
      try {
        if (!isAbsolute(project)) {
          const [id, another] = t3Projects(t3, project)
          if (!id || another) return refuse(event, (id ? MANY_MATCH : NO_MATCH)(project))
          project = id
        }
        if (!provider && !model) ({ provider, model } = t3StartModel(t3, project) ?? {})
      } catch {
        return refuse(event, NO_STATE)
      }
    }

    // Written before the run, so a reader that restarts mid-run does not start it again.
    starts.push({ id: event.id, origin, at })
    writeJson(files.starts, starts)
    running = true
    const { runner } = chosen
    let reason, turn
    const ack = await new Promise((resolve) => {
      const delivered = id => {
        const session = `${runner}:${id}`
        if (!turn) onTurn({ session }, (turn = Promise.withResolvers()).promise)
        resolve({ status: "delivered", via: runner, session })
      }
      const started = runner === "claude" ? () => {} : delivered
      runners[runner]({ project, provider, model, options: {}, title: `Drop ${event.dropId}` }, { cwd: chosen.cwd, env, started, input: startText(event), ownerTools: true })
        .then((result) => {
          running = false
          logger.info({ dropStart: { event: "exited", id: event.id, runner, status: result.status, ...(result.sessionId && { session: `${runner}:${result.sessionId}` }) } })
          if (result.status === "finished" && result.sessionId) delivered(result.sessionId)
          else {
            reason = result.detail
            resolve({ status: "failed" })
          }
          turn?.resolve(true)
        })
    })
    const latest = readJson(files.starts)
    latest.find(item => item.origin === origin && item.id === event.id).ack = ack
    writeJson(files.starts, latest)
    note(ack.status === "failed" ? reason ?? `${runner} stopped before it named a session.` : null)
    return ack
  }
}

/** Stat stamp for a SQLite file and any non-empty WAL, or null when the database file is missing. */
function sqliteStamp(file) {
  const db = statSync(file, { bigint: true, throwIfNoEntry: false })
  if (!db) return null
  const wal = statSync(`${file}-wal`, { bigint: true, throwIfNoEntry: false })
  const base = `${db.dev}:${db.ino}:${db.size}:${db.mtimeNs}`
  return wal && wal.size > 0n ? `${base}|${wal.dev}:${wal.ino}:${wal.size}:${wal.mtimeNs}` : base
}

/**
 * The host `startConnect` takes: `find`, `send`, `start`, `turnEnded` and `projects` over this computer's sessions,
 * T3 and the start runners. `feed.json` in `dir` holds the resolver, the session reuse and the start runner, read on every wake.
 */
export function createHost({ dir, where, env, t3Dir, sessions, sender, logger }) {
  const { config } = hostFiles(dir)
  const start = startHandler({ dir, where, env, logger })
  const wake = (event, session, context, options = {}) =>
    deliver({ ...event, session }, { session, resolver: readJson(config)?.resolver, onTurn: context.onTurn, where, env, t3Dir, sessions, sender, ...options })
  let t3PathCache
  let projectsCache
  const hasT3Binary = () => {
    const path = env?.PATH ?? ""
    const now = Date.now()
    if (t3PathCache && t3PathCache.path === path && now < t3PathCache.expiresAt) return t3PathCache.found
    const found = hasRunner("t3", env)
    t3PathCache = { path, found, expiresAt: now + T3_PATH_TTL_MS }
    return found
  }
  return {
    // A session this computer can't check right now may still be here, so `send` tries it and reports what happened.
    find: session => resolveSession(session, { env, t3Dir, sessions }).then(Boolean, () => true),
    async send(event, context) {
      const { reuse, resolver } = readJson(config) ?? {}
      // A wake that waited in the queue already has its route.
      if (context.queued || event.kind !== "comment" || reuse?.account !== context.account) return wake(event, event.session, context)
      return route(where, ["drop", context.account, reuse.grant, runnerScope(where, env)], [event.dropId, event.project], event.id, (previous, binding) => {
        if (event.session || resolver) return wake(event, event.session, context, { reuse: true })
        if (previous && context.busy(previous)) return { status: "queued", via: previous.split(":")[0], session: previous }
        return wake(event, previous, context, { reuse: true, binding })
      })
    },
    start,
    turnEnded: turn => turnEnded(turn, { env, t3Dir }),
    // Without T3 a start needs a folder, and a path never leaves this computer.
    projects() {
      if (!hasT3Binary()) return []
      try {
        const t3 = t3Home(env, where.home)
        const file = t3Database(t3)
        const stamp = sqliteStamp(file)
        if (!stamp) {
          projectsCache = undefined
          return []
        }
        if (projectsCache && projectsCache.file === file && projectsCache.stamp === stamp) return projectsCache.names.slice()
        const key = t3ProjectNamesKey(t3)
        const names = projectsCache?.file === file && projectsCache.key === key ? projectsCache.names : t3ProjectNames(t3)
        projectsCache = { file, stamp, key, names }
        return names.slice()
      } catch {
        projectsCache = undefined
        return []
      }
    },
  }
}
