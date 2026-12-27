import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { readdirSync, readFileSync } from "node:fs"
import { test } from "node:test"
import type { SQLInputValue } from "node:sqlite"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-sqlite"
import { parse, safeParse } from "valibot"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import {
  createWorkspace,
  deviceSync,
  getMachineIconResponse,
  getWorkspace,
  getWorkspaceWithInventory,
  machineFromToken,
  machineIconUrl,
  reportTailscale,
  requestDoctor,
  setDiscovery,
  updateMachine,
  type Db,
} from "../server/utils/everyplace.ts"
import { MachineBody } from "../server/utils/everyplace-schemas.ts"
import { applyWorkspacePoll, encodeMachineBlobs, type WorkspaceDetail, type WorkspacePoll } from "../shared/workspace.ts"
import { pairComputer, seededDb, testDb } from "./helpers.ts"

const MIGRATION_ROOT = new URL("../server/databases/default/migrations/", import.meta.url)

function findBlobTagMigration(): string {
  const dirs = readdirSync(MIGRATION_ROOT, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
  const found = dirs.find(name => name.endsWith("_machine_blob_tag"))
  assert.ok(found, "Expected a *_machine_blob_tag migration directory")
  return found
}

// Valid 1x1 transparent PNG and a second distinct valid PNG payload for binary byte verification.
const PNG_1_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)
const PNG_1_DATA_URL: `data:image/png;base64,${string}` = `data:image/png;base64,${PNG_1_BYTES.toString("base64")}`

const PNG_2_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)
const PNG_2_DATA_URL: `data:image/png;base64,${string}` = `data:image/png;base64,${PNG_2_BYTES.toString("base64")}`

const LARGE_PNG_DATA_URL: `data:image/png;base64,${string}` = `data:image/png;base64,iVBORw0KGgo${"A".repeat(24_000)}`

const SAMPLE_SETUP = {
  cores: 8,
  memoryTotal: 16_000_000_000,
  skills: {
    claude: { everyplace: 3, elsewhere: 1 },
    codex: { everyplace: 2, elsewhere: 0 },
    antigravity: { everyplace: 1, elsewhere: 0 },
  },
  routing: { claude: "default" as const, codex: "default" as const },
}

const SAMPLE_MODEL_REPORT = {
  status: "applied" as const,
  models: [{ slug: "gpt-6.3-astra" }],
}

const SAMPLE_AGENT_FILES = [
  { agent: "claude" as const, instructions: { path: "~/.claude/CLAUDE.md", exists: true, text: "x".repeat(12_000) } },
]

function toSqlParams(params: unknown[]): SQLInputValue[] {
  return params.map((value) => {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || value instanceof Uint8Array) {
      return value
    }
    return String(value)
  })
}

function openLoggedDb() {
  const { db: base, migrate } = seededDb()
  migrate()
  const sqlite = base.$client
  const logged: { sql: string; params: SQLInputValue[] }[] = []
  const db: Db = drizzle({
    client: sqlite,
    logger: {
      logQuery(sqlText, params) {
        logged.push({ sql: sqlText, params: toSqlParams(params) })
      },
    },
  })
  return { db, sqlite, logged }
}

function readBlobTag(sqlite: ReturnType<typeof seededDb>["db"]["$client"], machineId: string): string | null {
  const row = sqlite.prepare("SELECT blob_tag FROM machines WHERE id = ?").get(machineId)
  if (!row || row.blob_tag === null || row.blob_tag === undefined) return null
  return String(row.blob_tag)
}

function toDetail(res: Awaited<ReturnType<typeof getWorkspaceWithInventory>>): WorkspaceDetail {
  assert.ok(Array.isArray(res.items))
  return {
    ...res,
    items: res.items,
    machines: res.machines.map((m) => {
      assert.ok(
        m.exclusions !== undefined
        && m.overrides !== undefined
        && m.icon !== undefined
        && m.setup !== undefined
        && m.doctor !== undefined
        && m.modelReport !== undefined
        && m.agentFiles !== undefined
        && m.tailscale !== undefined,
      )
      return {
        ...m,
        exclusions: m.exclusions,
        overrides: m.overrides,
        icon: m.icon,
        setup: m.setup,
        doctor: m.doctor,
        modelReport: m.modelReport,
        agentFiles: m.agentFiles,
        tailscale: m.tailscale,
      }
    }),
  }
}

