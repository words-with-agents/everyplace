import assert from "node:assert/strict"
import { test } from "node:test"
import { parse, safeParse } from "valibot"
import { computerSessions } from "../server/databases/default/everyplace.ts"
import { answerQuestion, deviceAnswer, saveActivity, workspaceActivity } from "../server/utils/computer-activity.ts"
import { claimPairing, createPairing, createWorkspace, deviceSync, getWorkspace, machineFromToken, removeMachine, updateMachine } from "../server/utils/everyplace.ts"
import { ActivityBody, MachineBody } from "../server/utils/everyplace-schemas.ts"
import { testDb, testKeys } from "./helpers.ts"

async function setup() {
  const db = testDb()
  const { id: workspaceId } = await createWorkspace(db, "owner", "Personal")
  const { id: otherWorkspaceId } = await createWorkspace(db, "owner", "Work")
  async function pair(name: string) {
    const { token } = await claimPairing(db, testKeys(db), (await createPairing(db, "owner", workspaceId)).code, name)
    return machineFromToken(db, testKeys(db), "Bearer " + token)
  }
  return { db, workspaceId, otherWorkspaceId, machine: await pair("Laptop"), pair }
}

test("only the owner can edit a computer and its identity survives a sync", async () => {
  const { db, workspaceId, otherWorkspaceId, machine } = await setup()
  assert.equal((await getWorkspace(db, "owner", workspaceId)).machines[0]!.icon, null)
  for (const body of [{ name: " ", icon: "mini" }, { name: "Mac", icon: "other" }, { name: "Mac", icon: "ridge", revision: 1 }])
    assert.equal(safeParse(MachineBody, body).success, false)
  const edit = parse(MachineBody, { name: " Mac Studio ", icon: "desktop" })
  await assert.rejects(updateMachine(db, "another", workspaceId, machine.id, edit), { status: 404 })
  await assert.rejects(updateMachine(db, "owner", otherWorkspaceId, machine.id, edit), { status: 404 })
  await updateMachine(db, "owner", workspaceId, machine.id, edit)
  await deviceSync(db, machine, { applied: 0, since: 0 })
  const { machines, revision } = await getWorkspace(db, "owner", workspaceId)
  assert.equal(machines[0]!.name, "Mac Studio")
  assert.equal(machines[0]!.icon, "desktop")
  assert.equal(revision, 0)
})

const now = Date.parse("2026-12-13T12:00Z")
const day = 86_400_000
const session = { id: "s1", agent: "codex", startedAt: now - 60_000, updatedAt: now, status: "running" } as const
const question = { text: "Which threads?", choices: ["All", "Open"], expiresAt: now + 60_000 }
const waiting = { ...session, status: "waiting", question } as const

test("device reports accept bounded metadata and only explicit questions", () => {
  for (const body of [{ clear: true }, { epoch: true }, { epoch: 0, sessions: [session] }, { epoch: 0, sessions: [waiting] }])
    assert.ok(safeParse(ActivityBody, body).success)
  for (const extra of [
    { machineId: "mc_spoof" }, { prompt: "private" }, { id: "../bad" }, { agent: " " }, { startedAt: now + 1 },
    { question }, { status: "waiting" }, { ...waiting, question: { ...question, choices: ["a", "a"] } },
    { ...waiting, question: { ...question, text: "a".repeat(501) } }, { ...waiting, question: { ...question, choices: ["only"] } },
  ]) assert.equal(safeParse(ActivityBody, { epoch: 0, sessions: [{ ...session, ...extra }] }).success, false)
  for (const body of [{ clear: false }, { clear: true, sessions: [session] }, { sessions: [session] }, { epoch: -1, sessions: [session] },
    { epoch: 0, sessions: [] }, { epoch: 0, sessions: [session, session] },
    { epoch: 0, sessions: Array.from({ length: 101 }, (_, i) => ({ ...session, id: String(i) })) }])
    assert.equal(safeParse(ActivityBody, body).success, false)
})

test("retries and stale reports cannot overwrite newer activity or keep a silent agent running", async () => {
  const { db, machine, workspaceId } = await setup()
  const sessions = Array.from({ length: 100 }, (_, i) => ({ ...session, id: String(i) }))
  await saveActivity(db, machine.id, { epoch: 0, sessions }, now)
  await saveActivity(db, machine.id, { epoch: 0, sessions: [{ ...sessions[0]!, status: "done", updatedAt: now + 1 }] }, now + 1)
  await saveActivity(db, machine.id, { epoch: 0, sessions }, now + 2)
  const latest = (await workspaceActivity(db, "owner", workspaceId, now + 2)).sessions
  assert.equal(latest.length, 100)
  assert.equal(latest[0]!.status, "done")
  assert.equal(latest[1]!.status, "running")
  const later = (await workspaceActivity(db, "owner", workspaceId, now + 120_001)).sessions
  assert.equal(later[0]!.status, "done")
  assert.equal(later[1]!.status, "idle")
})

