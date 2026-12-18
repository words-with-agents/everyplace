// A `start` event: the owner pressed "Start a session" on a drop whose session is gone. Off until
// `everyplace drop enable --allow-start`. The new session gets ids only and reads the rest in Drop.
import { isAbsolute } from "node:path"
import { startText } from "./drop-deliver.mjs"
import { DEFAULT_ORIGIN } from "./drop-feed.mjs"
import { dropFiles, readJson, writeJson } from "./drop-oauth.mjs"
import { t3Home, t3Projects, t3StartModel } from "./recovery-t3.mjs"
import { directory, installedRunners, plan, runners } from "./webhooks.mjs"

const PER_HOUR = 6
const HOUR_MS = 60 * 60_000

const OFF = "Drop asked for a new session, but starting sessions is off. Turn it on with everyplace drop enable --allow-start."
const NO_PROJECT = "Drop asked for a new session without a project."
const BUSY = "Another session that Drop started is still running, so a new one did not start."
const LIMITED = `Drop asked for more than ${PER_HOUR} new sessions in an hour, so this one did not start.`
const NOT_FOLDER = "The project Drop named is not a folder on this computer."
const NO_MATCH = name => `No T3 project on this computer matches ${name}.`
const MANY_MATCH = name => `More than one T3 project on this computer matches ${name}. Give Drop the project's folder instead.`
const NO_STATE = "T3's projects could not be read on this computer. Press Start again in Drop."
const NO_MODEL = "T3 needs a model to go with the provider. Set one with everyplace drop enable --start-model <name>."

/**
 * The feed handler for `start` events. It returns as soon as the runner knows the new session id, as
 * `tool:id`; the run goes on in the background and only its exit is logged. It runs one start at a time,
 * at most 6 an hour, and never runs one event id twice, even after a restart. `onTurn` hears of a run that named its session, and when it exits.
 */
export function startHandler({ where, env, logger, now = Date.now }) {
  const files = dropFiles(where)
  let running = false

  const note = (error) => writeJson(files.status, { ...readJson(files.status), startError: error })
  const refuse = (event, error) => {
    note(error)
    logger.info({ dropStart: { event: "refused", id: event.id } })
    return { status: "failed" }
  }

  return async function start(event, { origin = DEFAULT_ORIGIN, onTurn } = {}) {
    const config = readJson(files.config) ?? {}
    const at = now()
    const starts = (readJson(files.starts) ?? []).filter(entry => !entry.confirmed || at - entry.at < HOUR_MS)
    const earlier = starts.find(entry => entry.origin === origin && entry.id === event.id)
    if (earlier) return earlier.ack ?? { status: "failed" }
    if (config.startOrigin !== origin) return refuse(event, OFF)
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
    const entry = { id: event.id, origin, at }
    starts.push(entry)
    writeJson(files.starts, starts)
    running = true
    const { runner } = chosen
    let reason, turn
    const ack = await new Promise((resolve) => {
      const delivered = id => {
        const session = `${runner}:${id}`
        if (!turn) onTurn?.({ session }, (turn = Promise.withResolvers()).promise)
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
    const saved = latest.find(item => item.origin === origin && item.id === event.id)
    saved.ack = ack
    writeJson(files.starts, latest)
    note(ack.status === "failed" ? reason ?? `${runner} stopped before it named a session.` : null)
    return ack
  }
}
