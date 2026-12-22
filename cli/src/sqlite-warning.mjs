// Node.js 22 prints an ExperimentalWarning the first time node:sqlite loads, on every command that
// opens a local database. Node.js 24 does not. Import this before anything that may load node:sqlite.
const emitWarning = process.emitWarning

process.emitWarning = (warning, ...rest) => {
  if (rest[0] === "ExperimentalWarning" && String(warning).startsWith("SQLite is an experimental feature")) return
  Reflect.apply(emitWarning, process, [warning, ...rest])
}
