import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import timers from "node:timers/promises"
import { hash, writeFile } from "./files.mjs"
import { containsSecret } from "./redaction.mjs"

export async function ask(text, options, send, log) {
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
  const expiresAt = startedAt + timeout * 1000
  const session = { id: randomUUID(), agent: "Everyplace", startedAt }
  const report = (status, question) => {
    const updatedAt = question ? startedAt : Math.max(Date.now(), startedAt + 1)
    return send("activity", { sessions: [{ ...session, updatedAt, status, question }] }, question ? timeout * 1000 : 3000)
  }
  await report("waiting", { text, choices, expiresAt })
  let answer
  try {
    while (true) {
      // Only the server accepts answers. Poll once at the deadline for replies since the last read.
      const timeLeft = expiresAt - Date.now()
      const result = await send("answer", { id: session.id }, Math.max(3000, Math.min(timeLeft, 10000)))
      if (result.answer !== null) {
        if (!choices.includes(result.answer)) throw new Error("Unexpected answer from Everyplace.")
        answer = result.answer
        break
      }
      if (timeLeft <= 0) throw new Error("Question timed out.")
      const remaining = expiresAt - Date.now()
      if (remaining > 0) await timers.setTimeout(Math.min(3000, remaining))
    }
    log(answer)
    return 0
  } finally {
    try {
      await report(answer ? "done" : "failed")
    } catch {
      console.error("Could not update the question status in Everyplace.")
    }
  }
}

export async function shareActivity(data, rows, { pairing, epoch, send }) {
  const file = join(data, "activity-shared.json")
  const previous = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
  const sent = {}
  const changed = []
  for (const row of rows) {
    const { agent, startedAt, updatedAt, project, status } = row
    const id = hash(pairing + row.id)
    const session = { id, agent, startedAt, updatedAt, project: project || undefined, status }
    const fingerprint = hash(JSON.stringify([epoch, session]))
    if (previous[id] === fingerprint) sent[id] = fingerprint
    else changed.push({ session, fingerprint })
  }
  if (!changed.length && Object.keys(previous).length === rows.length) return
  try {
    for (let i = 0; i < changed.length; i += 100) {
      const batch = changed.slice(i, i + 100)
      await send("activity", { sessions: batch.map(entry => entry.session) })
      for (const { session, fingerprint } of batch) sent[session.id] = fingerprint
    }
  } finally {
    writeFile(file, JSON.stringify(sent))
  }
}