function roundTripPoll(res: Awaited<ReturnType<typeof getWorkspaceWithInventory>>): WorkspacePoll {
  const parsed: unknown = JSON.parse(JSON.stringify(res))
  assert.ok(parsed && typeof parsed === "object" && "machines" in parsed)
  return Object.assign({}, res, parsed)
}

test("migration metadata, trigger idempotency, and upgrade from pre-migration DB backfill blob_tag cleanly", async () => {
  const migrationDir = findBlobTagMigration()
  const dirs = readdirSync(MIGRATION_ROOT, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
  const manifestRaw: unknown = JSON.parse(readFileSync(new URL("d1-migrations.json", MIGRATION_ROOT), "utf8"))
  assert.ok(manifestRaw && typeof manifestRaw === "object" && !Array.isArray(manifestRaw))
  const entries = Object.entries(manifestRaw)
  assert.deepEqual(entries.map(([dir]) => dir), dirs)
  entries.forEach(([, filename], index) => {
    assert.equal(typeof filename, "string")
    assert.ok(String(filename).startsWith(`${String(index).padStart(4, "0")}_`))
  })

  // Upgrade from a pre-migration database with populated machines (seeded via SQL before blob_tag existed).
  const { db, migrate } = seededDb(migrationDir)
  const sqlite = db.$client
  const ws = await createWorkspace(db, "owner", "Upgrade")
  const emptyId = "mc_preempty01"
  const richId = "mc_prerich02"
  sqlite.prepare(`
    INSERT INTO machines (id, workspace_id, name, token_hash, last_seen, created_at)
    VALUES (?, ?, 'EmptyBox', 'tok_empty', 1, 1)
  `).run(emptyId, ws.id)
  sqlite.prepare(`
    INSERT INTO machines (id, workspace_id, name, icon, token_hash, last_seen, setup, model_report, agent_files, created_at)
    VALUES (?, ?, 'RichBox', ?, 'tok_rich', 2, ?, ?, ?, 2)
  `).run(
    richId,
    ws.id,
    PNG_1_DATA_URL,
    JSON.stringify(SAMPLE_SETUP),
    JSON.stringify(SAMPLE_MODEL_REPORT),
    JSON.stringify(SAMPLE_AGENT_FILES),
  )

  migrate()

  // Trigger statements inside migration.sql must be idempotent if re-executed.
  const migrationSql = readFileSync(new URL(`${migrationDir}/migration.sql`, MIGRATION_ROOT), "utf8")
  const triggerStatements = migrationSql
    .split("--> statement-breakpoint")
    .map(s => s.trim())
    .filter(s => !s.includes("ALTER TABLE"))
  assert.ok(triggerStatements.length >= 2)
  sqlite.exec(triggerStatements.join(";\n"))

  const triggers = new Set(
    sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().map(row => String(row.name)),
  )
  assert.ok(triggers.has("machines_blob_tag_dirty"))
  assert.ok(triggers.has("machines_blob_tag_insert"))

  // Pre-existing rows start with blob_tag = NULL until first read lazily CAS-backfills them.
  assert.equal(readBlobTag(sqlite, emptyId), null)
  assert.equal(readBlobTag(sqlite, richId), null)

  const first = toDetail(await getWorkspaceWithInventory(db, "owner", ws.id))
  const emptyTag = readBlobTag(sqlite, emptyId)
  const richTag = readBlobTag(sqlite, richId)
  assert.ok(emptyTag && !emptyTag.startsWith("!") && emptyTag.length === 12)
  assert.ok(richTag && !richTag.startsWith("!") && richTag.length === 12)
  assert.equal(first.blobTags?.[0], emptyTag)
  assert.equal(first.blobTags?.[1], richTag)
  assert.equal(first.machines[0]!.icon, null)
  assert.equal(first.machines[1]!.icon, machineIconUrl(ws.id, richId, richTag))

  // Newly paired computer after migration starts warm with the exact empty blob tag.
  const freshBox = await pairComputer(db, "owner", ws.id, "FreshBox")
  assert.equal(readBlobTag(sqlite, freshBox.machineId), emptyTag)
})

test("machines_blob_tag_dirty fires on all 7 inputs, skips no-op deviceSync setup rewrites, and CAS rejects stale tags", async () => {
  const { db, sqlite } = openLoggedDb()
  const ws = await createWorkspace(db, "owner", "Triggers")
  const paired = await pairComputer(db, "owner", ws.id, "Laptop")
  const machine = await machineFromToken(db, `Bearer ${paired.token}`)
  const id = paired.machineId

  // Initial warm tag from insert trigger.
  const initialTag = readBlobTag(sqlite, id)
  assert.ok(initialTag && !initialTag.startsWith("!") && initialTag.length === 12)

  // Verify every one of the 7 watched inputs marks blob_tag dirty ('!<16 hex>') and produces a new warm tag on read.
  const mutations: [string, () => Promise<unknown>][] = [
    ["icon", () => updateMachine(db, "owner", ws.id, id, { icon: PNG_1_DATA_URL })],
    ["setup", () => deviceSync(db, machine, { applied: 0, since: 0, setup: SAMPLE_SETUP })],
    ["doctor", () => requestDoctor(db, "owner", ws.id, id)],
    ["model_report", () => deviceSync(db, machine, { applied: 0, since: 0, setup: SAMPLE_SETUP, modelReport: SAMPLE_MODEL_REPORT })],
    ["agent_files", () => deviceSync(db, machine, { applied: 0, since: 0, setup: SAMPLE_SETUP, agentFiles: SAMPLE_AGENT_FILES })],
    ["discovery_id (null -> non-null)", () => setDiscovery(db, "owner", ws.id, id, true)],
    ["tailscale", async () => {
      const [row] = await db.select({ discoveryId: everyplaceMachines.discoveryId }).from(everyplaceMachines).where(eq(everyplaceMachines.id, id))
      await reportTailscale(db, id, { discoveryId: row!.discoveryId!, peers: [{ id: "a".repeat(32), name: "peer-a", online: true }] })
    }],
    ["discovery_id (non-null -> null)", () => setDiscovery(db, "owner", ws.id, id, false)],
  ]

  let prevTag = initialTag
  for (const [label, mutate] of mutations) {
    await mutate()
    const dirtyTag = readBlobTag(sqlite, id)
    assert.match(dirtyTag ?? "", /^![0-9A-F]{16}$/, `${label}: expected dirty sentinel`)
    await getWorkspaceWithInventory(db, "owner", ws.id)
    const nextTag = readBlobTag(sqlite, id)
    assert.ok(nextTag && !nextTag.startsWith("!") && nextTag.length === 12, `${label}: expected backfilled 12-char tag`)
    assert.notEqual(nextTag, prevTag, `${label}: tag must change`)
    prevTag = nextTag
  }

  // No-op 30s deviceSync writing the exact same setup + fresh live metrics must NOT fire the trigger.
  await deviceSync(db, machine, {
    applied: 0,
    since: 0,
    diskFree: 123_456,
    memoryFree: 654_321,
    load: { cpu: 42, cpuPeak: 77, memoryFreeLow: 500_000 },
    jobs: ["build"],
    setup: SAMPLE_SETUP,
  })
  assert.equal(readBlobTag(sqlite, id), prevTag)

  // Changing discovery_id from one non-null id to another non-null id keeps discovery nullability identical, so trigger does not fire.
  await setDiscovery(db, "owner", ws.id, id, true)
  await getWorkspaceWithInventory(db, "owner", ws.id)
  const warmWithDiscovery = readBlobTag(sqlite, id)!
  sqlite.prepare("UPDATE machines SET discovery_id = 'ts_otherid123456' WHERE id = ?").run(id)
  assert.equal(readBlobTag(sqlite, id), warmWithDiscovery)

  // CAS race safety: if a concurrent write mutates a blob column during a read, the trigger rotates blob_tag
  // to a fresh '!...' sentinel and a stale CAS backfill matches 0 rows.
  await updateMachine(db, "owner", ws.id, id, { icon: PNG_2_DATA_URL })
  const sentinelBeforeRace = readBlobTag(sqlite, id)!
  assert.match(sentinelBeforeRace, /^![0-9A-F]{16}$/)

  // Concurrent write occurs before the first reader's CAS backfill executes.
  await db.update(everyplaceMachines).set({ setup: { ...SAMPLE_SETUP, cores: 16 } }).where(eq(everyplaceMachines.id, id))
  const sentinelAfterRace = readBlobTag(sqlite, id)!
  assert.match(sentinelAfterRace, /^![0-9A-F]{16}$/)
  assert.notEqual(sentinelAfterRace, sentinelBeforeRace)

  // Stale CAS update using sentinelBeforeRace must match 0 rows!
  const staleRes = sqlite.prepare("UPDATE machines SET blob_tag = ? WHERE id = ? AND blob_tag IS ?").run("stale1234567", id, sentinelBeforeRace)
  assert.equal(staleRes.changes, 0)
  assert.equal(readBlobTag(sqlite, id), sentinelAfterRace)

  // Also test stale CAS when reader observed NULL and a concurrent write rotated it to '!...'.
  sqlite.prepare("UPDATE machines SET blob_tag = NULL WHERE id = ?").run(id)
  await db.update(everyplaceMachines).set({ setup: { ...SAMPLE_SETUP, cores: 32 } }).where(eq(everyplaceMachines.id, id))
  const sentinelFromNull = readBlobTag(sqlite, id)!
  assert.match(sentinelFromNull, /^![0-9A-F]{16}$/)
  const staleNullRes = sqlite.prepare("UPDATE machines SET blob_tag = ? WHERE id = ? AND blob_tag IS ?").run("stale0000000", id, null)
  assert.equal(staleNullRes.changes, 0)
  assert.equal(readBlobTag(sqlite, id), sentinelFromNull)

  // Next read succeeds and stamps the fresh warm tag.
  await getWorkspaceWithInventory(db, "owner", ws.id)
  const finalTag = readBlobTag(sqlite, id)!
  assert.ok(!finalTag.startsWith("!") && finalTag.length === 12)
  assert.notEqual(finalTag, "stale1234567")
  assert.notEqual(finalTag, "stale0000000")
})

test("warm idle polls read NULL (0 bytes) for all 6 blob columns in SQLite, warm cold loads skip icon bytes, and 1-byte edits invalidate cleanly", async () => {
  const { db, sqlite, logged } = openLoggedDb()
  const ws = await createWorkspace(db, "owner", "SqlBlobs")
  const boxes = []
  for (let i = 0; i < 4; i++) boxes.push(await pairComputer(db, "owner", ws.id, `box-${i}`))
  await db.update(everyplaceMachines).set({
    icon: LARGE_PNG_DATA_URL,
    setup: SAMPLE_SETUP,
    modelReport: SAMPLE_MODEL_REPORT,
    agentFiles: SAMPLE_AGENT_FILES,
  })

  // First read backfills blob_tag for all 4 machines.
  let held = toDetail(await getWorkspaceWithInventory(db, "owner", ws.id))
  const blobsParam = encodeMachineBlobs(held.machines, held.blobTags)!

  // Warm cold load (no blobs param): icon_raw returns 5-byte 'data:' sentinel instead of 24 KB PNG!
  logged.length = 0
  const warmCold = toDetail(await getWorkspaceWithInventory(db, "owner", ws.id))
  assert.equal(warmCold.machines[0]!.icon, machineIconUrl(ws.id, boxes[0]!.machineId, held.blobTags![0]!))
  const coldMachineQuery = logged.find(q => q.sql.includes('from "machines"') && q.sql.includes('"icon_raw"'))
  assert.ok(coldMachineQuery)
  const coldSqlRows = sqlite.prepare(coldMachineQuery.sql).all(...coldMachineQuery.params)
  assert.equal(coldSqlRows.length, 4)
  for (const row of coldSqlRows) {
    assert.equal(row.icon_raw, "data:")
    assert.equal(row.blobs_matched, 0)
  }
  // No backfill UPDATE queries should run when all machines are already warm.
  assert.equal(logged.filter(q => q.sql.startsWith("update ")).length, 0)

  // Warm idle poll: SQLite returns NULL (0 bytes) for all 6 blob columns and blobs_matched = 1!
  logged.length = 0
  const idlePoll = roundTripPoll(await getWorkspaceWithInventory(db, "owner", ws.id, null, String(held.revision), blobsParam))
  const idleMachineQuery = logged.find(q => q.sql.includes('from "machines"') && q.sql.includes('"blobs_matched"'))
  assert.ok(idleMachineQuery)
  const idleSqlRows = sqlite.prepare(idleMachineQuery.sql).all(...idleMachineQuery.params)
  assert.equal(idleSqlRows.length, 4)
  for (const row of idleSqlRows) {
    assert.equal(row.blobs_matched, 1)
    assert.equal(row.icon_raw, null)
    assert.equal(row.setup_raw, null)
    assert.equal(row.doctor_raw, null)
    assert.equal(row.model_report_raw, null)
    assert.equal(row.agent_files_raw, null)
    assert.equal(row.tailscale_raw, null)
  }
  assert.equal(logged.filter(q => q.sql.startsWith("update ")).length, 0)
  assert.equal(applyWorkspacePoll(held, idlePoll), held)

  // 1-byte change to each of the 7 inputs on box-0 returns non-null blobs ONLY for box-0; boxes 1..3 stay NULL in SQL!
  const targetId = boxes[0]!.machineId
  const oneByteEdits: [string, () => Promise<unknown>][] = [
    ["icon", () => updateMachine(db, "owner", ws.id, targetId, { icon: `data:image/png;base64,iVBORw0KGgo${"A".repeat(23_999)}B` })],
    ["setup", () => db.update(everyplaceMachines).set({ setup: { ...SAMPLE_SETUP, cores: 9 } }).where(eq(everyplaceMachines.id, targetId))],
    ["doctor", () => requestDoctor(db, "owner", ws.id, targetId)],
    ["model_report", () => db.update(everyplaceMachines).set({ modelReport: { status: "applied", models: [{ slug: "gpt-6.3-astrb" }] } }).where(eq(everyplaceMachines.id, targetId))],
    ["agent_files", () => db.update(everyplaceMachines).set({ agentFiles: [{ agent: "claude", instructions: { path: "~/.claude/CLAUDE.md", exists: true, text: `${"x".repeat(11_999)}y` } }] }).where(eq(everyplaceMachines.id, targetId))],
    ["discovery_id on", () => setDiscovery(db, "owner", ws.id, targetId, true)],
    ["tailscale", async () => {
      const [row] = await db.select({ discoveryId: everyplaceMachines.discoveryId }).from(everyplaceMachines).where(eq(everyplaceMachines.id, targetId))
      await reportTailscale(db, targetId, { discoveryId: row!.discoveryId!, peers: [{ id: "b".repeat(32), name: "peer-b", online: true }] })
    }],
    ["discovery_id off", () => setDiscovery(db, "owner", ws.id, targetId, false)],
  ]

  for (const [label, mutate] of oneByteEdits) {
    await mutate()
    const currentBlobsParam = encodeMachineBlobs(held.machines, held.blobTags)!
    logged.length = 0
    const poll = roundTripPoll(await getWorkspaceWithInventory(db, "owner", ws.id, null, String(held.revision), currentBlobsParam))
    const pollQuery = logged.find(q => q.sql.includes('from "machines"') && q.sql.includes('"blobs_matched"'))
    assert.ok(pollQuery, label)
    // Verify the update only backfilled the 1 dirty machine.
    const updates = logged.filter(q => q.sql.startsWith("update "))
    assert.equal(updates.length, 1, `${label}: expected 1 CAS backfill update`)
    assert.notEqual(poll.machines[0]!.icon, undefined, `${label}: box-0 must resend blobs`)
    for (let i = 1; i < 4; i++) assert.equal(poll.machines[i]!.icon, undefined, `${label}: box-${i} must omit blobs`)
    const merged = applyWorkspacePoll(held, poll)!
    assert.deepEqual(merged, toDetail(await getWorkspaceWithInventory(db, "owner", ws.id)), label)
    held = merged
  }
})

test("binary icon endpoint serves exact raster bytes, immutable ETag caching, 304, and rejects SVG/strangers/presets", async () => {
  const { db, sqlite, logged } = openLoggedDb()
  const ws = await createWorkspace(db, "owner", "Icons")
  const otherWs = await createWorkspace(db, "stranger", "Other")
  const pngBox = await pairComputer(db, "owner", ws.id, "PngBox")
  const presetBox = await pairComputer(db, "owner", ws.id, "PresetBox")
  const nullBox = await pairComputer(db, "owner", ws.id, "NullBox")
  const svgBox = await pairComputer(db, "owner", ws.id, "SvgBox")
  const webpBox = await pairComputer(db, "owner", ws.id, "WebpBox")

  await updateMachine(db, "owner", ws.id, pngBox.machineId, { icon: PNG_1_DATA_URL })
  await updateMachine(db, "owner", ws.id, presetBox.machineId, { icon: "desktop" })
  // Inject SVG and WebP directly in SQL to verify MIME allowlist enforcement.
  const svgPayload = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>").toString("base64")
  sqlite.prepare("UPDATE machines SET icon = ? WHERE id = ?").run(`data:image/svg+xml;base64,${svgPayload}`, svgBox.machineId)
  const webpBytes = Buffer.from("RIFF\x1a\x00\x00\x00WEBPVP8 ", "binary")
  sqlite.prepare("UPDATE machines SET icon = ? WHERE id = ?").run(`data:image/webp;base64,${webpBytes.toString("base64")}`, webpBox.machineId)

  // Warm blob_tag via dashboard load and extract the exact ?v=<tag> emitted in machine.icon.
  const detail = toDetail(await getWorkspaceWithInventory(db, "owner", ws.id))
  const pngIconUrl = detail.machines[0]!.icon!
  const tag = detail.blobTags![0]!
  assert.equal(pngIconUrl, `/api/workspaces/${ws.id}/machines/${pngBox.machineId}/icon?v=${tag}`)
  assert.equal(detail.machines[1]!.icon, "desktop")
  assert.equal(detail.machines[2]!.icon, null)

  // 1 D1 trip, exact PNG bytes, nosniff, and immutable Cache-Control when ?v= matches warm blob_tag.
  logged.length = 0
  const res = await getMachineIconResponse(db, "owner", ws.id, pngBox.machineId, { version: tag })
  assert.equal(logged.length, 1)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "image/png")
  assert.equal(res.headers.get("x-content-type-options"), "nosniff")
  assert.equal(res.headers.get("cache-control"), "private, max-age=31536000, immutable")
  const etag = res.headers.get("etag")
  assert.ok(etag && etag.startsWith('"') && etag.endsWith('"'))
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG_1_BYTES)

  // If-None-Match matching ETag returns 304 with empty body.
  const notMod = await getMachineIconResponse(db, "owner", ws.id, pngBox.machineId, { version: tag, ifNoneMatch: etag })
  assert.equal(notMod.status, 304)
  assert.equal(notMod.headers.get("etag"), etag)
  assert.equal(notMod.headers.get("cache-control"), "private, max-age=31536000, immutable")
  assert.equal(notMod.headers.get("x-content-type-options"), "nosniff")
  assert.equal((await notMod.arrayBuffer()).byteLength, 0)

  // Missing or mismatched ?v= returns private, no-cache (never immutable).
  for (const version of [null, "stale_tag_000", "!AABBCCDD"]) {
    const noCache = await getMachineIconResponse(db, "owner", ws.id, pngBox.machineId, { version })
    assert.equal(noCache.status, 200)
    assert.equal(noCache.headers.get("cache-control"), "private, no-cache")
  }

  // WebP raster type is allowed and served with image/webp.
  const webpRes = await getMachineIconResponse(db, "owner", ws.id, webpBox.machineId)
  assert.equal(webpRes.status, 200)
  assert.equal(webpRes.headers.get("content-type"), "image/webp")
  assert.deepEqual(Buffer.from(await webpRes.arrayBuffer()), webpBytes)

  // SVG, preset icon, null icon, stranger user, wrong workspace, and unknown machine all return 404.
  await assert.rejects(getMachineIconResponse(db, "owner", ws.id, svgBox.machineId), { status: 404 })
  await assert.rejects(getMachineIconResponse(db, "owner", ws.id, presetBox.machineId), { status: 404 })
  await assert.rejects(getMachineIconResponse(db, "owner", ws.id, nullBox.machineId), { status: 404 })
  await assert.rejects(getMachineIconResponse(db, "stranger", ws.id, pngBox.machineId), { status: 404 })
  await assert.rejects(getMachineIconResponse(db, "stranger", otherWs.id, pngBox.machineId), { status: 404 })
  await assert.rejects(getMachineIconResponse(db, "owner", ws.id, "mc_missing000"), { status: 404 })
})

