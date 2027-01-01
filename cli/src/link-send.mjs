import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { FleetlinkError } from "fleetlink"
import { startSpan } from "fleetlink/trace"
import { OWNER_TOOLS } from "./webhooks.mjs"

// `session.send`: a paired device with scope `send` hands one message to an agent session here.
// T3 Code takes it for a session it runs; otherwise `claude -p --resume` or `codex exec resume`
// runs the turn. The text goes on stdin, never through a shell or argv.

export const MAX_TEXT_BYTES = 32 * 1024
const QUIET_MS = 10 * 60_000
const STOP_GRACE_MS = 5000

// A refusal of our own travels as a host code, `host:<reason>`, so the page can name the reason.
const refuse = (reason, words) => new FleetlinkError(`host:${reason}`, words)

function checkCanceled(signal) {
  if (signal?.aborted) throw new FleetlinkError("connection_closed", "The request was canceled before the message was sent.")
}

function checkText(text) {
  if (typeof text !== "string" || text.trim() === "") throw refuse("text_empty", "Send some text.")
  if (text.includes("\0")) throw refuse("text_nul", "The text holds a NUL character.")
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw refuse("text_too_long", `The text is longer than ${MAX_TEXT_BYTES} bytes.`)
}

/** The start time Linux reports for `pid` in `/proc`, or null when it can't tell. */
function procStart(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
  } catch {
    return null
  }
}

function runningWith(pid, started, snapshot) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code !== "EPERM") return false
  }
  const hasProc = snapshot ? (snapshot.hasProc ??= existsSync("/proc/self/stat")) : existsSync("/proc/self/stat")
  if (!hasProc) return true // without /proc a live pid is all there is to check
  if (snapshot?.procStarts.has(pid)) return snapshot.procStarts.get(pid) === started
  const actual = procStart(pid)
  snapshot?.procStarts.set(pid, actual)
  return actual === started
}

/** Whether `pid` is still the process that started at `started`, the start time Linux reports in `/proc`. */
export const running = (pid, started) => runningWith(pid, started)

/**
 * Sessions a live Claude Code process holds: each one registers in `<config>/sessions/<pid>.json`
 * with its session id and start time, so a reused pid does not count.
 */
function openClaudeSessions(config, snapshot) {
  if (snapshot?.open.has(config)) return snapshot.open.get(config)
  const dir = join(config, "sessions")
  const open = new Set()
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).filter(name => /^\d+\.json$/.test(name))) {
      let record
      try {
        record = JSON.parse(readFileSync(join(dir, name), "utf8"))
      } catch (error) {
        if (error.code === "EACCES" || error.code === "EPERM") throw error
        continue // Claude Code rewrites these in place while it runs
      }
      if (record?.sessionId && runningWith(record.pid, record.procStart, snapshot)) open.add(record.sessionId)
    }
  }
  snapshot?.open.set(config, open)
  return open
}

async function start(command, args, { cwd, env, text, signal }) {
  checkCanceled(signal)
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["pipe", "ignore", "ignore"] })
    child.stdin.on("error", () => {}) // a process that exits before reading its stdin reports through its exit code
    child.once("error", reject)
    child.once("spawn", () => {
      child.stdin.end(text)
      resolve(child)
    })
  })
}

/**
 * Sends messages and follows each one's turn in the transcript. A claude or codex process runs one
 * turn per session at a time; `close` stops the ones still running (SIGTERM to their process group,
 * SIGKILL after 5 s) rather than holding the shutdown for a whole turn.
 */
