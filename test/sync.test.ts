import assert from "node:assert/strict"
import { test } from "node:test"
import { parse, safeParse } from "valibot"
import { MachineBody } from "../server/utils/everyplace-schemas.ts"
import { eq, sql } from "drizzle-orm"
import { createWorkspace, deleteItem, deviceShareSessions, deviceSync, deviceSyncFromToken, getWorkspace, setPrimary, setSkillTarget, setTargetDefault, initializeWorkspaces, machineFromToken, removeMachine, requestDoctor, requestSync, saveItem, setShareSessions, setAgentMemory, updateMachine } from "../server/utils/everyplace.ts"
import { createWebhook, receiveWebhook, WebhookBody } from "../server/utils/webhooks.ts"
import { privateWorkspaces, testDb, pairComputer } from "./helpers.ts"
import { history } from "../server/databases/default/history.ts"
import { readInventory, saveInventory } from "../server/utils/connection-inventory.ts"
import { canRecordDirectRead, connectionRows, connectionSetupSource, inventoryDisplay, readPreference, readPreferenceName, recordDirectRead } from "../app/utils/connection-migration.ts"
import { connectionCatalog } from "../app/utils/connection-catalog.ts"

test("only the owner can edit a computer and its identity survives a sync", async () => {
  const db = testDb()
  const [ws, other] = await privateWorkspaces(db, "owner")
  const workspaceId = ws!.id
  const { token } = await pairComputer(db, "owner", workspaceId, "Laptop")
  const machine = await machineFromToken(db, "Bearer " + token)
  assert.equal((await getWorkspace(db, "owner", workspaceId)).machines[0]!.icon, null)
  for (const body of [{ name: " ", icon: "mini" }, { name: "Mac", icon: "other" }, { name: "Mac", icon: "ridge", revision: 1 }])
    assert.equal(safeParse(MachineBody, body).success, false)
  const edit = parse(MachineBody, { name: " Mac Studio ", icon: "desktop" })
  await assert.rejects(updateMachine(db, "another", workspaceId, machine.id, edit), { status: 404 })
  await assert.rejects(updateMachine(db, "owner", other!.id, machine.id, edit), { status: 404 })
  await updateMachine(db, "owner", workspaceId, machine.id, edit)
  await deviceSync(db, machine, { applied: 0, since: 0 })
  const { machines, revision } = await getWorkspace(db, "owner", workspaceId)
  assert.equal(machines[0]!.name, "Mac Studio")
  assert.equal(machines[0]!.icon, "desktop")
  assert.equal(revision, 0)
})

test("sync requests reach every paired computer on its next poll, even without content edits", async () => {
  const db = testDb()
  const [ws, other] = await privateWorkspaces(db, "owner")
  const pair = async (id: string, name: string) => {
    const { token } = await pairComputer(db, "owner", id, name)
    return machineFromToken(db, "Bearer " + token)
  }
  const first = await pair(ws!.id, "Laptop")
  const second = await pair(ws!.id, "Office")
  const isolated = await pair(other!.id, "Other")
  await saveItem(db, "owner", ws!.id, { kind: "instruction", name: "tone.md", body: "Be concise." })
  const poll = { since: 1, applied: 1 }
  assert.equal((await deviceSync(db, first, poll)).items, null)
  await assert.rejects(requestSync(db, "stranger", ws!.id), { status: 404 })
  assert.equal((await requestSync(db, "owner", ws!.id)).revision, 2)
  for (const machine of [first, second]) {
    const result = await deviceSync(db, machine, poll)
    assert.equal(result.items?.[0]?.body, "Be concise.")
    assert.equal((await deviceSync(db, machine, { applied: 2, since: 2 })).items, null)
  }
  assert.equal((await deviceSync(db, isolated, { applied: 0, since: 0 })).items, null)
})

