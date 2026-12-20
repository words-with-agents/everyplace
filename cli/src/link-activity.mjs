import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import timers from "node:timers/promises"
import { FleetlinkError } from "fleetlink"
import { writeFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"

// What paired devices read live over `everyplace link`: usage-db sessions and open `everyplace ask` questions.
// Nothing here is uploaded. Questions live as files under <data>/link/questions.

const COLLECT_EVERY = 30_000
const KEEP_CLOSED = 60 * 60_000
export const offFile = where => join(where.data, "link", "off")
export const linkEnabled = where => !existsSync(offFile(where))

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

/** The `activity.list` and `activity.answer` link methods for this computer. */
export function activityMethods({ where, now = Date.now }) {
  let collected = 0
  let collecting
  const refresh = () => {
    if (collecting) return collecting
    if (now() - collected < COLLECT_EVERY) return Promise.resolve()
    collecting = import("./usage/index.mjs")
      .then(({ collect }) => collect(where))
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
        const machineId = existsSync(where.config) ? readJson(where.config).machineId : undefined
        return { computers: machineId ? [machineId] : [], sessions: [...rows.map(row => waitingRow(row, at)), ...activitySessions(where.data, at)], checkedAt: at }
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

  const startedAt = Date.now()
  const question = { id: randomUUID(), text, choices, startedAt, expiresAt: startedAt + timeout * 1000, status: "open" }
  const file = questionFile(where, question.id)
  mkdirSync(questionsDir(where), { recursive: true, mode: 0o700 })
  writeFile(file, JSON.stringify(question))
  let answer
  let answeredAt
  try {
    while (true) {
      const current = readJson(file)
      if (current.answer !== undefined) {
        answer = current.answer
        answeredAt = current.answeredAt
        break
      }
      const remaining = question.expiresAt - Date.now()
      if (remaining <= 0) throw new Error("Question timed out.")
      await timers.setTimeout(Math.min(1000, remaining))
    }
    log(answer)
    return 0
  } finally {
    writeFile(file, JSON.stringify({ ...question, answeredAt, status: answer ? "done" : "failed" }))
  }
}