export function createSender({ env, home, pool, t3Dir, recorder, logger, quietMs = QUIET_MS }) {
  const t3 = env.EVERYPLACE_T3 || "t3"
  const homeClaude = existsSync(join(home, ".claude")) ? realpathSync(join(home, ".claude")) : null
  // Each session with a turn this sender started: that turn's process and its end.
  const busy = new Map()
  const free = id => {
    busy.get(id)?.resolve()
    busy.delete(id)
  }
  const children = new Set()
  const turns = new Set()

  function listPoolAccounts() {
    const accounts = join(pool, "claude")
    const entries = []
    if (existsSync(accounts)) {
      for (const name of readdirSync(accounts)) {
        const account = join(accounts, name)
        const accountProjects = join(account, "projects")
        if (existsSync(join(account, "launch.mjs")) && existsSync(accountProjects)) {
          try {
            entries.push({ account, projects: realpathSync(accountProjects) })
          } catch {
            // Skip broken symlinks.
          }
        }
      }
    }
    const auto = join(accounts, "auto.mjs")
    return { entries, auto: existsSync(auto) ? auto : null }
  }

  /**
   * The command that resumes the transcript at `<config>/projects/<project>/<id>.jsonl` and the config
   * folders whose Claude Code can hold it open, or null. An account with its own `projects` runs its
   * launcher, which sets `CLAUDE_CONFIG_DIR`. Accounts that link `projects` to one folder share its
   * transcripts, so the pool's launcher finds the account. The home folder alone needs plain `claude`.
   */
  function claudeResume(path, snapshot) {
    const projects = dirname(dirname(path))
    if (snapshot?.resumes.has(projects)) return snapshot.resumes.get(projects)
    const config = dirname(projects)
    const own = join(config, "launch.mjs")
    let result
    if (existsSync(own)) {
      result = { command: own, configs: [config] }
    } else {
      const poolState = snapshot ? (snapshot.pool ??= listPoolAccounts()) : listPoolAccounts()
      const linked = poolState.entries.filter(entry => entry.projects === projects).map(entry => entry.account)
      const command = linked.length && poolState.auto ? poolState.auto : config === homeClaude ? "claude" : null
      result = command ? { command, configs: [config, ...linked] } : null
    }
    snapshot?.resumes.set(projects, result)
    return result
  }

  function describeWith(session, snapshot) {
    if (!session) return null
    if (session.t3) return { via: "t3" }
    // Everyplace only reads Antigravity conversations; it has no command here that adds a turn to one.
    if (session.tool === "antigravity" || !session.folder) return null
    const folderExists = snapshot
      ? (snapshot.folders.has(session.folder) ? snapshot.folders.get(session.folder) : (snapshot.folders.set(session.folder, existsSync(session.folder)), snapshot.folders.get(session.folder)))
      : existsSync(session.folder)
    if (!folderExists) return null
    if (session.tool === "codex") return { via: "codex" }
    try {
      const resume = claudeResume(session.path, snapshot)
      if (!resume) return null
      const native = session.id.slice("claude:".length)
      return { via: "claude", ...(resume.configs.some(config => openClaudeSessions(config, snapshot).has(native)) && { caveat: "open-elsewhere" }) }
    } catch (error) {
      // Without account or live-session metadata we cannot offer a safe resume.
      if (error.code === "EACCES" || error.code === "EPERM") return null
      throw error
    }
  }

  /** How a listed session takes a message, or null. `describe.batch()` shares one filesystem snapshot across a listing. */
  const describe = session => describeWith(session)
  describe.batch = () => {
    const snapshot = { folders: new Map(), resumes: new Map(), open: new Map(), procStarts: new Map(), hasProc: undefined, pool: undefined }
    return session => describeWith(session, snapshot)
  }

  /**
   * Spans for the sent text showing up as a user message and for the first reply after it. Messages
   * from that user message until the next one carry the request's trace.
   */
  function trackTurn(text, parent) {
    const receipt = Promise.withResolvers()
    const needle = text.trim()
    const user = startSpan(recorder, { parent, hop: "handler", name: "send.transcript.user" })
    let reply
    let phase = "waiting"
    let quiet
    const arm = () => {
      clearTimeout(quiet)
      quiet = setTimeout(() => turn.finish("timeout"), quietMs)
      quiet.unref()
    }
    const turn = {
      following: undefined,
      receipt: receipt.promise,
      /** Takes the transcript once `read` has it. A turn that ended first stops following at once. */
      follow(read) {
        read.then((following) => {
          turn.following = following
          if (phase === "done") following.stop()
        }, () => turn.finish("not_found"))
      },
      see(message) {
        if (phase === "done") return undefined
        arm()
        if (phase === "waiting") {
          if (message.role !== "user" || !message.text.includes(needle)) return undefined
          receipt.resolve("received")
          user.end()
          phase = "turn"
          reply = startSpan(recorder, { parent, hop: "handler", name: "send.transcript.reply" })
          return parent
        }
        if (message.role === "user" && message.text) {
          turn.finish("ok")
          return undefined
        }
        if (message.role === "assistant" && (message.text || message.tools.length)) reply.end()
        return parent
      },
      /** `ok` ends a span still open as `not_found`: its message never came. */
      finish(reason) {
        if (phase === "done") return
        receipt.resolve(reason)
        phase = "done"
        clearTimeout(quiet)
        const code = reason === "ok" ? "not_found" : reason
        user.end(code)
        reply?.end(code)
        turns.delete(turn)
        turn.following?.stop()
      },
    }
    arm()
    turns.add(turn)
    return turn
  }

  async function runT3(threadId, text, signal) {
    const child = await start(t3, ["thread", "send", "--base-dir", t3Dir, threadId, "-"], { env, text, signal })
    children.add(child)
    const stop = () => process.kill(-child.pid, "SIGTERM")
    signal.addEventListener("abort", stop, { once: true })
    const [code] = await once(child, "exit")
    signal.removeEventListener("abort", stop)
    children.delete(child)
    return code
  }

  /** `grant.ownerTools` is for the host's own callers (Drop's owner feed). The wire's `session.send` never passes it. */
  async function send(sessions, { id, text }, ctx, grant = {}) {
    checkText(text)
    const choose = startSpan(recorder, { parent: ctx.trace, hop: "handler", name: "send.adapter.choose" })
    const session = await sessions.entry(String(id))
    const how = describe(session)
    if (!how) {
      const refusal = session
        ? refuse("send_unsupported", "This session cannot take messages.")
        : refuse("session_unknown", "There is no session with that id.")
      choose.end(refusal.code)
      throw refusal
    }
    choose.annotate({ via: how.via, ...(how.caveat && { caveat: how.caveat }) })
    if (how.via !== "t3" && busy.has(session.id)) {
      const refusal = refuse("session_busy", "A message to this session is still running.")
      choose.end(refusal.code)
      throw refusal
    }
    choose.end()
    if (how.via !== "t3") busy.set(session.id, Promise.withResolvers())

    const turn = trackTurn(text, ctx.trace)
    const call = startSpan(recorder, { parent: ctx.trace, hop: "handler", name: `send.adapter.${how.via}`, attributes: { via: how.via, bytes: Buffer.byteLength(text) } })
    try {
      checkCanceled(ctx.signal)
      if (how.via === "t3") {
        // T3 writes the transcript itself, so the message does not wait for a read that takes seconds on a long one.
        turn.follow(sessions.follow(session.id, turn, { since: Date.now() - 1000 }))
        const code = await runT3(session.t3.threadId, text, ctx.signal)
        call.annotate({ exitCode: code ?? -1 })
        if (code !== 0) throw refuse("adapter_failed", "T3 Code did not take the message.")
        call.end()
        return { accepted: true, via: "t3", threadId: session.t3.threadId }
      }
      turn.following = await sessions.follow(session.id, turn)
      const native = session.id.slice(how.via.length + 1)
      const [command, args] = how.via === "claude"
        ? [claudeResume(session.path).command, ["-p", "--resume", native, ...(grant.ownerTools ? [OWNER_TOOLS] : [])]]
        : ["codex", ["exec", "resume", "--skip-git-repo-check", native, "-"]]
      const child = await start(command, args, { cwd: session.folder, env, text, signal: ctx.signal })
      children.add(child)
      Object.assign(busy.get(session.id), { pid: child.pid, started: procStart(child.pid) })
      call.annotate({ pid: child.pid })
      call.end()
      child.once("exit", async (code, signal) => {
        children.delete(child)
        await turn.following.settle()
        free(session.id)
        turn.finish(code === 0 ? "ok" : "handler_error")
        logger.info({ link: { event: "send_exited", via: how.via, code, signal } })
      })
      if (!ctx.waitForReceipt) return { accepted: true, via: how.via }
    } catch (error) {
      const failure = error instanceof FleetlinkError ? error : refuse("adapter_failed", `${how.via} could not start.`)
      if (how.via !== "t3") free(session.id)
      call.end(failure.code)
      turn.finish(failure.code)
      throw failure
    }
    // Drop waits for the user message, even if the process later fails during the reply.
    const receipt = await turn.receipt
    if (receipt === "handler_error") throw refuse("adapter_failed", "Resume exited before receipt.")
    return { accepted: receipt === "received", via: how.via }
  }

  async function close() {
    const exits = [...children].map(child => once(child, "exit"))
    for (const child of children) process.kill(-child.pid, "SIGTERM")
    const late = setTimeout(() => {
      for (const child of children) process.kill(-child.pid, "SIGKILL")
    }, STOP_GRACE_MS)
    await Promise.all(exits)
    clearTimeout(late)
    for (const turn of turns) turn.finish("connection_closed")
  }

  /** The turn this sender runs for the session: its process, and a promise that settles when it exits. Undefined when none runs. */
  const current = id => {
    const entry = busy.get(id)
    return entry && { pid: entry.pid, started: entry.started, ended: entry.promise }
  }

  return { describe, send, turn: current, close }
}