test("session sharing is one switch for the account that every computer reads on sync", async () => {
  const db = testDb()
  const [ws, other] = await privateWorkspaces(db, "owner")
  const [stranger] = await privateWorkspaces(db, "stranger")
  const pair = async (id: string) => {
    const { token } = await pairComputer(db, "owner", id, "Laptop")
    return { token: "Bearer " + token, machine: await machineFromToken(db, "Bearer " + token) }
  }
  const first = await pair(ws!.id)
  const second = await pair(other!.id)
  const shared = async ({ machine }: { machine: Awaited<ReturnType<typeof machineFromToken>> }) => (await deviceSync(db, machine, { since: -1, applied: -1 })).shareSessions
  assert.equal(await shared(first), undefined)
  assert.deepEqual(await deviceShareSessions(db, first.token, false), { enabled: false })
  assert.equal(await shared(first), false)
  assert.equal(await shared(second), false)
  const added = await createWorkspace(db, "owner", "New")
  assert.equal(await shared(await pair(added.id)), false)
  assert.deepEqual(await deviceShareSessions(db, second.token), { enabled: false })
  assert.deepEqual((await db.select({ actor: history.actor }).from(history).where(eq(history.type, "access.sessions.changed"))).map(row => row.actor),
    [`machine:${first.machine.id}`, `machine:${first.machine.id}`])
  assert.equal((await getWorkspace(db, "stranger", stranger!.id)).shareSessions, true)
  await setShareSessions(db, "owner", true)
  assert.equal(await shared(second), undefined)
  await assert.rejects(deviceShareSessions(db, "Bearer lo_unknown", true), { status: 401 })
  await updateMachine(db, "owner", other!.id, second.machine.id, { skillsOnly: true })
  await assert.rejects(deviceShareSessions(db, second.token, false), { status: 403 })
  assert.deepEqual(await deviceShareSessions(db, second.token), { enabled: true })
})

test("the agent memory switch reaches one profile's full computers and starts on", async () => {
  const db = testDb()
  const [ws, other] = await privateWorkspaces(db, "owner")
  const pair = async (id: string) => machineFromToken(db, "Bearer " + (await pairComputer(db, "owner", id, "Laptop")).token)
  const [first, second] = [await pair(ws!.id), await pair(other!.id)]
  const memory = async (machine: typeof first) => (await deviceSync(db, machine, { since: -1, applied: -1 })).agentMemory
  assert.equal((await getWorkspace(db, "owner", ws!.id)).agentMemory, true)
  assert.equal(await memory(first), undefined)
  await assert.rejects(setAgentMemory(db, "stranger", ws!.id, false), { status: 404 })
  // Saving the same value again changes nothing, so the history keeps one event.
  for (let times = 0; times < 2; times++) assert.deepEqual(await setAgentMemory(db, "owner", ws!.id, false), { enabled: false })
  assert.deepEqual(await db.select({ data: history.data }).from(history).where(eq(history.type, "access.memory.changed")), [{ data: { enabled: false } }])
  assert.equal(await memory(first), false)
  assert.equal(await memory(second), undefined)
  await updateMachine(db, "owner", ws!.id, first.id, { skillsOnly: true })
  assert.equal(await memory(await machineFromToken(db, "Bearer " + (await pairComputer(db, "owner", ws!.id, "Desk")).token)), false)
  assert.equal(await memory(first), undefined)
})

test("skill destinations are scoped to one workspace, computer and agent", async () => {
  const db = testDb()
  const [ws, other] = await privateWorkspaces(db, "owner")
  const pair = async (id: string) => {
    const { token } = await pairComputer(db, "owner", id, "Laptop")
    return machineFromToken(db, "Bearer " + token)
  }
  const first = await pair(ws!.id)
  const second = await pair(ws!.id)
  const outside = await pair(other!.id)
  const skill = await saveItem(db, "owner", ws!.id, { kind: "skill", name: "notes", body: "Notes" })
  const script = await saveItem(db, "owner", ws!.id, { kind: "script", name: "check", body: "ok" })
  const poll = { since: -1, applied: -1, skillTargets: true }
  const target = { itemId: skill.id, agent: "codex" as const, enabled: false }
  const change = (enabled: boolean) => setSkillTarget(db, "owner", ws!.id, first.id, { ...target, enabled })
  await assert.rejects(change(false), { status: 409 })
  const before = await deviceSync(db, first, poll)
  await assert.rejects(setSkillTarget(db, "other", ws!.id, first.id, target), { status: 404 })
  await assert.rejects(setSkillTarget(db, "owner", ws!.id, outside.id, target), { status: 404 })
  await assert.rejects(setSkillTarget(db, "owner", ws!.id, first.id, { ...target, itemId: script.id }), { status: 404 })
  const revision = before.revision + 1
  assert.deepEqual(await change(false), { revision })
  assert.deepEqual(await change(false), { revision })
  assert.deepEqual((await deviceSync(db, first, { ...poll, since: before.revision })).items, [script, { ...skill, disabledAgents: ["codex"] }])
  assert.deepEqual((await deviceSync(db, second, poll)).items, [script, skill])
  assert.deepEqual((await getWorkspace(db, "owner", ws!.id)).machines.find(m => m.id === first.id)?.exclusions, [{ itemId: skill.id, agent: "codex" }])
  await setSkillTarget(db, "owner", ws!.id, first.id, { ...target, agent: "claude" })
  assert.deepEqual((await deviceSync(db, first, poll)).items, [script, { ...skill, disabledAgents: ["claude", "codex"] }])
  assert.deepEqual(await change(true), { revision: revision + 2 })
  assert.deepEqual((await deviceSync(db, first, poll)).items, [script, { ...skill, disabledAgents: ["claude"] }])
  assert.deepEqual((await deviceSync(db, first, { since: -1, applied: -1 })).items, [script])
  await deleteItem(db, "owner", ws!.id, skill.id)
  assert.deepEqual((await getWorkspace(db, "owner", ws!.id)).machines.find(m => m.id === first.id)?.exclusions, [])
})

