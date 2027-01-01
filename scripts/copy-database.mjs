// Copies the rows of an older Everyplace database into SQL for a database built from the current migrations.
// Usage: node scripts/copy-database.mjs <export.sql | database.db> <out.sql>
// The source is a `wrangler d1 export` file or a SQLite file. Tables whose name lost a prefix are matched by the
// rest of the name. The output drops the triggers, inserts every row with named columns and creates the triggers again,
// so the copy writes no extra revisions, releases or memberships. It is checked against an in-memory copy first.
import { constants, DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"

const RENAMED = { usage: "usage_days" }
const migrationTables = new Set(["d1_migrations", "__drizzle_migrations", "_hub_migrations", "__vitehub_d1_migration_identities"])
// D1 refuses statements over 100 KB, so a long row goes in with empty text and then appended pieces.
const D1_LIMIT = 100_000
const PIECE = 15_000
// Each NUL adds two concatenations. Switch to hex before D1 reaches 100 nested operators.
const NULS = 40

export function migrations(root = new URL("../server/databases/default/migrations/", import.meta.url)) {
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    .map(name => readFileSync(new URL(`${name}/migration.sql`, root), "utf8"))
}

function openSource(path) {
  if (!path.endsWith(".sql")) return new DatabaseSync(path, { readOnly: true })
  return parseExport(readFileSync(path, "utf8"))
}

export function parseExport(sql) {
  // An export lists tables by name, so a row can come before the table it points to.
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false })
  // Let SQLite distinguish trigger definitions from SQL examples stored in user content.
  db.setAuthorizer(action => action === constants.SQLITE_CREATE_TRIGGER || action === constants.SQLITE_CREATE_TEMP_TRIGGER
    ? constants.SQLITE_IGNORE : constants.SQLITE_OK)
  db.exec(sql)
  return db
}

function target(schema) {
  const db = new DatabaseSync(":memory:")
  for (const sql of schema) db.exec(sql)
  return db
}

const names = (db, type) => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = ? ORDER BY rowid").all(type)
const columns = (db, table) => db.prepare(`PRAGMA table_info("${table}")`).all()

function literal(value) {
  if (value === null) return "NULL"
  if (typeof value === "number" || typeof value === "bigint") return String(value)
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`
  const quoted = `'${value.replaceAll("'", "''")}'`
  if (!value.includes("\0")) return quoted
  const compact = compactLiteral(value)
  if (value.split("\0", NULS + 2).length > NULS + 1) return compact
  const expanded = quoted.replaceAll("\0", "' || char(0) || '")
  return Buffer.byteLength(compact) < Buffer.byteLength(expanded) ? compact : expanded
}

function compactLiteral(value) {
  // Quote each run that takes fewer bytes as text than as hex.
  const hex = text => `CAST(X'${Buffer.from(text).toString("hex")}' AS TEXT)`
  const parts = []
  let at = 0
  for (const { 0: text, index } of value.matchAll(/[^\0]+/g)) {
    // Interior runs also split one hex literal into two.
    const edge = index === 0 || index + text.length === value.length
    const overhead = edge ? 6 : 10 + hex("").length
    const savings = Buffer.byteLength(text.replaceAll("'", "")) - overhead
    if (savings <= 0) continue
    if (at < index) parts.push(hex(value.slice(at, index)))
    parts.push(literal(text))
    at = index + text.length
  }
  if (at < value.length) parts.push(hex(value.slice(at)))
  if (parts.length <= 90) return parts.join(" || ")
  // SQLite associates || to the left. Group longer expressions so each level
  // adds at most 31 operators, leaving room for the surrounding UPDATE.
  return concatenate(parts)
}

function concatenate(parts) {
  if (parts.length <= 32) return parts.join(" || ")
  const groups = []
  for (let i = 0; i < parts.length; i += 32)
    groups.push(`(${parts.slice(i, i + 32).join(" || ")})`)
  return concatenate(groups)
}

function* appendStatements(text, update) {
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + PIECE, text.length)
    // Keep both halves of a surrogate pair in one piece.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
    let statement = update(text.slice(at, end))
    while (Buffer.byteLength(statement) > D1_LIMIT) {
      end = at + Math.floor((end - at) / 2)
      if (end > at && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
      if (end === at) throw new Error("An update is too long for one D1 statement.")
      statement = update(text.slice(at, end))
    }
    yield statement
    at = end
  }
}

function tableName(source, tables) {
  if (tables.has(source)) return source
  const rest = source.replace(/^[a-z]+_/, "")
  const name = RENAMED[rest] ?? rest
  if (tables.has(name)) return name
  throw new Error(`No table in the new schema matches "${source}".`)
}

/** Puts each table after the tables its required foreign keys point to, keeping the source order otherwise. */
function order(plans, check) {
  const required = new Map(plans.map(plan => [plan.to, new Set(foreignKeys(check, plan.to)
    .filter(key => key.table !== plan.to && key.required).map(key => key.table))]))
  const sorted = []
  while (sorted.length < plans.length) {
    const next = plans.find(plan => !sorted.includes(plan) && [...required.get(plan.to)].every(parent => sorted.some(done => done.to === parent) || !required.has(parent)))
    if (!next) throw new Error("Required foreign keys form a cycle.")
    sorted.push(next)
  }
  return sorted
}

function foreignKeys(db, table) {
  const nullable = new Set(columns(db, table).filter(column => !column.notnull && !column.pk).map(column => column.name))
  return db.prepare(`PRAGMA foreign_key_list("${table}")`).all().map(key => ({ table: key.table, column: key.from, required: !nullable.has(key.from) }))
}

