import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const manifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))

// Pack the lockfile's copies so pairing a computer never needs the preview registry.
mkdirSync(".data", { recursive: true })
const stage = mkdtempSync(".data/cli-")
const placed = new Map()

/**
 * Copies `name` as pnpm installed it in `modules`, then its dependencies from beside it. Each
 * package goes to the top level unless another version is there already; then it nests under the
 * package that needs it.
 */
function bundle(name, modules, parent) {
  const source = realpathSync(join(modules, name))
  const { version, dependencies = {} } = manifest(source)
  if (placed.get(name) === version) return
  const target = placed.has(name) ? join(parent, "node_modules", name) : join(stage, "node_modules", name)
  if (!placed.has(name)) placed.set(name, version)
  cpSync(source, target, { recursive: true, dereference: true })
  // pnpm puts a package's dependencies beside it, in the same node_modules folder.
  const siblings = join(source, ...name.split("/").map(() => ".."))
  for (const dependency of Object.keys(dependencies)) bundle(dependency, siblings, target)
}

try {
  for (const path of ["bin", "src", "package.json"]) cpSync(join("cli", path), join(stage, path), { recursive: true })
  for (const name of manifest("cli").bundledDependencies) bundle(name, "node_modules", stage)
  const archive = execFileSync("npm", ["pack", "--silent"], { cwd: stage, encoding: "utf8" }).trim()
  const packed = join(stage, archive)
  const bytes = readFileSync(packed)
  const digest = createHash("sha256").update(bytes).digest("hex")
  const directory = "public/everyplace-cli"
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, `${digest}.tgz`), bytes)
  writeFileSync("public/loadout.tgz", bytes)
  renameSync(packed, "public/everyplace.tgz")
} finally {
  rmSync(stage, { recursive: true, force: true })
}