test("connections get per-agent targets only on computers that report the capability", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const { token } = await pairComputer(db, "owner", ws!.id, "Laptop")
  const machine = await machineFromToken(db, "Bearer " + token)
  const docs = await saveItem(db, "owner", ws!.id, { kind: "connection", name: "Docs", body: "https://example.org/mcp" })
  const target = { itemId: docs.id, agent: "claude" as const, enabled: false }
  await assert.rejects(setSkillTarget(db, "owner", ws!.id, machine.id, target), { status: 409 })
  const old = { since: -1, applied: -1, skillTargets: true }
  assert.deepEqual((await deviceSync(db, machine, old)).items, [docs])
  await assert.rejects(setSkillTarget(db, "owner", ws!.id, machine.id, target), { status: 409 })
  const poll = { ...old, connectionTargets: true }
  await deviceSync(db, machine, poll)
  await setSkillTarget(db, "owner", ws!.id, machine.id, target)
  assert.deepEqual((await deviceSync(db, machine, poll)).items, [{ ...docs, disabledAgents: ["claude"] }])
  assert.deepEqual((await getWorkspace(db, "owner", ws!.id)).machines[0]?.exclusions, [{ itemId: docs.id, agent: "claude" }])
  assert.deepEqual((await deviceSync(db, machine, old)).items, [])
  await deviceSync(db, machine, poll)
  await setSkillTarget(db, "owner", ws!.id, machine.id, { ...target, agent: "codex" })
  assert.deepEqual((await deviceSync(db, machine, poll)).items, [])
})

test("instructions can be turned off per agent on a computer that reports its agents' files", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const { token } = await pairComputer(db, "owner", ws!.id, "Laptop")
  const machine = await machineFromToken(db, "Bearer " + token)
  const style = await saveItem(db, "owner", ws!.id, { kind: "instruction", name: "style.md", body: "Be brief." })
  const pdf = await saveItem(db, "owner", ws!.id, { kind: "skill", name: "pdf", body: "pdf" })
  const off = { itemId: style.id, agent: "gemini" as const, enabled: false }
  await assert.rejects(setSkillTarget(db, "owner", ws!.id, machine.id, off), { status: 409 })
  const poll = { since: -1, applied: -1, skillTargets: true, agentFiles: [] }
  await deviceSync(db, machine, poll)
  await setSkillTarget(db, "owner", ws!.id, machine.id, off)
  await assert.rejects(setSkillTarget(db, "owner", ws!.id, machine.id, { ...off, itemId: pdf.id }), { status: 404 })
  const items = (await deviceSync(db, machine, poll)).items!
  assert.deepEqual(items.find(item => item.id === style.id), { ...style, disabledAgents: ["gemini"] })
})

