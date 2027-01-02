import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, watch } from "node:fs"
import { join } from "node:path"
import timers from "node:timers/promises"
import { FleetlinkError } from "fleetlink"
import { listActions } from "./actions.mjs"
import { hash, pairingKey, writeFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"
import { linkEnabled } from "./link-policy.mjs"

// What paired devices read live over `everyplace link`: usage-db sessions, open `everyplace ask` questions,
// the fleetjobs report and automatic actions. Nothing here is uploaded. Questions live as files under <data>/link/questions.

const COLLECT_EVERY = 30_000
const ACTION_DAYS = 30
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const KEEP_CLOSED = 60 * 60_000
function requireLink(where) {
  if (!linkEnabled(where)) throw new FleetlinkError("link_off", "Session link is off.")
}

const questionsDir = where => join(where.data, "link", "questions")
const questionFile = (where, id) => join(questionsDir(where), `${id}.json`)
const readJson = file => JSON.parse(readFileSync(file, "utf8"))

function readQuestions(where) {
  const dir = questionsDir(where)
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith(".json")).flatMap((name) => {
    try {
      return [readJson(join(dir, name))]
    } catch {
      return [] // a file another process is still replacing
    }
  })
}

const isOpen = (question, now) => question.status === "open" && question.answer === undefined && question.expiresAt > now

function waitingRow({ id, startedAt, status, answer, answeredAt, text, choices, expiresAt }, now) {
  const open = isOpen({ status, answer, expiresAt }, now)
  return {
    id, agent: "Everyplace", startedAt, updatedAt: open ? startedAt : answeredAt ?? expiresAt,
    status: open ? "waiting" : answer !== undefined || status === "done" ? "done" : "failed",
    ...(open && { question: { text, choices, expiresAt } }),
  }
}

const pairing = where => existsSync(where.config) ? readJson(where.config) : undefined
/** The Everyplace machine ids this computer is paired as, so the reader can place each answer in its profile. */
const computers = config => config?.machineId ? [config.machineId] : []

/** An action without its local detail. The subject is hashed with the pairing key, so a thread's actions line up without revealing its id; detail stays here except a project name. */
export function actionRow(row, key) {
  const project = row.detail?.project
  return {
    id: row.id, at: row.at, kind: row.kind, actor: row.actor, subjectKind: row.subjectKind,
    subject: hash(key + row.subject), outcome: row.outcome,
    ...row.cause && { cause: row.cause },
    ...row.parentId && { parentId: row.parentId },
    ...typeof project === "string" && PROJECT.test(project) && { project },
  }
}

/** The `activity.*`, `jobs.report` and `actions.list` link methods for this computer. */
export function activityMethods({ where, env, now = Date.now }) {
  let collected = 0
  let collecting
  const refresh = () => {
    if (collecting) return collecting
    if (now() - collected < COLLECT_EVERY) return Promise.resolve()
    collecting = import("./usage/index.mjs")
      .then(({ collect }) => collect({ ...where, now: now() }))
      .then(() => { collected = now() })
      .finally(() => { collecting = undefined })
    return collecting
  }

  return {
    "activity.list": {
      scope: "read",
      async run() {
        requireLink(where)
        await refresh()
        const at = now()
        const { activitySessions } = await import("./usage/index.mjs")
        requireLink(where)
        const questions = readQuestions(where)
        for (const question of questions)
          if (at - question.expiresAt > KEEP_CLOSED) unlinkSync(questionFile(where, question.id))
        const rows = questions.filter(question => at - question.expiresAt <= KEEP_CLOSED)
        return { computers: computers(pairing(where)), sessions: [...rows.map(row => waitingRow(row, at)), ...activitySessions(where.data, at)], checkedAt: at }
      },
    },
    "activity.answer": {
      scope: "send",
      run({ id, answer } = {}) {
        requireLink(where)
        const file = typeof id === "string" && /^[\w-]+$/.test(id) ? questionFile(where, id) : undefined
        const question = file && existsSync(file) ? readJson(file) : undefined
        if (!question || !isOpen(question, now()) || !question.choices.includes(answer))
          throw new FleetlinkError("question_closed", "This question is closed or does not offer that answer.")
        writeFile(file, JSON.stringify({ ...question, answer, answeredAt: now() }))
        return { ok: true }
      },
    },
    "jobs.report": {
      scope: "read",
      async run() {
        requireLink(where)
        const { jobReport } = await import("./fleetjobs.mjs")
        const report = await jobReport(where.home, env, now()).catch((error) => {
          if (error.code === "ENOENT") return null // fleetjobs is not installed here
          throw error
        })
        requireLink(where)
        return { computers: computers(pairing(where)), report }
      },
    },
    "actions.list": {
      scope: "read",
      run({ limit = 50 } = {}) {
        requireLink(where)
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new FleetlinkError("invalid_request", "Ask for 1 to 200 actions.")
        const config = pairing(where)
        const key = config ? pairingKey(config) : ""
        const rows = listActions(where.data, { after: now() - ACTION_DAYS * 86_400_000, limit: limit + 1 })
        return { computers: computers(config), actions: rows.slice(0, limit).map(row => actionRow(row, key)), more: rows.length > limit, checkedAt: now() }
      },
    },
  }
}