test("updateMachine preserves custom PNG when icon is omitted, clears on null, switches to preset, and rotates ?v= on new PNG", async () => {
  const db = testDb()
  const ws = await createWorkspace(db, "owner", "EditIcon")
  const box = await pairComputer(db, "owner", ws.id, "Studio")

  // Schema allows omitting icon (for renaming without touching custom icon URL) and rejects icon URLs on write.
  assert.equal(safeParse(MachineBody, { name: "Studio Pro" }).success, true)
  assert.equal(safeParse(MachineBody, { name: "Studio Pro", icon: null }).success, true)
  assert.equal(safeParse(MachineBody, { name: "Studio Pro", icon: `/api/workspaces/${ws.id}/machines/${box.machineId}/icon?v=abc` }).success, false)

  // Upload custom PNG #1.
  await updateMachine(db, "owner", ws.id, box.machineId, parse(MachineBody, { name: "Studio", icon: PNG_1_DATA_URL }))
  const v1 = toDetail(await getWorkspaceWithInventory(db, "owner", ws.id))
  const tag1 = v1.blobTags![0]!
  assert.equal(v1.machines[0]!.icon, machineIconUrl(ws.id, box.machineId, tag1))

  // Rename with icon omitted: preserves custom PNG in DB and keeps blobTag identical.
  await updateMachine(db, "owner", ws.id, box.machineId, parse(MachineBody, { name: "Studio Renamed" }))
  assert.equal((await getWorkspace(db, "owner", ws.id)).machines[0]!.icon, PNG_1_DATA_URL)
  const afterRename = toDetail(await getWorkspaceWithInventory(db, "owner", ws.id))
  assert.equal(afterRename.machines[0]!.name, "Studio Renamed")
  assert.equal(afterRename.blobTags![0], tag1)
  assert.equal(afterRename.machines[0]!.icon, machineIconUrl(ws.id, box.machineId, tag1))

  // Update to custom PNG #2: rotates blobTag and ?v= URL, old ?v= loses immutable caching.
  await updateMachine(db, "owner", ws.id, box.machineId, parse(MachineBody, { name: "Studio Renamed", icon: PNG_2_DATA_URL }))
  const v2 = toDetail(await getWorkspaceWithInventory(db, "owner", ws.id))
  const tag2 = v2.blobTags![0]!
  assert.notEqual(tag2, tag1)
  assert.equal(v2.machines[0]!.icon, machineIconUrl(ws.id, box.machineId, tag2))
  const newIconRes = await getMachineIconResponse(db, "owner", ws.id, box.machineId, { version: tag2 })
  assert.equal(newIconRes.headers.get("cache-control"), "private, max-age=31536000, immutable")
  assert.deepEqual(Buffer.from(await newIconRes.arrayBuffer()), PNG_2_BYTES)
  const staleVersionRes = await getMachineIconResponse(db, "owner", ws.id, box.machineId, { version: tag1 })
  assert.equal(staleVersionRes.headers.get("cache-control"), "private, no-cache")

  // Switch to preset icon: inline string returned, binary endpoint returns 404.
  await updateMachine(db, "owner", ws.id, box.machineId, parse(MachineBody, { name: "Studio Renamed", icon: "tower" }))
  const vPreset = toDetail(await getWorkspaceWithInventory(db, "owner", ws.id))
  assert.equal(vPreset.machines[0]!.icon, "tower")
  await assert.rejects(getMachineIconResponse(db, "owner", ws.id, box.machineId), { status: 404 })

  // Clear icon with null.
  await updateMachine(db, "owner", ws.id, box.machineId, parse(MachineBody, { name: "Studio Renamed", icon: null }))
  const vCleared = toDetail(await getWorkspaceWithInventory(db, "owner", ws.id))
  assert.equal(vCleared.machines[0]!.icon, null)
})