test("a new instruction stays off for the agents that have every instruction off on a computer", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const pair = async () => {
    const { token } = await pairComputer(db, "owner", ws!.id, "Laptop")
    return machineFromToken(db, "Bearer " + token)
  }
  const laptop = await pair()
  const office = await pair()
  for (const machine of [laptop, office]) await deviceSync(db, machine, { since: -1, applied: -1, agentFiles: [] })
  const tone = await saveItem(db, "owner", ws!.id, { kind: "instruction", name: "tone.md", body: "Be concise." })
  const tests = await saveItem(db, "owner", ws!.id, { kind: "instruction", name: "tests.md", body: "Run fj." })
  for (const item of [tone, tests]) await setSkillTarget(db, "owner", ws!.id, laptop.id, { itemId: item.id, agent: "claude", enabled: false })
  await setSkillTarget(db, "owner", ws!.id, office.id, { itemId: tone.id, agent: "claude", enabled: false })
  const style = await saveItem(db, "owner", ws!.id, { kind: "instruction", name: "style.md", body: "Short lines." })
  const exclusions = async (id: string) => (await getWorkspace(db, "owner", ws!.id)).machines.find(m => m.id === id)?.exclusions.filter(e => e.itemId === style.id)
  assert.deepEqual(await exclusions(laptop.id), [{ itemId: style.id, agent: "claude" }])
  assert.deepEqual(await exclusions(office.id), [], "an agent with only some instructions off gets the new one")
})

test("an instruction created for one computer starts off on every other computer and agent", async () => {
  const db = testDb({ logQuery(_query, params) {
    assert.ok(params.length <= 100, `D1 allows 100 bound parameters, got ${params.length}`)
  } })
  const [ws, other] = await privateWorkspaces(db, "owner")
  const pair = async (id = ws!.id) => {
    const { token } = await pairComputer(db, "owner", id, "Laptop")
    return machineFromToken(db, "Bearer " + token)
  }
  const laptop = await pair()
  const peers = await Promise.all(Array.from({ length: 9 }, () => pair()))
  const outside = await pair(other!.id)
  const body = { kind: "instruction" as const, name: "prefer.md", body: "Prefer direct reads." }
  await assert.rejects(saveItem(db, "owner", ws!.id, { ...body, machineId: outside.id }), { status: 404 })
  await assert.rejects(saveItem(db, "owner", ws!.id, { ...body, machineId: "mc_missing" }), { status: 404 })
  const item = await saveItem(db, "owner", ws!.id, { ...body, machineId: laptop.id })
  const off = async (id: string) => (await getWorkspace(db, "owner", ws!.id)).machines.find(m => m.id === id)?.exclusions.filter(e => e.itemId === item.id).map(e => e.agent).sort()
  assert.deepEqual(await off(laptop.id), [])
  const synced = async (machine: typeof laptop) => (await deviceSync(db, machine, { since: -1, applied: -1 })).items?.find(entry => entry.id === item.id)
  for (const peer of peers) {
    assert.deepEqual(await off(peer.id), ["antigravity", "claude", "codex", "gemini"])
    assert.equal(await synced(peer), undefined)
  }
  assert.deepEqual(await synced(laptop), item)
  const later = await pair()
  assert.deepEqual(await off(later.id), ["antigravity", "claude", "codex", "gemini"])
  assert.equal(await synced(later), undefined)
  await deviceSync(db, laptop, { since: -1, applied: -1, agentFiles: [] })
  await setSkillTarget(db, "owner", ws!.id, laptop.id, { itemId: item.id, agent: "claude", enabled: false })
  const general = await saveItem(db, "owner", ws!.id, { kind: "instruction", name: "shared.md", body: "Shared." })
  const sync = await deviceSync(db, later, { since: -1, applied: -1 })
  assert.deepEqual(sync.items, [general])
  assert.deepEqual((await deviceSync(db, laptop, { since: -1, applied: -1 })).items?.find(entry => entry.id === general.id)?.disabledAgents, ["claude"])
  for (let index = 0; index < 100; index++) {
    await saveItem(db, "owner", ws!.id, { ...body, name: `shared-${index}.md` })
  }
  const second = await saveItem(db, "owner", ws!.id, { ...body, name: "second.md", machineId: laptop.id })
  assert.deepEqual((await deviceSync(db, laptop, { since: -1, applied: -1 })).items?.find(entry => entry.id === second.id)?.disabledAgents, ["claude"])
})

