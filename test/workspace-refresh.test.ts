import assert from "node:assert/strict"
import { test } from "node:test"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { createWorkspace, deleteItem, getWorkspace, getWorkspaceWithInventory, removeMachine, requestDoctor, restrictToSkills, saveItem, setSkillTarget, setTargetDefault, type Db } from "../server/utils/everyplace.ts"
import { applyWorkspacePoll, type WorkspaceDetail, type WorkspacePoll } from "../shared/workspace.ts"
import { seededDb, testDb, pairComputer } from "./helpers.ts"

/** Runs a batch the way D1 does and records how many rows each statement returned. */
function countedRows(db: Db) {
  const rows: number[][] = []
  const d1Like = Object.create(db, {
    batch: {
      async value(statements: Promise<unknown[]>[]) {
        const out = await Promise.all(statements)
        rows.push(out.map(result => result.length))
        return out
      },
    },
  }) as Db
  return { d1Like, rows }
}

test("workspace polls keep the current library while refreshing computers and access", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  const skill = await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "First" })
  const before = await getWorkspace(db, "owner", id)
  const since = String(before.revision)
  await pairComputer(db, "owner", id, "laptop")
  const doctor = await requestDoctor(db, "owner", id)
  await setAgentAccess(db, "owner", id, "read")
  const current = await getWorkspace(db, "owner", id, since)
  assert.equal(current.items, null)
  assert.equal(current.agentAccess, "read")
  assert.equal(current.machines[0]?.doctor?.id, doctor.id)
  assert.deepEqual((await getWorkspace(db, "owner", id)).items, before.items)
  await assert.rejects(getWorkspace(db, "other", id, since), { status: 404 })

  await saveItem(db, "owner", id, { ...skill, body: "Second" })
  const edited = await getWorkspace(db, "owner", id, since)
  assert.equal(edited.items?.[0]?.body, "Second")
  await deleteItem(db, "owner", id, skill.id)
  assert.deepEqual((await getWorkspace(db, "owner", id, String(edited.revision))).items, [])
})

test("an idle poll reads and sends no items or targets, and the dashboard keeps its own", async () => {
  const { d1Like: db, rows } = countedRows(testDb())
  const { id } = await createWorkspace(db, "owner", "Work")
  const laptop = await pairComputer(db, "owner", id, "laptop")
  await pairComputer(db, "owner", id, "desktop")
  for (let i = 0; i < 20; i++) await saveItem(db, "owner", id, { kind: "skill", name: `skill-${i}`, body: "Body ".repeat(200), machineId: laptop.machineId })
  const full = await getWorkspaceWithInventory(db, "owner", id) as WorkspaceDetail
  assert.ok(full.machines[1]!.exclusions.length)

  rows.length = 0
  const idle = await getWorkspaceWithInventory(db, "owner", id, null, String(full.revision))
  assert.deepEqual(rows, [[1, 0, 2, 0]])
  assert.equal(idle.items, null)
  assert.ok(!/exclusions|overrides/.test(JSON.stringify(idle)))
  assert.ok(JSON.stringify(idle).length * 5 < JSON.stringify(await getWorkspaceWithInventory(db, "owner", id, String(full.revision))).length)
  assert.deepEqual(applyWorkspacePoll(full, idle), full)
  assert.equal(applyWorkspacePoll(full, { ...idle, revision: idle.revision + 1 }), null)

  // A revision this database never handed out, as after a restore: the answer is the whole workspace.
  assert.deepEqual(await getWorkspaceWithInventory(db, "owner", id, null, String(full.revision + 5)), full)
  await assert.rejects(getWorkspaceWithInventory(db, "other", id, null, String(full.revision)), { status: 404 })
})