/** `everyplace ask`: writes the question where `activity.list` shows it and waits for `activity.answer` to fill it in. */
export async function ask(text, options, where, log) {
  text = text.trim()
  const choices = (options.choice ?? []).map(choice => choice.trim())
  const timeout = Number(options.timeout ?? 300)
  if (!text || text.length > 500 || choices.length < 2 || choices.length > 6 ||
    new Set(choices).size !== choices.length || choices.some(choice => !choice || choice.length > 100))
    throw new Error("Provide one question (up to 500 characters) and 2–6 distinct choices (up to 100 characters each).")
  const localPath = /(?:^|[\s("'\x60])(?:\/|[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\\\\)/
  if ([text, ...choices].some(value => containsSecret(value) || localPath.test(value) || /\p{Cc}/u.test(value)))
    throw new Error("Remove credentials, local paths and control characters from the question and choices.")
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 1800) throw new Error("Specify --timeout in seconds from 1 to 1800.")
  const durationMs = options.timeoutMs === undefined ? timeout * 1000 : Number(options.timeoutMs)
  if (!Number.isFinite(durationMs) || durationMs < 1 || durationMs > 1800_000)
    throw new Error("Specify --timeout in seconds from 1 to 1800.")

  const startedAt = Date.now()
  const question = { id: randomUUID(), text, choices, startedAt, expiresAt: startedAt + durationMs, status: "open" }
  const dir = questionsDir(where)
  const target = `${question.id}.json`
  const file = questionFile(where, question.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFile(file, JSON.stringify(question))
  let answer
  let answeredAt
  let watcher
  let wake
  let notified = false
  try {
    try {
      watcher = watch(dir, (_, filename) => {
        if (filename && filename !== target) return
        notified = true
        if (wake) {
          const ac = wake
          wake = undefined
          ac.abort()
        }
      })
      watcher.on("error", () => {})
    } catch {
      // Fall back to the 1 s poll below when fs.watch is unavailable.
    }
    while (true) {
      notified = false
      let current
      try {
        current = readJson(file)
      } catch {
        current = undefined
      }
      if (current?.answer !== undefined) {
        answer = current.answer
        answeredAt = current.answeredAt
        break
      }
      const remaining = question.expiresAt - Date.now()
      if (remaining <= 0) throw new Error("Question timed out.")
      if (notified) continue
      const ac = new AbortController()
      wake = ac
      try {
        await timers.setTimeout(Math.min(1000, remaining), undefined, { signal: ac.signal })
      } catch (error) {
        if (error?.name !== "AbortError") throw error
      } finally {
        if (wake === ac) wake = undefined
      }
    }
    log(answer)
    return 0
  } finally {
    watcher?.close()
    writeFile(file, JSON.stringify({ ...question, answeredAt, status: answer ? "done" : "failed" }))
  }
}