test("confirmation unlocks verified preferences, and sync drops invalidated reads", async () => {
  const db = testDb()
  const [workspace] = await privateWorkspaces(db, "owner")
  const { id } = workspace!
  const { importProfile: profile } = await getWorkspace(db, "owner", id)
  const { token } = await pairComputer(db, "owner", id, "Laptop")
  const machine = await machineFromToken(db, "Bearer " + token)
  const connection = await saveItem(db, "owner", id, { kind: "connection", name: "Docs", body: "https://example.org/mcp" })
  const mail = await saveItem(db, "owner", id, { kind: "connection", name: "Mail", body: "https://mail.example.org/mcp" })
  const connections = [connection, mail]
  await saveInventory(db, "owner", id, { profile, version: 0, apps: [{ slug: "docs", accounts: ["saved"] }, { slug: "mail", accounts: ["saved"] }] })
  const inventory = () => readInventory(db, "owner", id)
  assert.equal(readPreference(inventoryDisplay(await inventory(), connections), profile, machine.id), undefined)
  for (const [slug, item] of [["docs", connection], ["mail", mail]] as const) {
    const report = recordDirectRead(await inventory(), slug, item, connections)!
    await saveInventory(db, "owner", id, { profile, ...report })
  }
  const body = readPreference(inventoryDisplay(await inventory(), connections), profile, machine.id)!
  const preference = await saveItem(db, "owner", id, { kind: "instruction", name: readPreferenceName, body, profile, machineId: machine.id })
  const initial = await deviceSync(db, machine, { since: -1, applied: -1 })
  assert.equal(initial.items?.find(item => item.id === preference.id)?.body, body)
  await saveItem(db, "owner", id, { ...connection, body: "https://example.org/new" })
  const changed = await deviceSync(db, machine, { since: initial.revision, applied: initial.revision })
  const filtered = changed.items?.find(item => item.id === preference.id)?.body
  assert.match(filtered!, /before Executor: Mail\./)
  assert.doesNotMatch(filtered!, /Docs/)
  const { version } = await inventory()
  await saveInventory(db, "owner", id, { profile, version, apps: [] })
  const revoked = await deviceSync(db, machine, { since: changed.revision, applied: changed.revision })
  assert.ok(revoked.items)
  assert.equal(revoked.items.find(item => item.id === preference.id), undefined)
  assert.ok((await getWorkspace(db, "owner", id)).items.some(item => item.id === preference.id))
})

test("an imported app's direct setup stays verifiable after saving a custom address", async () => {
  const db = testDb()
  const [workspace] = await privateWorkspaces(db, "owner")
  const { id } = workspace!
  const { importProfile: profile } = await getWorkspace(db, "owner", id)
  const catalog = connectionCatalog([{ id: "github", name: "GitHub", category: "Developer tools" }])
  const executor = await saveItem(db, "owner", id, { kind: "connection", name: "GitHub", body: "https://executor.example/mcp?connection=github" })
  await saveInventory(db, "owner", id, { profile, version: 0, apps: [{ slug: "github", accounts: ["saved"] }] })
  const imported = inventoryDisplay(await readInventory(db, "owner", id), [executor])
  const [before] = connectionRows([executor], imported, catalog)
  assert.equal(before?.setup?.name, "GitHub (direct)")
  assert.ok(before.setup.url)

  const source = connectionSetupSource(before.setup, imported)
  assert.ok(source)
  const direct = await saveItem(db, "owner", id, { kind: "connection", name: before.setup.name, body: "https://custom.example/mcp?mode=read", source })
  const [{ items }, inventory] = await Promise.all([getWorkspace(db, "owner", id), readInventory(db, "owner", id)])
  const connections = items.filter(item => item.kind === "connection")
  const display = inventoryDisplay(inventory, connections)
  const rows = connectionRows(connections, display, catalog)
  assert.equal(rows.length, 1)
  const [row] = rows
  assert.deepEqual(new Set(row!.items.map(item => item.id)), new Set([direct.id, executor.id]))
  assert.ok(canRecordDirectRead(row!.app, direct))
  assert.ok(!canRecordDirectRead(row!.app, executor))
  assert.equal(row!.setup, undefined)
  assert.equal(readPreference(display, profile, "mc_laptop"), undefined)

  await saveInventory(db, "owner", id, { profile, ...recordDirectRead(inventory, row!.app!.slug, direct, items)! })
  assert.equal(inventoryDisplay(await readInventory(db, "owner", id), connections)[0]?.status, "direct")
})

