import assert from "node:assert/strict"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { createWorkspace, deleteItem, getWorkspace, getWorkspaceWithInventory, removeMachine, reportTailscale, requestDoctor, restrictToSkills, saveItem, saveModelRule, setDiscovery, setSkillTarget, setTargetDefault, updateMachine, type Db } from "../server/utils/everyplace.ts"
import { saveInventory } from "../server/utils/connection-inventory.ts"
import { applyWorkspacePoll, encodeMachineBlobs, encodeMachineTargets, type WorkspaceDetail, type WorkspacePoll } from "../shared/workspace.ts"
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
  assert.deepEqual(rows, [[1, 0, 0, 2, 0]])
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
  assert.deepEqual(rows, [[1, 1, 30, 2, 60]])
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

test("idle and delta polls omit unchanged static machine blobs, reuse references, and resend on any 1-byte change", async () => {
  const { d1Like: db, rows } = countedRows(testDb())
  const { id } = await createWorkspace(db, "owner", "Work")
  const computers = []
  for (let i = 0; i < 6; i++) computers.push(await pairComputer(db, "owner", id, `box-${i}`))
  const skill = await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "First" })

  const png = `data:image/png;base64,iVBORw0KGgo${"A".repeat(20_000)}` as const
  const setup = {
    cores: 8, memoryTotal: 16e9,
    skills: { claude: { everyplace: 1, elsewhere: 0 }, codex: { everyplace: 1, elsewhere: 0 }, antigravity: { everyplace: 0, elsewhere: 0 } },
    routing: { claude: "default" as const, codex: "default" as const },
  }
  const modelReport = { status: "applied" as const, models: [{ slug: "gpt-6.3-astra" }] }
  const agentFiles = [{ agent: "claude" as const, instructions: { path: "~/.claude/CLAUDE.md", exists: true, text: "x".repeat(20_000) } }]
  await db.update(everyplaceMachines).set({ icon: png, setup, modelReport, agentFiles, load: { cpu: 10, cpuPeak: 40, memoryFreeLow: 1e9 } })

  const read = () => getWorkspaceWithInventory(db, "owner", id) as Promise<WorkspaceDetail>
  const pollWithBlobs = (held: WorkspaceDetail) =>
    getWorkspaceWithInventory(db, "owner", id, null, String(held.revision), encodeMachineBlobs(held.machines, held.blobTags)) as Promise<WorkspacePoll>

  let held = await read()
  assert.equal(held.blobTags?.length, 6)

  // Idle poll: omits all static blobs, blobTags and targets, shrinks payload dramatically, and reuses the held workspace reference.
  rows.length = 0
  const idle = await pollWithBlobs(held)
  assert.deepEqual(rows, [[1, 0, 0, 6, 0]])
  const idleJson = JSON.stringify(idle)
  assert.ok(!/icon|setup|doctor|modelReport|agentFiles|tailscale|exclusions|overrides|blobTags/.test(idleJson))
  assert.ok(idleJson.length * 40 < JSON.stringify(held).length)
  // Simulate HTTP JSON round-trip.
  const idleParsed = JSON.parse(idleJson) as WorkspacePoll
  assert.equal(applyWorkspacePoll(held, idleParsed), held)

  // Backward compatibility: omitting `blobs` still sends every static blob.
  const legacyIdle = await getWorkspaceWithInventory(db, "owner", id, null, String(held.revision))
  assert.equal(legacyIdle.machines[0]!.icon, png)
  assert.deepEqual(legacyIdle.machines[0]!.agentFiles, agentFiles)

  // Malformed `blobs` safely falls back to sending blobs.
  const badBlobs = await getWorkspaceWithInventory(db, "owner", id, null, String(held.revision), "bad-format,mc_none:")
  assert.equal(badBlobs.machines[0]!.icon, png)

  // Live fields changed on 1 machine: still omits blobs for all 6 machines and reuses the 5 unchanged machine references.
  const firstId = computers[0]!.machineId
  await db.update(everyplaceMachines).set({
    lastSeen: held.machines[0]!.lastSeen + 30_000,
    load: { cpu: 25, cpuPeak: 60, memoryFreeLow: 8e8 },
    jobs: JSON.stringify(["job-a"]),
  }).where(eq(everyplaceMachines.id, firstId))
  const livePoll = JSON.parse(JSON.stringify(await pollWithBlobs(held))) as WorkspacePoll
  assert.ok(!/icon|setup|doctor|modelReport|agentFiles|tailscale/.test(JSON.stringify(livePoll)))
  const afterLive = applyWorkspacePoll(held, livePoll)!
  assert.deepEqual(afterLive, await read())
  assert.equal(afterLive.machines[0]!.jobs[0], "job-a")
  assert.equal(afterLive.machines[0]!.agentFiles, held.machines[0]!.agentFiles)
  for (let i = 1; i < 6; i++) assert.equal(afterLive.machines[i], held.machines[i])
  held = afterLive

  // 1-byte change to each blob field resends ONLY that 1 computer's blobs and matches a full read.
  const blobChanges: [string, () => Promise<unknown>][] = [
    ["icon 1-byte edit", () => updateMachine(db, "owner", id, firstId, { icon: `data:image/png;base64,iVBORw0KGgo${"A".repeat(19_999)}B` })],
    ["icon cleared to null", () => updateMachine(db, "owner", id, firstId, { icon: null })],
    ["agentFiles 1-byte edit", () => db.update(everyplaceMachines).set({ agentFiles: [{ agent: "claude", instructions: { path: "~/.claude/CLAUDE.md", exists: true, text: `${"x".repeat(19_999)}y` } }] }).where(eq(everyplaceMachines.id, firstId))],
    ["modelReport 1-byte edit", () => db.update(everyplaceMachines).set({ modelReport: { status: "applied", models: [{ slug: "gpt-6.3-astrb" }] } }).where(eq(everyplaceMachines.id, firstId))],
    ["setup 1-byte edit", () => db.update(everyplaceMachines).set({ setup: { ...setup, cores: 9 } }).where(eq(everyplaceMachines.id, firstId))],
    ["doctor requested", () => requestDoctor(db, "owner", id, firstId)],
    ["tailscale discovery enabled", () => setDiscovery(db, "owner", id, firstId, true)],
    ["tailscale peers reported", async () => {
      const [row] = await db.select({ discoveryId: everyplaceMachines.discoveryId }).from(everyplaceMachines).where(eq(everyplaceMachines.id, firstId))
      await reportTailscale(db, firstId, { discoveryId: row!.discoveryId!, peers: [{ id: "a".repeat(32), name: "peer-1", online: true }] })
    }],
    ["tailscale discovery disabled", () => setDiscovery(db, "owner", id, firstId, false)],
  ]
  for (const [label, mutate] of blobChanges) {
    await mutate()
    const poll = JSON.parse(JSON.stringify(await pollWithBlobs(held))) as WorkspacePoll
    assert.notEqual(poll.machines[0]!.icon, undefined, `${label}: edited computer must include blobs`)
    for (let i = 1; i < 6; i++) assert.equal(poll.machines[i]!.icon, undefined, `${label}: untouched computer ${i} must omit blobs`)
    const merged = applyWorkspacePoll(held, poll)!
    assert.deepEqual(merged, await read(), label)
    for (let i = 1; i < 6; i++) assert.equal(merged.machines[i], held.machines[i], `${label}: untouched computer ${i} reference reused`)
    held = merged
  }

  // Delta poll (item saved) with unchanged machine blobs still omits all static machine blobs.
  await saveItem(db, "owner", id, { ...skill, body: "Second" })
  const deltaPoll = JSON.parse(JSON.stringify(await pollWithBlobs(held))) as WorkspacePoll
  assert.equal(deltaPoll.items, null)
  assert.equal(deltaPoll.delta?.items[0]?.body, "Second")
  assert.ok(!/icon|setup|doctor|modelReport|agentFiles|tailscale/.test(JSON.stringify(deltaPoll)))
  held = applyWorkspacePoll(held, deltaPoll)!
  assert.deepEqual(held, await read())

  // Removing a machine keeps parity without resending remaining machines' blobs.
  await removeMachine(db, "owner", id, computers[5]!.machineId)
  const afterRemovePoll = JSON.parse(JSON.stringify(await pollWithBlobs(held))) as WorkspacePoll
  assert.ok(!/icon|setup|doctor|modelReport|agentFiles|tailscale/.test(JSON.stringify(afterRemovePoll)))
  held = applyWorkspacePoll(held, afterRemovePoll)!
  assert.deepEqual(held, await read())

  // Pairing a new machine: server sends its blobs, omits existing machines' blobs; missing targets trigger null fallback.
  const added = await pairComputer(db, "owner", id, "box-new")
  const afterAddPoll = JSON.parse(JSON.stringify(await pollWithBlobs(held))) as WorkspacePoll
  const addedMachine = afterAddPoll.machines.find(m => m.id === added.machineId)!
  assert.equal(addedMachine.icon, null)
  assert.equal(afterAddPoll.machines[0]!.icon, undefined)
  assert.equal(applyWorkspacePoll(held, afterAddPoll), null)

  // Unknown machine with omitted blobs triggers null fallback even when targets are present.
  const unknownOmitted: WorkspacePoll = {
    ...held,
    machines: [...held.machines, { ...addedMachine, exclusions: [], overrides: [], icon: undefined }],
  }
  assert.equal(applyWorkspacePoll(held, unknownOmitted), null)

  // Older server without `blobTags` or `targetTags` merges cleanly without leaving stale keys.
  const { blobTags: _ignoredBlobs, targetTags: _ignoredTargets, ...olderServer } = await read()
  assert.deepEqual(applyWorkspacePoll(held, olderServer), olderServer)
})