test("a computer that reports new capabilities between polls does not change the targets the dashboard keeps", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  const laptop = await pairComputer(db, "owner", id, "laptop")
  await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "First", machineId: laptop.machineId })
  const read = () => getWorkspaceWithInventory(db, "owner", id) as Promise<WorkspaceDetail>
  const held = await read()
  await db.update(everyplaceMachines).set({ skillTargets: true, connectionTargets: true, skillFiles: true, skillsOnly: false })
  const idle = await getWorkspaceWithInventory(db, "owner", id, null, String(held.revision))
  assert.equal(idle.revision, held.revision)
  assert.deepEqual(applyWorkspacePoll(held, idle), await read())
  assert.equal((await read()).machines[0]!.skillTargets, true)
})

test("a dashboard that polls with its revision ends with the same workspace as a full read after every write", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  const skill = await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "First" })
  const laptop = await pairComputer(db, "owner", id, "laptop")
  const supportTargets = () => db.update(everyplaceMachines).set({ skillTargets: true, connectionTargets: true, skillFiles: true })
  await supportTargets()
  const read = () => getWorkspaceWithInventory(db, "owner", id) as Promise<WorkspaceDetail>
  let held = await read()
  let fullReads = 0
  let desktop = ""
  const writes: Record<string, () => Promise<unknown>> = {
    "turn a skill off for one agent on a computer": () => setSkillTarget(db, "owner", id, laptop.machineId, { itemId: skill.id, agent: "codex", enabled: false }),
    "turn it back on": () => setSkillTarget(db, "owner", id, laptop.machineId, { itemId: skill.id, agent: "codex", enabled: true }),
    "clear the choice": () => setSkillTarget(db, "owner", id, laptop.machineId, { itemId: skill.id, agent: "codex", enabled: null }),
    "turn a skill off by default": () => setTargetDefault(db, "owner", id, { itemIds: [skill.id], agent: "claude", enabled: false }),
    "pair a computer": async () => { desktop = (await pairComputer(db, "owner", id, "desktop")).machineId },
    "add a skill for one computer": () => saveItem(db, "owner", id, { kind: "skill", name: "local", body: "Local", machineId: laptop.machineId }),
    "add an instruction": () => saveItem(db, "owner", id, { kind: "instruction", name: "rules.md", body: "Rules" }),
    "limit a computer to skills": () => restrictToSkills(db, desktop),
    "remove a computer": () => removeMachine(db, "owner", id, desktop),
    "delete a skill": () => deleteItem(db, "owner", id, skill.id),
  }
  for (const [name, write] of Object.entries(writes)) {
    await write()
    await supportTargets()
    const poll = await getWorkspaceWithInventory(db, "owner", id, null, String(held.revision))
    const merged = applyWorkspacePoll(held, poll)
    if (!merged) fullReads++
    held = merged ?? await read()
    assert.deepEqual(held, await read(), name)
  }
  // Pairing does not move the revision, so the new computer's targets come from a full read. So does a removed item.
  assert.equal(fullReads, 2)
})

test("a refresh after a save reads and sends only the saved item", async () => {
  const { d1Like: db, rows } = countedRows(testDb())
  const { id } = await createWorkspace(db, "owner", "Work")
  const laptop = await pairComputer(db, "owner", id, "laptop")
  await pairComputer(db, "owner", id, "desktop")
  const skills = []
  for (let i = 0; i < 30; i++) skills.push(await saveItem(db, "owner", id, { kind: "skill", name: `skill-${i}`, body: "Body ".repeat(200), ...(i % 2 && { machineId: laptop.machineId }) }))
  const read = () => getWorkspaceWithInventory(db, "owner", id) as Promise<WorkspaceDetail>
  const poll = (held: WorkspaceDetail) => getWorkspaceWithInventory(db, "owner", id, null, String(held.revision)) as Promise<WorkspacePoll>
  const held = await read()
  const bodies = (update: { items: unknown, delta?: { items: { body: string }[] } }) => JSON.stringify(update).match(/Body Body/g)?.length ?? 0

  await saveItem(db, "owner", id, { ...skills[7]!, body: "Body Body typed" })
  rows.length = 0
  const saved = await poll(held)
  assert.deepEqual(rows, [[1, 30, 2, 60]])
  assert.equal(saved.items, null)
  assert.deepEqual(saved.delta?.items.map(item => [item.name, item.body]), [["skill-7", "Body Body typed"]])
  assert.equal(saved.delta?.count, 30)
  assert.equal(bodies(saved), 1)
  assert.ok(JSON.stringify(saved).length * 4 < JSON.stringify(await read()).length)
  const merged = applyWorkspacePoll(held, saved)!
  assert.deepEqual(merged, await read())
  assert.equal(merged.items[0], held.items[0])

  // A tab that is several saves behind gets each of them once.
  await saveItem(db, "owner", id, { ...skills[8]!, name: "a-renamed", body: "Renamed" })
  await saveItem(db, "owner", id, { kind: "instruction", name: "rules.md", body: "Rules" })
  const behind = await poll(held)
  assert.deepEqual(behind.delta?.items.map(item => item.name), ["rules.md", "a-renamed", "skill-7"])
  assert.deepEqual(applyWorkspacePoll(held, behind), await read())
  assert.deepEqual(applyWorkspacePoll(merged, await poll(merged)), await read())

  // The delta carries no removals: the count gives one away, even when another item took its place.
  const current = await read()
  await deleteItem(db, "owner", id, skills[3]!.id)
  await saveItem(db, "owner", id, { kind: "skill", name: "skill-3", body: "Again" })
  const removed = await poll(current)
  assert.equal(removed.delta?.count, 31)
  assert.equal(applyWorkspacePoll(current, removed), null)
})