test("skills-only pairing filters the first response and every scope change refreshes the watcher", async () => {
  const db = testDb()
  const { id } = (await initializeWorkspaces(db, "owner"))[0]!
  const skill = await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "Notes" })
  await saveItem(db, "owner", id, { kind: "connection", name: "Work", body: "https://work.example/mcp" })
  await saveItem(db, "owner", id, { kind: "instruction", name: "work.md", body: "Private instructions" })
  await saveItem(db, "owner", id, { kind: "script", name: "check", body: "Private script" })
  const paired = await pairComputer(db, "owner", id, "Personal", true)
  assert.equal(paired.skillsOnly, true)
  const machine = await machineFromToken(db, "Bearer " + paired.token)
  const poll = { since: -1, applied: -1, modelSettings: true }
  const first = await deviceSync(db, machine, poll)
  assert.deepEqual(first.items, [skill])
  assert.deepEqual(first.modelRules, {})
  await assert.rejects(updateMachine(db, "other", id, machine.id, { skillsOnly: false }), { status: 404 })
  await updateMachine(db, "owner", id, machine.id, { skillsOnly: false })
  const full = await deviceSync(db, machine, { ...poll, since: first.revision })
  assert.equal(full.items?.length, 4)
  await updateMachine(db, "owner", id, machine.id, { skillsOnly: true })
  const limited = await deviceSync(db, machine, { ...poll, since: full.revision, connectionTargets: true })
  assert.deepEqual(limited.items, [skill])
  assert.equal(limited.skillsOnly, true)
  const connection = full.items!.find(item => item.kind === "connection")!
  await assert.rejects(setSkillTarget(db, "owner", id, machine.id, { itemId: connection.id, agent: "claude", enabled: true }), { status: 409 })
  await saveItem(db, "owner", id, { kind: "connection", name: "New", body: "https://new.example/mcp" })
  const next = await deviceSync(db, machine, { ...poll, since: limited.revision })
  assert.deepEqual(next.items, [skill])
  assert.equal((await getWorkspace(db, "owner", id)).machines[0]?.skillsOnly, true)
})

test("a poll cannot combine an old scope with a newly published connection URL", async () => {
  let beforeItems: (() => void) | undefined
  const db = testDb({ logQuery(query) {
    if (!query.includes('from "items"')) return
    const change = beforeItems
    beforeItems = undefined
    change?.()
  } })
  const { id } = (await initializeWorkspaces(db, "owner"))[0]!
  const original = await saveItem(db, "owner", id, { kind: "connection", name: "Work", body: "https://old.example/mcp" })
  const { token } = await pairComputer(db, "owner", id, "Personal")
  const machine = await machineFromToken(db, "Bearer " + token)

  beforeItems = () => {
    void db.run(sql`update machines set skills_only = 1 where id = ${machine.id}`)
    void db.run(sql`update items set body = 'https://new.example/mcp' where id = ${original.id}`)
  }
  const result = await deviceSync(db, machine, { since: -1, applied: -1 })
  assert.equal(beforeItems, undefined)
  assert.equal(result.skillsOnly, true)
  assert.deepEqual(result.items, [])
})

test("agent defaults reach new computers, keep overrides and reset without changing other agents", async () => {
  const db = testDb()
  const [ws, other] = await privateWorkspaces(db, "owner")
  const id = ws!.id
  const pair = async () => {
    const { token } = await pairComputer(db, "owner", id, "Laptop")
    return machineFromToken(db, "Bearer " + token)
  }
  const first = await pair()
  const docs = await saveItem(db, "owner", id, { kind: "connection", name: "Docs", body: "https://example.org/mcp" })
  const skill = await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "Notes" })
  const defaults = { itemIds: [docs.id, skill.id], agent: "codex" as const, enabled: false }
  const poll = { since: -1, applied: -1, skillTargets: true, connectionTargets: true }
  await assert.rejects(setTargetDefault(db, "owner", other!.id, defaults), { status: 404 })
  await assert.rejects(setTargetDefault(db, "other", id, defaults), { status: 404 })
  await assert.rejects(setTargetDefault(db, "owner", id, { ...defaults, itemIds: [docs.id, "it_missing"] }), { status: 404 })
  assert.deepEqual((await deviceSync(db, first, poll)).items, [docs, skill])
  await setTargetDefault(db, "owner", id, defaults)
  const second = await pair()
  const off = { ...docs, disabledAgents: ["codex"] }
  for (const computer of [first, second])
    assert.deepEqual((await deviceSync(db, computer, poll)).items, [off, { ...skill, disabledAgents: ["codex"] }])
  const override = (enabled: boolean | null) => setSkillTarget(db, "owner", id, first.id, { agent: "codex", itemId: docs.id, enabled })
  await override(true)
  await setTargetDefault(db, "owner", id, { ...defaults, enabled: true })
  await setTargetDefault(db, "owner", id, defaults)
  const workspace = await getWorkspace(db, "owner", id)
  assert.equal(workspace.items[0]?.targetDefaults?.codex, false)
  assert.deepEqual(workspace.machines[0]?.overrides, [{ itemId: docs.id, agent: "codex" }])
  assert.deepEqual((await getWorkspace(db, "owner", id, String(workspace.revision))).machines, workspace.machines)
  assert.deepEqual((await deviceSync(db, first, poll)).items?.[0], docs)
  assert.deepEqual((await deviceSync(db, second, poll)).items?.[0], off)
  await override(null)
  assert.deepEqual((await deviceSync(db, first, poll)).items?.[0], off)
})

