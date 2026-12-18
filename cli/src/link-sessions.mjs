import { existsSync, readdirSync, realpathSync, watch } from "node:fs"
import { basename, dirname, join } from "node:path"
import { createSource, listSourceSessions, readSourceSessionTail } from "@agntn/sessions"
import { FleetlinkError } from "fleetlink"
import { startSpan } from "fleetlink/trace"
import { antigravitySource } from "./antigravity-sessions.mjs"
import { t3Threads } from "./t3-threads.mjs"

// The agent sessions on this computer as `everyplace link serve` shows them to paired devices.

const DAY = 24 * 60 * 60 * 1000
const RECENT = 50
const POSITIONS = 32 // transcripts whose read position outlives their watcher
const cut = (text, max) => (text.length > max ? text.slice(0, max - 1) + "…" : text)

/** Every Claude Code `projects` folder: the home one and one per Teleproxy account, each listed once. */
function claudeProjects(home, poolDir) {
  const accounts = join(poolDir, "claude")
  const dirs = [join(home, ".claude", "projects"), ...(existsSync(accounts) ? readdirSync(accounts).map(name => join(accounts, name, "projects")) : [])]
  return [...new Set(dirs.filter(dir => existsSync(dir)).map(dir => realpathSync(dir)))]
}

/** The Teleproxy pool sits in `<data>/accounts` unless TELEPROXY_POOL_DIR moves it. */
export const poolDir = (env, where) => env.TELEPROXY_POOL_DIR || join(where.data, "accounts")

/** Where the transcripts live. */
export function sessionSources(env, where) {
  const codexHome = env.CODEX_HOME || join(where.home, ".codex")
  return {
    claude: createSource("claude", { paths: claudeProjects(where.home, poolDir(env, where)) }),
    codex: createSource("codex", { paths: [join(codexHome, "sessions"), join(codexHome, "archived_sessions")] }),
    antigravity: antigravitySource(join(where.home, ".gemini", "antigravity-cli")),
  }
}

/** One transcript message as devices get it: text, tool calls with a short input, tool results cut short. */
function shapeMessage(message) {
  const of = type => message.blocks.filter(block => block.type === type)
  return {
    role: message.role,
    at: message.timestamp,
    text: of("text").map(block => block.text).join("\n\n"),
    tools: of("tool_call").map(block => ({ id: block.toolCallId, name: block.toolName, input: cut(block.toolInput ?? "", 200) })),
    results: of("tool_result").map(block => ({ id: block.toolCallId, text: cut(block.text ?? "", 500), error: Boolean(block.isError) })),
  }
}

function parseId(id) {
  const [, tool, native] = /^(claude|codex|antigravity):(.+)$/.exec(String(id)) ?? []
  if (!tool) throw new FleetlinkError("invalid_request", "Use a session id from sessions.list.")
  return { tool, native }
}

const MAX_IDS = 50 // sessions one `sessions.list` may ask for by id
const HEAD = 20 // messages read from the top of a new session file for its first prompt and folder

/** A source over one session file's folder, so finding the session does not walk every account. An Antigravity conversation reads only its own file already. */
const near = (tool, file) => tool === "antigravity" ? antigravitySource(dirname(dirname(file.path))) : createSource(tool, { paths: [dirname(file.path)] })

/** The title and folder a listing shows, from the library's summary of the session's first messages. */
const summary = session => ({ title: session.title ?? session.snippet ?? null, folder: session.cwd ?? null })

/** Session files, not the subagent transcripts Claude Code keeps beside them. */
const sessionFile = file => basename(file.path).includes(file.sessionId) && basename(dirname(file.path)) !== "subagents"

/**
 * First prompts and folders from the top of each file, through the library's own listing. Listing
 * whole sources reads every message of every active file, gigabytes on a busy computer.
 */
