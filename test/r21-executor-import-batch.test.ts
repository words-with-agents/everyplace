import assert from "node:assert/strict"
import { test } from "node:test"
import * as v from "valibot"
import { getWorkspaceWithInventory } from "../server/utils/everyplace.ts"
import { ItemBodiesInput } from "../server/utils/everyplace-schemas.ts"
import { getImportItemBodies } from "../server/utils/items-batch.ts"
import { MAX_ITEM_BODIES } from "../shared/items-batch.ts"
import { testD1 } from "./helpers.ts"

test("13 collisions among 500 skills read only the matching bodies and versions in one D1 request", async () => {
  let trips = 0
  const { db, sqlite } = testD1(async () => { trips++ })
  sqlite.exec("INSERT INTO workspaces(id,user_id,name,created_at) VALUES ('ws_personal','owner','Personal',1)")
  const insert = sqlite.prepare("INSERT INTO items(id,workspace_id,kind,name,body,files,version,updated_at) VALUES (?,'ws_personal','skill',?,?,?,?,1)")
  for (let i = 0; i < 500; i++) {
    insert.run(`it_${i}`, `skill-${i}`, `Body ${i} 🐝\n`.padEnd(15000, "x"), JSON.stringify({ "doc.md": "Supporting file" }), i + 1)
  }

  const ids = Array.from({ length: 13 }, (_, i) => `it_${i * 37}`)
  const full = await getWorkspaceWithInventory(db, "owner", "ws_personal", null, null, null, null, "paths")
  const expected = full.items!.filter(item => ids.includes(item.id)).map(({ id, version, body }) => ({ id, version, body }))
  trips = 0
  const actual = await getImportItemBodies(db, "owner", "ws_personal", ids)
  assert.equal(trips, 1)
  assert.equal(actual.length, 13)
  assert.deepEqual(actual.toSorted((a, b) => a.version - b.version), expected.toSorted((a, b) => a.version - b.version))
  assert.ok(Buffer.byteLength(JSON.stringify(actual)) < 200_000)
})

test("only the owner's skills and instructions can be read, with no partial response for a missing or foreign ID", async () => {
  const { db, sqlite } = testD1()
  sqlite.exec(`
    INSERT INTO workspaces(id,user_id,name,import_profile,created_at) VALUES ('ws_one','owner','One','One',1), ('ws_two','owner','Two','Two',1);
    INSERT INTO items(id,workspace_id,kind,name,body,updated_at) VALUES
      ('it_skill','ws_one','skill','first','Skill text',1),
      ('it_rules','ws_one','instruction','AGENTS.md','Rules',1),
      ('it_script','ws_one','script','script.sh','Script text',1),
      ('it_connection','ws_one','connection','server','https://example.com',1),
      ('it_other','ws_two','skill','second','Other text',1);
  `)
  const read = (user: string, ids: string[]) => getImportItemBodies(db, user, "ws_one", ids)
  assert.deepEqual(await read("owner", ["it_rules"]), [{ id: "it_rules", version: 1, body: "Rules" }])
  await assert.rejects(read("stranger", ["it_skill"]), { status: 404 })
  for (const id of ["it_missing", "it_other", "it_script", "it_connection"]) {
    await assert.rejects(read("owner", ["it_skill", id]), { status: 404 })
  }
})

test("the body request accepts a bounded, nonempty list of distinct item IDs", () => {
  const ids = Array.from({ length: MAX_ITEM_BODIES }, (_, i) => `it_${i}`)
  assert.ok(v.is(ItemBodiesInput, { ids }))
  for (const invalid of [[], [...ids, "it_extra"], ["it_a", "it_a"], ["ws_other"], ["it_"], ["it_" + "a".repeat(41)], [1]]) {
    assert.equal(v.is(ItemBodiesInput, { ids: invalid }), false)
  }
  assert.equal(v.is(ItemBodiesInput, { ids, userId: "owner" }), false)
})
