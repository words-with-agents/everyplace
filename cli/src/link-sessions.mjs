import { existsSync, readdirSync, realpathSync, watch } from "node:fs"
import { stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { createSource, listSourceSessions, readSourceSessionTail } from "@agntn/sessions"
import { FleetlinkError } from "fleetlink"
import { startSpan } from "fleetlink/trace"
import { locations } from "./agent-files.mjs"
import { antigravitySource } from "./antigravity-sessions.mjs"
import { mapConcurrent } from "./map-concurrent.mjs"
import { t3Threads } from "./t3-threads.mjs"

// The agent sessions on this computer as `everyplace link serve` shows them to paired devices.

const DAY = 24 * 60 * 60 * 1000
const RECENT = 50
const POSITIONS = 32 // transcripts whose read position outlives their watcher
const cut = (text, max) => (text.length > max ? text.slice(0, max - 1) + "…" : text)

/** Every Claude Code `projects` folder: the home one and one per Teleproxy account, each listed once. */
function claudeProjects(env, where) {
  const accounts = join(poolDir(env, where), "claude")
  const home = locations("claude", where.home, env).home
  const dirs = [join(home, "projects"), ...(existsSync(accounts) ? readdirSync(accounts).map(name => join(accounts, name, "projects")) : [])]
  const projects = dirs.filter(dir => existsSync(dir)).map(dir => realpathSync(dir))
  // An empty paths array would make the reader scan the process's own Claude profile.
  return projects.length ? [...new Set(projects)] : [join(home, "projects")]
}

/** The Teleproxy pool sits in `<data>/accounts` unless TELEPROXY_POOL_DIR moves it. */
export const poolDir = (env, where) => env.TELEPROXY_POOL_DIR || join(where.data, "accounts")

/** Where the transcripts live. */
export function sessionSources(env, where) {
  const codexHome = locations("codex", where.home, env).home
  return {
    claude: createSource("claude", { paths: claudeProjects(env, where) }),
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
const IO_CONCURRENCY = 12

/** A source over one session file's folder, so finding the session does not walk every account. An Antigravity conversation reads only its own file already. */
const near = (tool, file) => tool === "antigravity" ? antigravitySource(dirname(dirname(file.path))) : createSource(tool, { paths: [dirname(file.path)] })

/** The title and folder a listing shows, from the library's summary of the session's first messages. */
const summary = session => ({ title: session.title ?? session.snippet ?? null, folder: session.cwd ?? null })

/** Session files, not the subagent transcripts Claude Code keeps beside them. */
const sessionFile = file => basename(file.path).includes(file.sessionId) && basename(dirname(file.path)) !== "subagents"

async function readHead(tool, file) {
  const messages = []
  for await (const message of near(tool, file).read({ sessionId: file.sessionId })) {
    messages.push(message)
    if (messages.length === HEAD) break
  }
  return messages
}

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
      for (let i = 0; i < files.length; i += IO_CONCURRENCY) {
        const chunk = files.slice(i, i + IO_CONCURRENCY)
        const batches = await Promise.all(chunk.map(file => readHead(tool, file)))
        for (const batch of batches) yield* batch
      }
    },
  }
  return (await listSourceSessions(source, 0, files.length)).sessions
}

/**
 * Recent sessions from a cache, transcript tails, and one file watcher per watched session. The cache
 * is checked every `pollMs` while a device is subscribed to `sessions`, and a read by that device
 * answers from the cache while the check runs behind it. With nobody subscribed, a read checks it
 * first when the last check is older than that. `retain` and `release` count the
 * subscribers of a topic. `sendable` names how a listed session takes a message, or null.
 */