test("a computer that keeps its list gets bodies only for items written since and read preferences", async () => {
  const db = testDb()
  const [ws] = await privateWorkspaces(db, "owner")
  const { importProfile: profile } = await getWorkspace(db, "owner", ws!.id)
  const machine = await machineFromToken(db, "Bearer " + (await pairComputer(db, "owner", ws!.id, "Laptop")).token)
  const skill = (name: string, body = name) => ({ kind: "skill" as const, name, body: `---\nname: ${name}\ndescription: ${name}\n---\n${body}` })
  const a = await saveItem(db, "owner", ws!.id, skill("a"))
  const b = await saveItem(db, "owner", ws!.id, skill("b"))
  const gone = await saveItem(db, "owner", ws!.id, skill("gone"))
  const script = await saveItem(db, "owner", ws!.id, { kind: "script", name: "run.sh", body: "echo" })
  const rules = await saveItem(db, "owner", ws!.id, { kind: "instruction", name: "rules.md", body: "Follow rules." })
  const conn = await saveItem(db, "owner", ws!.id, { kind: "connection", name: "GitHub", body: "https://github.example.org/mcp" })
  await saveInventory(db, "owner", ws!.id, {
    profile, version: 0,
    apps: [{ slug: "github", accounts: ["saved"], connection: { itemId: conn.id, readVersion: conn.version } }],
  })
  const prefBody = readPreference([{ status: "direct", name: "GitHub" }], profile, machine.id)!
  const pref = await saveItem(db, "owner", ws!.id, { kind: "instruction", name: readPreferenceName, body: prefBody, profile, machineId: machine.id })

  const baselinePoll = { applied: -1, since: -1, skillFiles: true, skillTargets: true, connectionTargets: true }
  const initial = await deviceSync(db, machine, baselinePoll)
  const stored = new Map(initial.items!.map(entry => [entry.id, entry]))
  const held = initial.revision
  const poll = { applied: held, since: held, skillFiles: true, skillTargets: true, connectionTargets: true, holdsItems: true }

  assert.equal((await deviceSync(db, machine, poll)).items, null)
  await saveItem(db, "owner", ws!.id, { ...skill("b", "new"), id: b.id, version: b.version })
  await deleteItem(db, "owner", ws!.id, gone.id)
  await setSkillTarget(db, "owner", ws!.id, machine.id, { itemId: a.id, agent: "codex", enabled: false })
  const answer = (await deviceSync(db, machine, poll)).items!
  const byId = new Map(answer.map(item => [item.id, item]))
  assert.deepEqual(byId.get(conn.id), { id: conn.id, held: true })
  assert.deepEqual(byId.get(rules.id), { id: rules.id, held: true })
  assert.deepEqual(byId.get(script.id), { id: script.id, held: true })
  assert.deepEqual(byId.get(a.id), { id: a.id, held: true, disabledAgents: ["codex"] })
  assert.equal(byId.get(b.id)?.id, b.id)
  assert.match(byId.get(b.id)?.body ?? "", /new$/)
  // Machine-specific read preference instructions are dynamically generated and never held.
  assert.equal("held" in byId.get(pref.id)!, false)
  assert.equal(byId.get(pref.id)?.body, prefBody)
  assert.equal(answer.length, 6)

  // CLI merge parity: merging held stubs against the previous list matches a full sync identically.
  const merged = answer.map(entry => {
    if ("held" in entry) {
      const { disabledAgents } = entry
      return { ...stored.get(entry.id)!, ...(disabledAgents && { disabledAgents }) }
    }
    return entry
  })
  const fullAnswer = (await deviceSync(db, machine, { ...poll, holdsItems: undefined })).items!
  assert.deepEqual(merged, fullAnswer)

  // Anything else is a full list, so an old client and a restored backup see what they always saw.
  for (const full of [{ ...poll, holdsItems: undefined }, { ...poll, skillFiles: false }, { ...poll, since: held + 100 }, { ...poll, since: -1 }]) {
    assert.equal((await deviceSync(db, machine, full)).items!.some(item => "held" in item), false)
  }
})

