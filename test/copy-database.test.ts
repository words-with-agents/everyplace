import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
// @ts-expect-error plain JavaScript script
import { copyDatabase, migrations, parseExport } from "../scripts/copy-database.mjs"

const tables = (db: DatabaseSync) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(row => row.name)
const rows = (db: DatabaseSync, table: string) => db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all()

test("copies an older database with prefixed table names without firing triggers", () => {
  const source = new DatabaseSync(":memory:")
  for (const sql of migrations()) source.exec(sql)
  for (const [from, to] of [["items", "legacy_items"], ["machines", "legacy_machines"], ["workspaces", "legacy_workspaces"], ["pairings", "legacy_pairings"], ["usage_days", "legacy_usage"]]) {
    source.exec(`ALTER TABLE "${from}" RENAME TO "${to}"`)
  }
  const body = `# Notes\n${"It's a long 🧭 line.\n".repeat(8_000)}`
  source.exec(`
    INSERT INTO user (id, name, email) VALUES ('u1', 'Ada', 'ada@example.org');
    INSERT INTO organization (id, name, slug, created_at, metadata) VALUES ('org1', 'Team', 'team', 1, '{"createdBy":"u1"}');
    INSERT INTO legacy_workspaces (id, user_id, name, created_at) VALUES ('ws1', 'u1', 'Personal', 1);
    INSERT INTO legacy_machines (id, workspace_id, name, token_hash, last_seen, created_at, cua) VALUES ('mc1', 'ws1', 'Laptop', 'hash', 2, 2, '{"instructions":"Use Preview"}');
    UPDATE legacy_workspaces SET primary_machine_id = 'mc1' WHERE id = 'ws1';
    INSERT INTO legacy_items (id, workspace_id, kind, name, body, files, digest, publisher, opt_in, updated_at) VALUES ('it1', 'ws1', 'skill', 'notes', '${body.replaceAll("'", "''")}', '{}', 'sha', 'ada', 1, 3);
    INSERT INTO legacy_usage (machine_id, day, updated_at, rows) VALUES ('mc1', '2026-12-19', 4, '[]');
  `)

  const { sql, counts } = copyDatabase(source)
  assert.ok(sql.split("\n").every((line: string) => Buffer.byteLength(line) < 100_000))
  assert.equal(counts.usage_days, 1)

  const copy = new DatabaseSync(":memory:")
  for (const statement of migrations()) copy.exec(statement)
  copy.exec("PRAGMA foreign_keys = ON")
  copy.exec(sql)
  const renamed = (name: string) => name === "legacy_usage" ? "usage_days" : name.replace(/^legacy_/, "")
  assert.deepEqual(tables(copy), tables(source).map(renamed).sort())
  for (const table of tables(source)) assert.deepEqual(rows(copy, renamed(table)), rows(source, table), table)
  assert.equal((copy.prepare("SELECT body FROM items").get() as { body: string }).body, body)
  assert.equal((copy.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").get() as { n: number }).n,
    (source.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").get() as { n: number }).n)
})

test("SQL exports preserve trigger examples in text and skip real triggers", () => {
  const example = "CREATE TRIGGER example AFTER INSERT ON user BEGIN SELECT 1; END;"
  const source = parseExport(`
    CREATE TABLE user (id TEXT, name TEXT, email TEXT);
    CREATE TRIGGER rewrite AFTER INSERT ON user BEGIN UPDATE user SET name = 'changed'; END;
    INSERT INTO user VALUES ('x', '${example}', 'x@example.org');
  `)
  assert.equal((source.prepare("SELECT name FROM user").get() as { name: string }).name, example)
})

test("copies application rows without replacing migration history", () => {
  const schema = ["CREATE TABLE notes (id INTEGER PRIMARY KEY)"]
  const source = parseExport(schema[0] + "; INSERT INTO notes VALUES (1)")
  const target = new DatabaseSync(":memory:")
  target.exec(schema[0])
  for (const ledger of ["__drizzle_migrations", "_hub_migrations", "__vitehub_d1_migration_identities", "d1_migrations"]) {
    source.exec(`CREATE TABLE ${ledger} (id INTEGER); INSERT INTO ${ledger} VALUES (2)`)
    target.exec(`CREATE TABLE ${ledger} (id INTEGER); INSERT INTO ${ledger} VALUES (3)`)
  }
  const { sql, counts } = copyDatabase(source, schema)
  target.exec(sql)
  assert.deepEqual(counts, { notes: 1 })
  assert.deepEqual(rows(target, "notes"), rows(source, "notes"))
  for (const table of tables(target)) {
    if (table !== "notes") assert.equal(rows(target, table)[0].id, 3)
  }
  source.exec("CREATE TABLE _hub_migrations_extra (id INTEGER)")
  assert.throws(() => copyDatabase(source, schema), /No table in the new schema matches "_hub_migrations_extra"/)
})

test("copies legacy machines without retired session activity", () => {
  const source = new DatabaseSync(":memory:")
  source.exec("CREATE TABLE legacy_machines (id TEXT PRIMARY KEY, activity_epoch INTEGER); INSERT INTO legacy_machines VALUES ('mc1', 3)")
  source.exec("CREATE TABLE computer_sessions (details TEXT); INSERT INTO computer_sessions VALUES ('private')")
  const { sql, counts } = copyDatabase(source, ["CREATE TABLE machines (id TEXT PRIMARY KEY)"])
  assert.deepEqual(counts, { machines: 1 })
  assert.match(sql, /mc1/)
  assert.doesNotMatch(sql, /private|activity_epoch/)
})

test("text with NUL characters arrives byte for byte, and other text keeps its SQL", () => {
  const schema = ["CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL, title TEXT)"]
  const long = "It's a long 🧭 line.\n".repeat(8_000)
  const bodies = [
    "\0start", "end\0", "a\0\0\0b", "\0", "\0\0", "'\0'", "''\0''", "a' || char(0) || 'b\0c", "",
    long + "header\0tail", "x".repeat(14_999) + "\0" + "y".repeat(90_000), "x".repeat(15_000) + "\0" + "y".repeat(90_000),
    "x".repeat(14_999) + "🧭\0" + "y".repeat(90_000), "\0".repeat(20_000), "'\0".repeat(41), "\0".repeat(40), "🧭\0".repeat(8_000),
  ]
  const source = new DatabaseSync(":memory:")
  source.exec(schema[0])
  const add = source.prepare("INSERT INTO notes VALUES (?, ?, ?)")
  for (const [index, body] of bodies.entries()) add.run(`k\0${index}`, body, index % 2 ? body : null)

  const { sql, counts } = copyDatabase(source, schema)
  assert.deepEqual(counts, { notes: bodies.length })
  assert.ok(!sql.includes("\0"))
  // The limits D1 sets.
  const copy = new DatabaseSync(":memory:", { limits: { exprDepth: 100, sqlLength: 100_000 } })
  copy.exec(schema[0])
  for (const statement of sql.split(/;\n(?=INSERT|UPDATE|$)/)) copy.exec(statement)
  const bytes = (db: DatabaseSync) => db.prepare("SELECT hex(id) AS id, hex(body) AS body, hex(title) AS title, typeof(body) AS type FROM notes ORDER BY rowid").all()
  assert.deepEqual(bytes(copy), bytes(source))

  const plain = new DatabaseSync(":memory:")
  plain.exec(schema[0])
  plain.prepare("INSERT INTO notes VALUES (?, ?, ?)").run("it's", "two\nlines || char(0) 🧭", null)
  assert.equal(copyDatabase(plain, schema).sql, `INSERT INTO "notes" ("id", "body", "title") VALUES ('it''s', 'two\nlines || char(0) 🧭', NULL);\n`)
})

test("NUL-heavy keys and deferred references fit D1 expression limits", () => {
  const schema = ["CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT, parent TEXT REFERENCES notes(id))"]
  const source = new DatabaseSync(":memory:")
  source.exec(schema[0])
  const key = "🧭\0".repeat(50)
  const add = source.prepare("INSERT INTO notes VALUES (?, ?, ?)")
  add.run("k".repeat(11_000), "界".repeat(14_959) + "\0".repeat(41), null)
  add.run(key, "x".repeat(100_000), key)
  add.run(null, "\0".repeat(41), null)
  add.run(null, "\0".repeat(46_000), null)
  add.run(null, "x".repeat(60_000) + "\0".repeat(41), null)
  add.run(null, "x".repeat(99_500) + "\0".repeat(40), null)
  add.run(null, "\0".repeat(20) + "x".repeat(60_000) + "\0".repeat(21), null)
  add.run(null, ("\0" + "界".repeat(200)).repeat(100), null)
  add.run(null, "\0" + ("x".repeat(2360) + "\0").repeat(41), null)
  add.run(null, "\0" + ("x".repeat(900) + "\0").repeat(100), null)
  add.run(null, "\0".repeat(41) + "it's 🧭".repeat(8_000), null)
  const copy = new DatabaseSync(":memory:", { limits: { exprDepth: 100, sqlLength: 100_000 } })
  copy.exec(schema[0])
  for (const statement of copyDatabase(source, schema).sql.split(";\n")) copy.exec(statement)
  const bytes = (db: DatabaseSync) => db.prepare("SELECT hex(id), hex(body), hex(parent), typeof(id), typeof(body) FROM notes ORDER BY rowid").all()
  assert.deepEqual(bytes(copy), bytes(source))

  add.run(null, "x".repeat(100_000), null)
  assert.throws(() => copyDatabase(source, schema), /non-null primary key/)
})

test("rejects a deferred reference whose update exceeds D1's statement limit", () => {
  const schema = ["CREATE TABLE notes (id TEXT PRIMARY KEY, parent TEXT REFERENCES notes(id))"]
  const source = new DatabaseSync(":memory:")
  source.exec(schema[0])
  const key = "k".repeat(51_000)
  source.prepare("INSERT INTO notes VALUES (?, ?)").run(key, key)
  assert.throws(() => copyDatabase(source, schema), /too long for one D1 statement/)
})