test("huge workspace switches to compact combined blobs tag and invalidates on any 1-byte change", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Fleet")
  const ids: string[] = []
  for (let i = 0; i < 100; i++) ids.push((await pairComputer(db, "owner", id, `node-${i}`)).machineId)
  await db.update(everyplaceMachines).set({ icon: "ridge" })

  const read = () => getWorkspaceWithInventory(db, "owner", id) as Promise<WorkspaceDetail>
  const held = await read()
  const encoded = encodeMachineBlobs(held.machines, held.blobTags)!
  assert.match(encoded, /^\*:[0-9a-f]{16}$/)

  const idle = JSON.parse(JSON.stringify(await getWorkspaceWithInventory(db, "owner", id, null, String(held.revision), encoded))) as WorkspacePoll
  assert.ok(!/icon|setup|doctor|modelReport|agentFiles|tailscale|blobTags/.test(JSON.stringify(idle)))
  assert.equal(applyWorkspacePoll(held, idle), held)

  // Any 1-byte change on 1 of the 100 computers invalidates the combined tag immediately.
  await updateMachine(db, "owner", id, ids[99]!, { icon: "tower" })
  const changed = JSON.parse(JSON.stringify(await getWorkspaceWithInventory(db, "owner", id, null, String(held.revision), encoded))) as WorkspacePoll
  assert.equal(changed.machines[99]!.icon, "tower")
  assert.deepEqual(applyWorkspacePoll(held, changed), await read())
})