test("a merged refresh lists items in the order the server does", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  const read = () => getWorkspaceWithInventory(db, "owner", id) as Promise<WorkspaceDetail>
  await saveItem(db, "owner", id, { kind: "instruction", name: "b.md", body: "B" })
  let held = await read()
  for (const name of ["Z.md", "a.md", "ab.md", "\u{1F600}.md", "\u00E9.md", "a", "\u{1F600}\u{1F601}.md", "_.md"]) {
    await saveItem(db, "owner", id, { kind: "instruction", name, body: name })
    held = applyWorkspacePoll(held, await getWorkspaceWithInventory(db, "owner", id, null, String(held.revision)))!
    assert.deepEqual(held.items.map(item => item.name), (await read()).items.map(item => item.name))
  }
})

test("a dashboard and a server of different releases end with the same workspace", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  const skill = await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "First" })
  await pairComputer(db, "owner", id, "laptop")
  const read = () => getWorkspaceWithInventory(db, "owner", id) as Promise<WorkspaceDetail>
  const held = await read()
  await setTargetDefault(db, "owner", id, { itemIds: [skill.id], agent: "claude", enabled: false })
  const current = await read()

  // An older server answers a moved revision with everything, and an older dashboard still sends `since` and gets every item.
  assert.deepEqual(applyWorkspacePoll(held, current), current)
  assert.deepEqual((await getWorkspaceWithInventory(db, "owner", id, String(held.revision))).items, current.items)
})

test("items saved before the item revision existed still reach a dashboard that polls", async () => {
  const { db, migrate } = seededDb("20261225120000_item_revision")
  const { id } = await createWorkspace(db, "owner", "Work")
  for (const name of ["old", "untouched"])
    db.$client.prepare("INSERT INTO items (id, workspace_id, kind, name, body, updated_at) VALUES (?, ?, 'skill', ?, 'Old', 1)").run(name, id, name)
  migrate()
  const read = () => getWorkspaceWithInventory(db, "owner", id) as Promise<WorkspaceDetail>
  const held = await read()
  // A dashboard that last read before the migration cannot tell which items were written since, so it gets them all once.
  const poll = (have: number) => getWorkspaceWithInventory(db, "owner", id, null, String(have)) as Promise<WorkspacePoll>
  const older = await poll(held.revision - 1)
  assert.deepEqual(older.delta?.items.map(item => item.name), ["old", "untouched"])
  await saveItem(db, "owner", id, { ...held.items[0]!, body: "New" })
  const saved = await poll(held.revision)
  assert.deepEqual(saved.delta?.items.map(item => item.body), ["New"])
  assert.deepEqual(applyWorkspacePoll(held, saved), await read())
})