test("questions are scoped to one workspace and computer, with exactly one winning reply", async () => {
  const { db, workspaceId, machine, otherWorkspaceId, pair } = await setup()
  const other = await pair("Mini")
  const request = { machineId: machine.id, id: waiting.id, answer: "Open" }
  await saveActivity(db, machine.id, { epoch: 0, sessions: [waiting] }, now)
  await saveActivity(db, other.id, { epoch: 0, sessions: [waiting] }, now)
  await assert.rejects(workspaceActivity(db, "another", workspaceId, now), { status: 404 })
  assert.deepEqual((await workspaceActivity(db, "owner", otherWorkspaceId, now)).sessions, [])
  await assert.rejects(answerQuestion(db, "another", workspaceId, request, now), { status: 404 })
  await assert.rejects(answerQuestion(db, "owner", otherWorkspaceId, request, now), { status: 409 })
  await assert.rejects(answerQuestion(db, "owner", workspaceId, { ...request, answer: "Maybe" }, now), { status: 409 })
  const results = await Promise.allSettled(question.choices.map(answer =>
    answerQuestion(db, "owner", workspaceId, { ...request, answer }, now)))
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1)
  await saveActivity(db, machine.id, { epoch: 0, sessions: [{ ...waiting, updatedAt: now + 1 }] }, now + 1)
  const winner = question.choices[results.findIndex(r => r.status === "fulfilled")]
  assert.deepEqual(await deviceAnswer(db, machine.id, waiting.id, now + 2), { answer: winner })
  assert.deepEqual(await deviceAnswer(db, other.id, waiting.id, now + 2), { answer: null })
  const rows = (await workspaceActivity(db, "owner", workspaceId, now + 2)).sessions
  assert.deepEqual(rows.filter(r => r.question).map(r => r.machineId), [other.id])
  await saveActivity(db, machine.id, { epoch: 0, sessions: [{ ...session, status: "done", updatedAt: now + 3 }] }, now + 3)
  assert.deepEqual(await deviceAnswer(db, machine.id, waiting.id, now + 4), { answer: null })
  await assert.rejects(answerQuestion(db, "owner", workspaceId, { ...request, machineId: other.id }, question.expiresAt), { status: 409 })
  assert.ok((await workspaceActivity(db, "owner", workspaceId, question.expiresAt)).sessions.every(r => !r.question && r.status !== "waiting"))
})

test("delivery grace allows only answers accepted before expiry", async () => {
  const { db, machine, workspaceId } = await setup()
  const request = { machineId: machine.id, id: waiting.id, answer: "Open" }
  await saveActivity(db, machine.id, { epoch: 0, sessions: [waiting, { ...waiting, id: "late" }] }, now)
  await answerQuestion(db, "owner", workspaceId, request, question.expiresAt - 1)
  await assert.rejects(answerQuestion(db, "owner", workspaceId, { ...request, id: "late" }, question.expiresAt), { status: 409 })
  assert.deepEqual(await deviceAnswer(db, machine.id, waiting.id, question.expiresAt + 500), { answer: "Open" })
  assert.deepEqual(await deviceAnswer(db, machine.id, waiting.id, question.expiresAt + 10_000), { answer: null })
})

test("expiry, opt-out and removal erase activity without touching other machines", async () => {
  const { db, workspaceId, machine, pair } = await setup()
  const other = await pair("Mini")
  for (const record of [
    { ...session, startedAt: 0, updatedAt: now - 30 * day - 1 },
    { ...session, updatedAt: now + day },
    { ...waiting, question: { ...question, expiresAt: now + day } },
  ]) await assert.rejects(saveActivity(db, machine.id, { epoch: 0, sessions: [session, { ...record, id: "old" }] }, now), { status: 422 })
  assert.equal((await db.select().from(computerSessions)).length, 0)
  await saveActivity(db, machine.id, { epoch: 0, sessions: [session] }, now)
  const later = now + 30 * day + 1
  assert.deepEqual((await workspaceActivity(db, "owner", workspaceId, later)).sessions, [])
  const recent = { ...session, id: "new", updatedAt: later }
  const pending = { epoch: 0, sessions: [recent] }
  for (const m of [machine, other]) await saveActivity(db, m.id, pending, later)
  await saveActivity(db, machine.id, { clear: true }, later)
  await assert.rejects(saveActivity(db, machine.id, pending, later), { status: 409 })
  assert.deepEqual((await db.select().from(computerSessions)).map(r => [r.machineId, r.id]), [[other.id, "new"]])
  assert.deepEqual(await saveActivity(db, machine.id, { epoch: true }, later), { epoch: 1 })
  await saveActivity(db, machine.id, { ...pending, epoch: 1 }, later)
  await removeMachine(db, "owner", workspaceId, other.id)
  await removeMachine(db, "owner", workspaceId, machine.id)
  assert.equal((await db.select().from(computerSessions)).length, 0)
})