test("delta polls omit unchanged machine targets, invalidate immediately on any target edit, and preserve inventory and modelRules refs", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  const computers = []
  for (let i = 0; i < 6; i++) computers.push(await pairComputer(db, "owner", id, `box-${i}`))
  await db.update(everyplaceMachines).set({ skillFiles: true, skillTargets: true, connectionTargets: true })

  const skills = []
  for (let i = 0; i < 40; i++) {
    skills.push(await saveItem(db, "owner", id, {
      kind: "skill",
      name: `skill-${String(i).padStart(2, "0")}`,
      body: `---\nname: skill-${i}\ndescription: Skill ${i}\n---\nBody`,
      ...(i % 2 === 0 && { machineId: computers[0]!.machineId }),
    }))
  }
  await saveInventory(db, "owner", id, { profile: "Work", version: 0, apps: [{ slug: "github", accounts: ["saved"] }] })
  const revBeforeRule = (await getWorkspace(db, "owner", id)).revision
  await saveModelRule(db, "owner", id, { revision: revBeforeRule, machineId: null, target: "claude", defaults: { model: "claude-opus-4-6" } })

  const read = () => getWorkspaceWithInventory(db, "owner", id) as Promise<WorkspaceDetail>
  const poll = (held: WorkspaceDetail) => getWorkspaceWithInventory(
    db, "owner", id, null, String(held.revision),
    encodeMachineBlobs(held.machines, held.blobTags),
    encodeMachineTargets(held.machines, held.targetTags),
  ) as Promise<WorkspacePoll>

  let held = await read()
  assert.equal(held.targetTags?.length, 6)

  // 1-item body edit: delta poll omits exclusions, overrides, targetTags, and keeps exact target & machine refs.
  await saveItem(db, "owner", id, { ...skills[1]!, body: "---\nname: skill-1\ndescription: Skill 1\n---\nEdited" })
  const legacyDelta = await getWorkspaceWithInventory(
    db, "owner", id, null, String(held.revision), encodeMachineBlobs(held.machines, held.blobTags),
  ) as WorkspacePoll
  assert.ok(legacyDelta.machines[1]!.exclusions && legacyDelta.machines[1]!.exclusions.length > 0)

  const compactDelta = JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll
  const compactJson = JSON.stringify(compactDelta)
  assert.ok(!/exclusions|overrides|targetTags/.test(compactJson))
  assert.ok(compactJson.length * 4 < JSON.stringify(legacyDelta).length)
  const afterEdit = applyWorkspacePoll(held, compactDelta)!
  assert.deepEqual(afterEdit, await read())
  assert.equal(afterEdit.machines[0], held.machines[0])
  assert.equal(afterEdit.machines[1]!.exclusions, held.machines[1]!.exclusions)
  assert.equal(afterEdit.inventory, held.inventory)
  assert.equal(afterEdit.modelRules, held.modelRules)
  held = afterEdit

  // Malformed `targets` param safely falls back to sending targets.
  await saveItem(db, "owner", id, { ...skills[1]!, version: skills[1]!.version + 1, body: "---\nname: skill-1\ndescription: Skill 1\n---\nEdited 2" })
  const badTargets = await getWorkspaceWithInventory(db, "owner", id, null, String(held.revision), null, "bad-entry,mc_missing:")
  assert.ok(Array.isArray(badTargets.machines[1]!.exclusions))
  held = applyWorkspacePoll(held, JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll)!
  assert.deepEqual(held, await read())

  // Single-computer target edit resends targets ONLY for that computer and reuses the other 5 machines.
  await setSkillTarget(db, "owner", id, computers[0]!.machineId, { itemId: skills[1]!.id, agent: "codex", enabled: false })
  const oneTargetPoll = JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll
  assert.ok(Array.isArray(oneTargetPoll.machines[0]!.exclusions))
  assert.ok(Array.isArray(oneTargetPoll.machines[0]!.overrides))
  for (let i = 1; i < 6; i++) {
    assert.equal(oneTargetPoll.machines[i]!.exclusions, undefined)
    assert.equal(oneTargetPoll.machines[i]!.overrides, undefined)
  }
  const afterOneTarget = applyWorkspacePoll(held, oneTargetPoll)!
  assert.deepEqual(afterOneTarget, await read())
  for (let i = 1; i < 6; i++) assert.equal(afterOneTarget.machines[i], held.machines[i])
  held = afterOneTarget

  // Target default edit invalidates every computer immediately.
  await setTargetDefault(db, "owner", id, { itemIds: [skills[1]!.id], agent: "claude", enabled: false })
  const defaultPoll = JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll
  for (let i = 0; i < 6; i++) assert.ok(Array.isArray(defaultPoll.machines[i]!.exclusions))
  held = applyWorkspacePoll(held, defaultPoll)!
  assert.deepEqual(held, await read())

  // Adding an opt-in skill invalidates targets immediately.
  const addedOptIn = await saveItem(db, "owner", id, { kind: "skill", name: "optin-new", body: "Opt-in", machineId: computers[0]!.machineId })
  const optInPoll = JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll
  assert.ok(Array.isArray(optInPoll.machines[1]!.exclusions))
  held = applyWorkspacePoll(held, optInPoll)!
  assert.deepEqual(held, await read())

  // Removing a computer keeps targetTags in sync on idle poll, and the next delta poll still omits targets.
  await removeMachine(db, "owner", id, computers[5]!.machineId)
  const afterRemoveIdle = JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll
  held = applyWorkspacePoll(held, afterRemoveIdle)!
  assert.deepEqual(held, await read())
  await saveItem(db, "owner", id, { ...addedOptIn, body: "Opt-in edited" })
  const afterRemoveDelta = JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll
  assert.ok(!/exclusions|overrides|targetTags/.test(JSON.stringify(afterRemoveDelta)))
  held = applyWorkspacePoll(held, afterRemoveDelta)!
  assert.deepEqual(held, await read())

  // Pairing a computer + editing an item sends targets for the new computer while omitting them for existing ones.
  const addedBox = await pairComputer(db, "owner", id, "box-new")
  await saveItem(db, "owner", id, { ...addedOptIn, version: addedOptIn.version + 1, body: "Opt-in edited 2" })
  const pairedDelta = JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll
  const newBoxEntry = pairedDelta.machines.find(m => m.id === addedBox.machineId)!
  assert.ok(Array.isArray(newBoxEntry.exclusions))
  assert.equal(pairedDelta.machines[0]!.exclusions, undefined)
  held = applyWorkspacePoll(held, pairedDelta)!
  assert.deepEqual(held, await read())

  // Heartbeat poll (lastSeen + load changed): preserves inventory and modelRules references while updating the machine.
  await db.update(everyplaceMachines).set({
    lastSeen: held.machines[0]!.lastSeen + 20_000,
    load: { cpu: 33, cpuPeak: 66, memoryFreeLow: 9e8 },
  }).where(eq(everyplaceMachines.id, computers[0]!.machineId))
  const heartbeat = JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll
  const afterHeartbeat = applyWorkspacePoll(held, heartbeat)!
  assert.notEqual(afterHeartbeat, held)
  assert.equal(afterHeartbeat.inventory, held.inventory)
  assert.equal(afterHeartbeat.modelRules, held.modelRules)
  assert.deepEqual(afterHeartbeat, await read())
  held = afterHeartbeat

  // When inventory or modelRules actually change, applyWorkspacePoll returns the updated reference.
  await saveInventory(db, "owner", id, { profile: "Work", version: held.inventory!.version, apps: [{ slug: "linear", accounts: ["saved"] }] })
  const invChanged = applyWorkspacePoll(held, JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll)!
  assert.notEqual(invChanged.inventory, held.inventory)
  assert.equal(invChanged.inventory?.apps[0]?.slug, "linear")
  assert.equal(invChanged.modelRules, held.modelRules)
  held = invChanged

  await saveModelRule(db, "owner", id, { revision: held.revision, machineId: null, target: "claude", defaults: { model: "claude-sonnet-4-6" } })
  const rulesChanged = applyWorkspacePoll(held, JSON.parse(JSON.stringify(await poll(held))) as WorkspacePoll)!
  assert.notEqual(rulesChanged.modelRules, held.modelRules)
  assert.equal(rulesChanged.inventory, held.inventory)
  assert.deepEqual(rulesChanged, await read())

  // Huge fleet (100 computers) uses compact combined `*:...` targets tag and invalidates on any 1-computer target edit.
  const fleet = await createWorkspace(db, "owner", "TargetsFleet")
  const fleetMachines: string[] = []
  for (let i = 0; i < 100; i++) fleetMachines.push((await pairComputer(db, "owner", fleet.id, `n-${i}`)).machineId)
  await db.update(everyplaceMachines).set({ skillFiles: true, skillTargets: true, connectionTargets: true })
  const fleetSkill = await saveItem(db, "owner", fleet.id, { kind: "skill", name: "fleet-skill", body: "V1", machineId: fleetMachines[0]! })
  const fleetHeld = await getWorkspaceWithInventory(db, "owner", fleet.id) as WorkspaceDetail
  const combinedTargets = encodeMachineTargets(fleetHeld.machines, fleetHeld.targetTags)!
  assert.match(combinedTargets, /^\*:[0-9a-f]{16}$/)
  await saveItem(db, "owner", fleet.id, { ...fleetSkill, body: "V2" })
  const fleetDelta = JSON.parse(JSON.stringify(await getWorkspaceWithInventory(
    db, "owner", fleet.id, null, String(fleetHeld.revision), encodeMachineBlobs(fleetHeld.machines, fleetHeld.blobTags), combinedTargets,
  ))) as WorkspacePoll
  assert.ok(!/exclusions|overrides|targetTags/.test(JSON.stringify(fleetDelta)))
  const fleetMerged = applyWorkspacePoll(fleetHeld, fleetDelta)!
  assert.deepEqual(fleetMerged, await getWorkspaceWithInventory(db, "owner", fleet.id))
  await setSkillTarget(db, "owner", fleet.id, fleetMachines[99]!, { itemId: fleetSkill.id, agent: "codex", enabled: true })
  const fleetInvalidated = JSON.parse(JSON.stringify(await getWorkspaceWithInventory(
    db, "owner", fleet.id, null, String(fleetMerged.revision), encodeMachineBlobs(fleetMerged.machines, fleetMerged.blobTags), combinedTargets,
  ))) as WorkspacePoll
  assert.ok(Array.isArray(fleetInvalidated.machines[99]!.overrides))
  assert.deepEqual(applyWorkspacePoll(fleetMerged, fleetInvalidated), await getWorkspaceWithInventory(db, "owner", fleet.id))
})
