import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { FleetlinkError } from "fleetlink"
import { startSpan } from "fleetlink/trace"

// `session.send`: a paired device with scope `send` hands one message to an agent session here.
// T3 Code takes it for a session it runs; otherwise `claude -p --resume` or `codex exec resume`
// runs the turn. The text goes on stdin, never through a shell or argv.

export const MAX_TEXT_BYTES = 32 * 1024
const QUIET_MS = 10 * 60_000
const STOP_GRACE_MS = 5000

// fleetlink's error codes are a closed list, so the reason leads the message: `<reason>: <words>`.
const refuse = (code, reason, words) => new FleetlinkError(code, `${reason}: ${words}`)

function checkText(text) {
  if (typeof text !== "string" || text.trim() === "") throw refuse("invalid_request", "text_empty", "Send some text.")
  if (text.includes("\0")) throw refuse("invalid_request", "text_nul", "The text holds a NUL character.")
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw refuse("invalid_request", "text_too_long", `The text is longer than ${MAX_TEXT_BYTES} bytes.`)
}

/** The Claude Code config folder a transcript sits in: `<config>/projects/<project>/<id>.jsonl`. */
const claudeConfig = path => dirname(dirname(dirname(path)))

/** Whether `pid` is still the process that started at `started`, the start time Linux reports in `/proc`. */
function running(pid, started) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code !== "EPERM") return false
  }
  if (!existsSync("/proc/self/stat")) return true // without /proc a live pid is all there is to check
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === started
  } catch {
    return false // it exited since the signal check
  }
}

/**
 * Sessions a live Claude Code process holds: each one registers in `<config>/sessions/<pid>.json`
 * with its session id and start time, so a reused pid does not count.
 */
function openClaudeSessions(config) {
  const dir = join(config, "sessions")
  const open = new Set()
  if (!existsSync(dir)) return open
  for (const name of readdirSync(dir).filter(name => /^\d+\.json$/.test(name))) {
    let record
    try {
      record = JSON.parse(readFileSync(join(dir, name), "utf8"))
    } catch {
      continue // Claude Code rewrites these in place while it runs
    }
    if (record.sessionId && running(record.pid, record.procStart)) open.add(record.sessionId)
  }
  return open
}

function start(command, args, { cwd, env, text }) {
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
export function createSender({ env, home, t3Dir, recorder, logger, quietMs = QUIET_MS }) {
  const t3 = env.EVERYPLACE_T3 || "t3"
  const homeClaude = existsSync(join(home, ".claude")) ? realpathSync(join(home, ".claude")) : null
  const busy = new Set()
  const children = new Set()
  const turns = new Set()

  /** The account's own launcher sets `CLAUDE_CONFIG_DIR`; the home folder needs plain `claude`. */
  const claudeCommand = config => (existsSync(join(config, "launch.mjs")) ? join(config, "launch.mjs") : config === homeClaude ? "claude" : null)

  /** How a listed session takes a message, or null. */
  function describe(session) {
    if (!session) return null
    if (session.t3) return { via: "t3" }
    if (!session.folder || !existsSync(session.folder)) return null
    if (session.tool === "codex") return { via: "codex" }
    const config = claudeConfig(session.path)
    if (!claudeCommand(config)) return null
    return { via: "claude", ...(openClaudeSessions(config).has(session.id.slice("claude:".length)) && { caveat: "open-elsewhere" }) }
  }

  /**
   * Spans for the sent text showing up as a user message and for the first reply after it. Messages
   * from that user message until the next one carry the request's trace.
   */
  function trackTurn(text, parent) {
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
      see(message) {
        if (phase === "done") return undefined
        arm()
        if (phase === "waiting") {
          if (message.role !== "user" || !message.text.includes(needle)) return undefined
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
    const child = await start(t3, ["thread", "send", "--base-dir", t3Dir, threadId, "-"], { env, text })
    children.add(child)
    const stop = () => process.kill(-child.pid, "SIGTERM")
    signal.addEventListener("abort", stop, { once: true })
    const [code] = await once(child, "exit")
    signal.removeEventListener("abort", stop)
    children.delete(child)
    return code
  }

  async function send(sessions, { id, text }, ctx) {
    checkText(text)
    const choose = startSpan(recorder, { parent: ctx.trace, hop: "handler", name: "send.adapter.choose" })
    const session = sessions.entry(String(id))
    const how = describe(session)
    if (!how) {
      choose.end(session ? "invalid_request" : "not_found")
      throw session
        ? refuse("invalid_request", "send_unsupported", "This session cannot take messages.")
        : refuse("not_found", "session_unknown", "There is no session with that id.")
    }
    choose.annotate({ via: how.via, ...(how.caveat && { caveat: how.caveat }) })
    if (how.via !== "t3" && busy.has(session.id)) {
      choose.end("rate_limited")
      throw refuse("rate_limited", "session_busy", "A message to this session is still running.")
    }
    choose.end()
    if (how.via !== "t3") busy.add(session.id)

    const turn = trackTurn(text, ctx.trace)
    const call = startSpan(recorder, { parent: ctx.trace, hop: "handler", name: `send.adapter.${how.via}`, attributes: { via: how.via, bytes: Buffer.byteLength(text) } })
    try {
      turn.following = await sessions.follow(session.id, turn)
      if (how.via === "t3") {
        const code = await runT3(session.t3.threadId, text, ctx.signal)
        call.annotate({ exitCode: code ?? -1 })
        if (code !== 0) throw refuse("handler_error", "adapter_failed", "T3 Code did not take the message.")
        call.end()
        return { accepted: true, via: "t3", threadId: session.t3.threadId }
      }
      const native = session.id.slice(how.via.length + 1)
      const [command, args] = how.via === "claude"
        ? [claudeCommand(claudeConfig(session.path)), ["-p", "--resume", native]]
        : ["codex", ["exec", "resume", "--skip-git-repo-check", native, "-"]]
      const child = await start(command, args, { cwd: session.folder, env, text })
      children.add(child)
      call.annotate({ pid: child.pid })
      call.end()
      child.once("exit", async (code, signal) => {
        children.delete(child)
        await turn.following.settle()
        busy.delete(session.id)
        turn.finish(code === 0 ? "ok" : "handler_error")
        logger.info({ link: { event: "send_exited", via: how.via, code, signal } })
      })
      return { accepted: true, via: how.via }
    } catch (error) {
      const failure = error instanceof FleetlinkError ? error : refuse("handler_error", "adapter_failed", `${how.via} could not start.`)
      if (how.via !== "t3") busy.delete(session.id)
      call.end(failure.code)
      turn.finish(failure.code)
      throw failure
    }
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

  return { describe, send, close }
}