async function heads(tool, files) {
  if (files.length === 0) return []
  const source = {
    name: tool,
    available: () => true,
    async *read() {
      for (const file of files) {
        let count = 0
        for await (const message of near(tool, file).read({ sessionId: file.sessionId })) {
          yield message
          if (++count === HEAD) break
        }
      }
    },
  }
  return (await listSourceSessions(source, 0, files.length)).sessions
}

/**
 * Recent sessions from a cache refreshed in the background, transcript tails, and one file watcher
 * per watched session. `retain` and `release` count the subscribers of a topic. `sendable` names how
 * a listed session takes a message, or null.
 */
export function createSessions({ sources, events, recorder, logger, t3Dir, sendable, windowMs = 7 * DAY, perTool = 200, pollMs = 15_000 }) {
  const cache = { sessions: [], paths: new Map(), checkedAt: 0 }
  const summaries = new Map()
  let recent = new Map()
  let stamp
  let running
  const watchers = new Map()
  // Where the last watcher of a transcript stopped reading and the messages it held, newest path last.
  const positions = new Map()
  const remember = (path, w) => {
    positions.delete(path)
    positions.set(path, { position: w.position, recent: w.recent })
    if (positions.size > POSITIONS) positions.delete(positions.keys().next().value)
  }

  /** The newest session file per id, at most `perTool` per tool, touched within the window. */
  async function recentFiles() {
    const since = Date.now() - windowMs
    const found = new Map()
    for (const [tool, source] of Object.entries(sources)) {
      const files = (await source.files()).filter(file => file.mtime >= since && sessionFile(file)).sort((a, b) => b.mtime - a.mtime)
      let kept = 0
      for (const file of files) {
        const id = `${tool}:${file.sessionId}`
        if (found.has(id)) continue
        found.set(id, { ...file, tool })
        if (++kept === perTool) break
      }
    }
    return found
  }

  async function relist(threads) {
    for (const tool of Object.keys(sources)) {
      const fresh = [...recent.values()].filter(file => file.tool === tool && !summaries.has(`${tool}:${file.sessionId}`))
      for (const session of await heads(tool, fresh)) summaries.set(`${tool}:${session.id}`, summary(session))
    }
    for (const id of summaries.keys()) if (!recent.has(id)) summaries.delete(id)
    cache.sessions = [...recent].map(([id, file]) => ({
      id, tool: file.tool, title: null, folder: null, ...summaries.get(id), lastActivity: file.mtime,
      ...(threads.has(file.sessionId) && { t3: threads.get(file.sessionId) }),
    })).sort((a, b) => b.lastActivity - a.lastActivity)
    cache.paths = new Map([...recent].map(([id, file]) => [id, file.path]))
  }

  /** T3 can switch providers or delete a thread without touching either transcript. */
  function refresh(parent) {
    running ??= (async () => {
      const span = startSpan(recorder, { parent, hop: "handler", name: "sessions.refresh" })
      try {
        recent = await recentFiles()
        const files = [...recent.values()]
        const threads = t3Threads(t3Dir, files.map(file => file.sessionId))
        const next = JSON.stringify(files.map(file => [file.path, file.size, file.mtime, threads.get(file.sessionId)]))
        if (next !== stamp) {
          const first = stamp === undefined
          await relist(threads)
          stamp = next
          if (!first) events.append("sessions", { type: "changed" }, { trace: span.context })
          span.annotate({ relisted: true, sessions: cache.sessions.length })
        }
        cache.checkedAt = Date.now()
        span.end()
      } catch (error) {
        span.end("internal_error")
        logger.warn({ link: { event: "sessions_refresh_failed", message: error.message } })
      } finally {
        running = undefined
      }
    })()
    return running
  }

  const ready = refresh()
  const timer = setInterval(refresh, pollMs)
  timer.unref()

  /** The recent sessions, or with `ids` those sessions wherever they are, however old. */
  async function list({ sinceMs = 0, limit = 50, ids } = {}, ctx) {
    const span = startSpan(recorder, { parent: ctx?.trace, hop: "handler", name: "sessions.cache.read" })
    await ready
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > MAX_IDS || ids.some(id => typeof id !== "string"))) {
      throw new FleetlinkError("invalid_request", `ids is a list of at most ${MAX_IDS} session ids.`)
    }
    const found = ids
      ? await lookUp(ids)
      : cache.sessions.filter(session => session.lastActivity >= sinceMs).slice(0, Math.max(1, limit)).map(session => ({ ...session, path: cache.paths.get(session.id) }))
    const sessions = found.map(({ path, ...session }) => ({ ...session, send: sendable({ ...session, path }) }))
    span.end()
    return { sessions, cachedAt: cache.checkedAt, ageMs: Date.now() - cache.checkedAt, windowMs }
  }

  /** One at a time: each id not in the list walks its tool's session files. */
  async function lookUp(ids) {
    const found = []
    for (const id of ids) {
      const session = await entry(id)
      if (session) found.push(session)
    }
    return found
  }

  /** A session with its transcript path: the listed one, or one older than the list read from its file. */
  async function entry(id) {
    await ready
    const session = cache.sessions.find(item => item.id === id)
    if (session) return { ...session, path: cache.paths.get(id) }
    const found = await locate(id)
    if (!found) return undefined
    const [head] = await heads(found.tool, [found.file])
    const thread = t3Threads(t3Dir, [found.native]).get(found.native)
    return { id, tool: found.tool, title: null, folder: null, ...(head && summary(head)), lastActivity: found.file.mtime, ...(thread && { t3: thread }), path: found.path }
  }

  async function locate(id) {
    const { tool, native } = parseId(id)
    const file = recent.get(id) ?? (await sources[tool].files()).find(file => file.sessionId === native && sessionFile(file))
    return file && { source: near(tool, file), tool, native, path: file.path, file }
  }

  async function tail({ id, limit = RECENT } = {}, ctx) {
    const span = startSpan(recorder, { parent: ctx?.trace, hop: "handler", name: "session.file.read" })
    const found = await locate(id)
    const read = found && await readSourceSessionTail(found.source, found.native, { limit: Math.min(Math.max(1, limit), 500) })
    span.end(read ? "ok" : "not_found")
    if (!read) throw new FleetlinkError("not_found", "There is no session with that id.")
    return { id, total: read.total, messages: read.messages.map(shapeMessage) }
  }

  function startWatcher(topic) {
    const w = { count: 0, stopped: false, recent: [], position: undefined, turns: new Set() }
    const pull = (source, path) => {
      w.chain = w.chain.then(async () => {
        if (w.stopped) return
        const read = await source.resume(path, { position: w.position })
        w.position = read.position
        const shaped = read.messages.map(shapeMessage)
        if (read.restarted) {
          w.recent = shaped.slice(-RECENT)
          events.append(topic, { type: "reset", messages: w.recent })
        } else {
          for (const message of shaped) {
            const [trace] = [...w.turns].map(turn => turn.see(message)).filter(Boolean)
            events.append(topic, { type: "message", message }, trace && { trace })
          }
          w.recent = [...w.recent, ...shaped].slice(-RECENT)
        }
        remember(path, w)
      }).catch(error => logger.warn({ link: { event: "session_read_failed", message: error.message } }))
      return w.chain
    }
    w.ready = (async () => {
      const found = await locate(topic.slice("session:".length))
      if (!found || w.stopped) return false
      // A transcript watched before is read from where that watcher stopped. One rewritten since then reads from the top.
      const last = positions.get(found.path)
      const read = await found.source.resume(found.path, last && { position: last.position })
      const fresh = read.messages.slice(-RECENT).map(shapeMessage)
      w.position = read.position
      w.recent = last && !read.restarted ? [...last.recent, ...fresh].slice(-RECENT) : fresh
      remember(found.path, w)
      w.chain = Promise.resolve()
      if (w.stopped) return false
      let debounce
      w.pull = () => pull(found.source, found.path)
      // The folder, not the file: SQLite transcripts such as Antigravity's take new steps in a `-wal` file beside it.
      const watcher = watch(dirname(found.path), (_, name) => {
        // A `-shm` file changes whenever anyone reads, ours included, so only the database and its `-wal` count.
        if (!name?.startsWith(basename(found.path)) || name.endsWith("-shm")) return
        clearTimeout(debounce)
        debounce = setTimeout(w.pull, 50)
      })
      w.stop = () => { clearTimeout(debounce); watcher.close() }
      return true
    })().catch(error => {
      logger.warn({ link: { event: "session_read_failed", message: error.message } })
      return false
    })
    return w
  }

  function retain(topic) {
    if (!topic.startsWith("session:")) return
    const w = watchers.get(topic) ?? startWatcher(topic)
    watchers.set(topic, w)
    w.count += 1
  }

  function release(topic) {
    const w = watchers.get(topic)
    if (!w || --w.count > 0) return
    watchers.delete(topic)
    w.stopped = true
    w.stop?.()
  }

  /**
   * Keeps the session's watcher running while a sent message's turn is followed. Each new message
   * goes through `turn.see`, which returns the trace to append it under, if the turn claims it.
   * `settle` reads what the file holds now before resolving.
   */
  async function follow(id, turn, { since } = {}) {
    const topic = `session:${id}`
    retain(topic)
    const w = watchers.get(topic)
    const pending = !w.pull
    if (!(await w.ready)) {
      release(topic)
      throw new FleetlinkError("not_found", "There is no session with that id.")
    }
    w.turns.add(turn)
    if (pending && since !== undefined) {
      for (const message of w.recent) {
        const at = typeof message.at === "number" ? message.at : Date.parse(message.at ?? "")
        if (!Number.isNaN(at) && at >= since) turn.see(message)
      }
    }
    return {
      settle: () => w.pull(),
      stop() {
        if (w.turns.delete(turn)) release(topic)
      },
    }
  }

  async function snapshot(topic, ctx) {
    if (topic === "sessions") return { data: await list({}, ctx) }
    const w = watchers.get(topic)
    if (!w) return undefined
    const span = startSpan(recorder, { parent: ctx.trace, hop: "handler", name: "session.file.read", attributes: { watch: true } })
    const found = await w.ready
    span.end(found ? "ok" : "not_found")
    if (!found) return undefined
    return { data: { messages: w.recent }, seq: events.head(topic) }
  }

  return {
    list, tail, snapshot, retain, release, entry, follow, watching: () => watchers.size,
    close() {
      clearInterval(timer)
      for (const w of watchers.values()) {
        w.stopped = true
        w.stop?.()
      }
      watchers.clear()
    },
  }
}

/** The handler table. Each method names the scope it needs. */
export function sessionMethods(sessions, sender) {
  return {
    "sessions.list": { scope: "read", run: (params, ctx) => sessions.list(params ?? {}, ctx) },
    "sessions.tail": { scope: "read", run: (params, ctx) => sessions.tail(params ?? {}, ctx) },
    "session.send": { scope: "send", run: (params, ctx) => sender.send(sessions, params ?? {}, ctx) },
  }
}

/** Topics and the scope a subscriber needs. */
export const topicScope = topic => (topic === "sessions" || topic.startsWith("session:") ? "read" : undefined)

/** An event log whose subscribe also counts subscribers per topic, so a watcher runs only while someone listens. */
export function countedLog(events, sessions) {
  return Object.assign(Object.create(events), {
    subscribe(topic, listener) {
      sessions.retain(topic)
      const detach = events.subscribe(topic, listener)
      return () => {
        detach()
        sessions.release(topic)
      }
    },
  })
}