export function createSessions({ sources, events, recorder, logger, t3Dir, sendable, windowMs = 7 * DAY, perTool = 200, pollMs = 15_000 }) {
  const cache = { sessions: [], paths: new Map(), checkedAt: 0 }
  const summaries = new Map()
  let recent = new Map()
  let stamp
  let running
  let endedAt = 0 // the last refresh, failed ones too, so a broken source is not walked again on every read
  let listeners = 0
  let owed = false // subscribers were answered from an old list, or a check failed, and have not heard from a check since
  let timer
  const watchers = new Map()
  // Where the last watcher of a transcript stopped reading and the messages it held, if it read them, newest path last.
  const positions = new Map()
  const remember = (path, w) => {
    positions.delete(path)
    positions.set(path, { position: w.position, recent: w.recent })
    if (positions.size > POSITIONS) positions.delete(positions.keys().next().value)
  }

  /** The newest session file per id, at most `perTool` per tool, touched within the window. */
  async function recentFiles() {
    const since = Date.now() - windowMs
    const entries = Object.entries(sources)
    const lists = await Promise.all(entries.map(([, source]) => source.files()))
    const found = new Map()
    for (let i = 0; i < entries.length; i++) {
      const [tool] = entries[i]
      const files = lists[i].filter(file => file.mtime >= since && sessionFile(file)).sort((a, b) => b.mtime - a.mtime)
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
    const tools = Object.keys(sources)
    const listed = await Promise.all(tools.map(async tool => {
      const fresh = [...recent.values()].filter(file => file.tool === tool && !summaries.has(`${tool}:${file.sessionId}`))
      return [tool, await heads(tool, fresh)]
    }))
    for (const [tool, sessions] of listed) {
      for (const session of sessions) summaries.set(`${tool}:${session.id}`, summary(session))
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
        let changed = false
        if (next !== stamp) {
          changed = stamp !== undefined
          await relist(threads)
          stamp = next
          span.annotate({ relisted: true, sessions: cache.sessions.length })
        }
        cache.checkedAt = Date.now()
        if (changed || owed) {
          owed = false
          events.append("sessions", { type: "changed" }, { trace: span.context })
        }
        span.end()
      } catch (error) {
        span.end("internal_error")
        owed ||= listeners > 0
        logger.warn({ link: { event: "sessions_refresh_failed", message: error.message } })
      } finally {
        endedAt = Date.now()
        running = undefined
      }
    })()
    return running
  }

  /** Resolves once the cache is at most `pollMs` old. Readers that find it older share one refresh. */
  const current = parent => (Date.now() - endedAt >= pollMs ? refresh(parent) : undefined)
  void current()

  /** The recent sessions, or with `ids` those sessions wherever they are, however old. */
  async function list({ sinceMs = 0, limit = 50, ids } = {}, ctx) {
    const span = startSpan(recorder, { parent: ctx?.trace, hop: "handler", name: "sessions.cache.read" })
    const checking = current(ctx?.trace)
    // A device watching the list gets the cached one at once, and hears `changed` when the check ends.
    if (checking && ids === undefined && listeners > 0 && cache.checkedAt > 0) owed = true
    else await checking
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

  /** Resolves requested ids concurrently with bounded I/O, preserving input order and reusing each tool's file list. */
  async function lookUp(ids) {
    const toolFiles = new Map()
    const sessions = await mapConcurrent(ids, IO_CONCURRENCY, id => entry(id, toolFiles))
    return sessions.filter(Boolean)
  }

  /** A session with its transcript path: the listed one, or one older than the list read from its file. */
  async function entry(id, toolFiles) {
    await current()
    const session = cache.sessions.find(item => item.id === id)
    if (session) return { ...session, path: cache.paths.get(id) }
    const found = await locate(id, toolFiles)
    if (!found) return undefined
    const [head] = await heads(found.tool, [found.file])
    const thread = t3Threads(t3Dir, [found.native]).get(found.native)
    return { id, tool: found.tool, title: null, folder: null, ...(head && summary(head)), lastActivity: found.file.mtime, ...(thread && { t3: thread }), path: found.path }
  }

  async function locate(id, toolFiles) {
    const { tool, native } = parseId(id)
    await current()
    let file = recent.get(id)
    if (!file) {
      let filesPromise = toolFiles?.get(tool)
      if (!filesPromise) {
        filesPromise = sources[tool].files()
        toolFiles?.set(tool, filesPromise)
      }
      file = (await filesPromise).find(item => item.sessionId === native && sessionFile(item))
    }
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

  /** Two reads of one transcript, one after the other, as one read. */
  const joined = (first, next) => ({
    position: next.position,
    restarted: first.restarted || next.restarted,
    messages: next.restarted ? next.messages : [...first.messages, ...next.messages],
  })

  /**
   * `following` is set when a sent message's turn opens the watcher. A turn needs only what the
   * transcript gains, so `w.recent` stays undefined until a snapshot asks for it.
   */
  function startWatcher(topic, following) {
    const w = { count: 0, stopped: false, recent: undefined, position: undefined, turns: new Set() }
    /** One read at a time, so each message is appended once. */
    const queue = (path, step) => {
      w.chain = w.chain.then(async () => {
        if (w.stopped) return
        await step()
        remember(path, w)
      }).catch(error => logger.warn({ link: { event: "session_read_failed", message: error.message } }))
      return w.chain
    }
    const take = (read) => {
      w.position = read.position
      const shaped = read.messages.map(shapeMessage)
      if (read.restarted) {
        w.recent = shaped.slice(-RECENT)
        events.append(topic, { type: "reset", messages: w.recent })
        return
      }
      for (const message of shaped) {
        const [trace] = [...w.turns].map(turn => turn.see(message)).filter(Boolean)
        events.append(topic, { type: "message", message }, trace && { trace })
      }
      w.recent &&= [...w.recent, ...shaped].slice(-RECENT)
    }
    /**
     * Reads the transcript from the top for a watcher that started at its end. The transcript can
     * grow during that read, so the watcher's own position and the whole read both catch up until
     * the whole read finds nothing new: then both stopped at the same line.
     */
    async function whole(source, path) {
      if (w.recent) return
      let mine = { position: w.position, restarted: false, messages: [] }
      let all = await source.resume(path)
      for (;;) {
        mine = joined(mine, await source.resume(path, { position: mine.position }))
        const rest = await source.resume(path, { position: all.position })
        all = joined(all, rest)
        if (!rest.restarted && rest.messages.length === 0) break
      }
      take(mine)
      w.recent = all.messages.slice(-RECENT).map(shapeMessage)
    }
    w.ready = (async () => {
      const found = await locate(topic.slice("session:".length))
      if (!found || w.stopped) return false
      // A transcript watched before is read from where that watcher stopped. One rewritten since then reads from the top.
      const last = positions.get(found.path)
      const kept = last && (following || last.recent) ? last : undefined
      // A turn's first watcher starts at the end, unless the file changed since `since`: those messages are the turn's to see.
      const quiet = async () => following.since === undefined || (await stat(found.path)).mtimeMs < following.since
      const end = !kept && following && await quiet()
      const read = await found.source.resume(found.path, kept ? { position: kept.position } : end ? { from: "end" } : undefined)
      w.fresh = read.messages.slice(-RECENT).map(shapeMessage)
      w.position = read.position
      w.recent = kept && !read.restarted ? kept.recent && [...kept.recent, ...w.fresh].slice(-RECENT) : end ? undefined : w.fresh
      remember(found.path, w)
      w.chain = Promise.resolve()
      if (w.stopped) return false
      let debounce
      w.pull = () => queue(found.path, async () => take(await found.source.resume(found.path, { position: w.position })))
      w.hydrate = () => queue(found.path, () => whole(found.source, found.path))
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

  /** The first subscriber to the list starts the poll where the last check left off, at once if that is overdue. */
  function poll() {
    timer = setTimeout(() => {
      void refresh()
      timer = setInterval(() => void refresh(), pollMs)
      timer.unref()
    }, Math.max(0, endedAt + pollMs - Date.now()))
    timer.unref()
  }

  function retain(topic, following) {
    if (topic === "sessions" && listeners++ === 0) poll()
    if (!topic.startsWith("session:")) return
    const w = watchers.get(topic) ?? startWatcher(topic, following)
    watchers.set(topic, w)
    w.count += 1
  }

  function release(topic) {
    if (topic === "sessions" && --listeners === 0) clearTimeout(timer)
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
    retain(topic, { since })
    const w = watchers.get(topic)
    const pending = !w.pull
    if (!(await w.ready)) {
      release(topic)
      throw new FleetlinkError("not_found", "There is no session with that id.")
    }
    w.turns.add(turn)
    if (pending && since !== undefined) {
      for (const message of w.fresh) {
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
    if (found && !w.recent) await w.hydrate()
    span.end(w.recent ? "ok" : "not_found")
    if (!w.recent) return undefined
    return { data: { messages: w.recent }, seq: events.head(topic) }
  }

  return {
    list, tail, snapshot, retain, release, entry, follow, watching: () => watchers.size,
    close() {
      clearTimeout(timer)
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