test("deviceSyncFromToken 1-trip steady-state matches full sync across flags, stale revision, doctor, skillsOnly and 401", async () => {
  const db = testDb()
  const [ws] = await privateWorkspaces(db, "owner")
  const id = ws!.id
  const primary = await pairComputer(db, "owner", id, "Primary")
  const full = await pairComputer(db, "owner", id, "Laptop")
  const skills = await pairComputer(db, "owner", id, "SkillsOnly", true)
  await setPrimary(db, "owner", id, primary.machineId, null)
  await updateMachine(db, "owner", id, primary.machineId, { cua: { preference: "preferred", instructions: "ok" } })
  const hook = await createWebhook(db, "owner", parse(WebhookBody, {
    id, name: "H", prompt: "go", provider: "claude", model: "claude-sonnet", project: "repo",
  }))
  const [, , , whId, whTok] = new URL(hook.url).pathname.split("/")
  await receiveWebhook(db, { id: whId!, token: whTok! }, new Request("https://example.org/h", { method: "POST", body: "{}" }))

  await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "Notes" })
  const fullAuth = `Bearer ${full.token}`
  const skillsAuth = `Bearer ${skills.token}`

  // Initial cold sync (`since: -1`) gets items
  const init = await deviceSyncFromToken(db, fullAuth, { since: -1, applied: -1 })
  assert.equal(init.revision, 1)
  assert.equal(init.items?.length, 1)

  // Steady-state (`since === revision`) returns hooks, cua, claudeFallback, modelRules, accountSelection, and records report fields
  const steadyReport = {
    since: init.revision, applied: init.revision,
    cua: true, claudeFallback: true, modelSettings: true, accountSelection: true,
    diskFree: 1234, memoryFree: 5678, load: { cpu: 12, cpuPeak: 34, memoryFreeLow: 4000 },
    jobs: ["j1"],
  }
  const steady = await deviceSyncFromToken(db, fullAuth, steadyReport)
  assert.deepEqual(steady, {
    revision: 1, items: null, hooks: true, cua: true, modelRules: {}, claudeFallback: null, accountSelection: {},
  })
  const stored = (await getWorkspace(db, "owner", id)).machines.find(m => m.id === full.machineId)!
  assert.equal(stored.diskFree, 1234)
  assert.equal(stored.memoryFree, 5678)
  assert.deepEqual(stored.load, { cpu: 12, cpuPeak: 34, memoryFreeLow: 4000 })
  assert.deepEqual(stored.jobs, ["j1"])

  // skillsOnly steady-state never receives hooks, cua, claudeFallback, accountSelection
  const skillsSteady = await deviceSyncFromToken(db, skillsAuth, {
    since: init.revision, applied: init.revision, cua: true, claudeFallback: true, modelSettings: true, accountSelection: true,
  })
  assert.deepEqual(skillsSteady, { revision: 1, items: null, skillsOnly: true, modelRules: {} })

  // Pending doctor surfaces doctorId on steady-state and completes cleanly when reported
  const doc = await requestDoctor(db, "owner", id, full.machineId)
  assert.equal((await deviceSyncFromToken(db, fullAuth, { since: 1, applied: 1 })).doctorId, doc.id)
  const completed = await deviceSyncFromToken(db, fullAuth, { since: 1, applied: 1, doctor: { id: doc.id, changed: 3 } })
  assert.equal("doctorId" in completed, false)
  assert.equal((await machineFromToken(db, fullAuth)).doctor?.result?.changed, 3)

  // Stale `since < revision` falls through cleanly and returns updated items
  await saveItem(db, "owner", id, { kind: "instruction", name: "a.md", body: "Hello" })
  const stale = await deviceSyncFromToken(db, fullAuth, { since: 1, applied: 1 })
  assert.equal(stale.revision, 2)
  assert.equal(stale.items?.length, 2)

  // Revoked token gets 401
  await removeMachine(db, "owner", id, full.machineId)
  await assert.rejects(deviceSyncFromToken(db, fullAuth, { since: 2, applied: 2 }), { status: 401 })
})