/** Returns the SQL that fills an empty database built from `schema` with the rows of `source`, and the row count per table. */
export function copyDatabase(source, schema = migrations()) {
  // Normalize older exports before applying the same token migration as a live upgrade.
  const cleanup = schema.findIndex(sql => sql.startsWith("-- Backfill legacy token stores"))
  if (cleanup < 0) return copyRows(source, schema)
  // The token backfill only changes rows. Stage against the full schema to preserve later columns.
  const staged = target(schema)
  try {
    staged.exec(copyRows(source, schema).sql)
    staged.exec(schema[cleanup])
    return copyRows(staged, schema)
  } finally {
    staged.close()
  }
}

function copyRows(source, schema) {
  const check = target(schema)
  const tables = new Set(names(check, "table").map(table => table.name))
  const triggers = names(check, "trigger")
  const plans = []
  for (const { name: from } of names(source, "table")) {
    if (/^(sqlite_|_cf_)/.test(from) || migrationTables.has(from)) continue
    if (from === "computer_sessions" && !tables.has(from)) continue
    const to = tableName(from, tables)
    if (plans.some(plan => plan.to === to)) throw new Error(`Two source tables map to "${to}".`)
    const wanted = new Set(columns(check, to).map(column => column.name))
    const present = columns(source, from).map(column => column.name)
      .filter(name => !(to === "machines" && name === "activity_epoch" && !wanted.has(name)))
    const extra = present.filter(column => !wanted.has(column))
    if (extra.length) throw new Error(`"${to}" has no column ${extra.join(", ")} from "${from}".`)
    const missing = columns(check, to).filter(column => column.notnull && column.dflt_value === null && !present.includes(column.name))
    if (missing.length) throw new Error(`"${from}" lacks the required column ${missing.map(column => column.name).join(", ")} of "${to}".`)
    plans.push({ from, to, present })
  }

  const counts = {}
  const statements = triggers.map(trigger => `DROP TRIGGER "${trigger.name}";`)
  const patches = []
  const sorted = order(plans, check)
  for (const [position, { from, to, present }] of sorted.entries()) {
    const list = present.map(column => `"${column}"`).join(", ")
    const key = columns(check, to).filter(column => column.pk).map(column => column.name)
    // An optional reference to a row that is not in yet is filled in after every insert.
    const later = new Set(foreignKeys(check, to).filter(fk => !fk.required && sorted.findIndex(plan => plan.to === fk.table) >= position).map(fk => fk.column))
    counts[to] = 0
    // Node 24.15 truncates SQLite text at the first NUL. Escape text inside SQLite
    // before reading it, leaving blobs, numbers and NULL in their native types.
    const fields = present.map(column =>
      `CASE typeof("${column}") WHEN 'text' THEN json_quote("${column}") ELSE "${column}" END AS "${column}"`)
    for (const row of source.prepare(`SELECT ${fields.join(", ")} FROM "${from}"`).iterate()) {
      for (const column of present) if (typeof row[column] === "string") row[column] = JSON.parse(row[column])
      counts[to]++
      const where = () => {
        if (!key.length) throw new Error(`"${to}" has no primary key to update a copied row.`)
        if (key.some(column => row[column] == null || later.has(column))) throw new Error(`"${to}" needs a non-null primary key to update a copied row.`)
        return key.map(column => `"${column}" = ${literal(row[column])}`).join(" AND ")
      }
      const appends = []
      const values = present.map(column => later.has(column) ? "NULL" : literal(row[column]))
      for (const column of present) if (later.has(column) && row[column] !== null) patches.push(`UPDATE "${to}" SET "${column}" = ${literal(row[column])} WHERE ${where()};`)
      const insert = () => `INSERT INTO "${to}" (${list}) VALUES (${values.join(", ")});`
      const long = present.map((column, i) => [column, i]).filter(([column]) => typeof row[column] === "string" && !key.includes(column) && !later.has(column))
        .sort(([a], [b]) => row[b].length - row[a].length)
      while (Buffer.byteLength(insert()) > D1_LIMIT && long.length) {
        const [column, i] = long.shift()
        values[i] = "''"
        appends.push(column)
      }
      if (Buffer.byteLength(insert()) > D1_LIMIT) throw new Error(`A row of "${from}" is too long for one D1 statement.`)
      statements.push(insert())
      for (const column of appends) {
        const condition = where()
        const update = piece => `UPDATE "${to}" SET "${column}" = "${column}" || ${literal(piece)} WHERE ${condition};`
        for (const statement of appendStatements(row[column], update)) statements.push(statement)
      }
    }
  }
  statements.push(...patches, ...triggers.map(trigger => trigger.sql + ";"))
  if (statements.some(statement => Buffer.byteLength(statement) > D1_LIMIT)) throw new Error("Generated SQL is too long for one D1 statement.")
  const sql = statements.join("\n") + "\n"

  // D1 may run each statement on its own, so check every one with foreign keys on.
  check.exec("PRAGMA foreign_keys = ON")
  check.exec(sql)
  for (const [table, count] of Object.entries(counts)) {
    const { n } = check.prepare(`SELECT count(*) AS n FROM "${table}"`).get()
    if (n !== count) throw new Error(`"${table}" has ${n} rows after the copy, expected ${count}.`)
  }
  if (names(check, "trigger").length !== triggers.length) throw new Error("The copy did not restore every trigger.")
  return { sql, counts }
}

if (import.meta.main) {
  const [from, out] = process.argv.slice(2)
  if (!from || !out) {
    console.error("Usage: node scripts/copy-database.mjs <export.sql | database.db> <out.sql>")
    process.exit(1)
  }
  const { sql, counts } = copyDatabase(openSource(from))
  writeFileSync(out, sql)
  for (const [table, count] of Object.entries(counts)) console.log(`${table}\t${count}`)
}
