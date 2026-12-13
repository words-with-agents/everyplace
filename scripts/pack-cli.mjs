import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { build } from "esbuild"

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
  for (const path of ["bin", "src"]) cpSync(join("cli", path), join(stage, path), { recursive: true })
  await build({
    entryPoints: ["cli/src/skill-folder.mjs"], outfile: join(stage, "src/skill-folder.mjs"),
    bundle: true, platform: "node", format: "esm", target: "node22", external: ["./skill-files.mjs"],
  })
  const cli = manifest("cli")
  const globalUpgradeName = "loadout"
  writeFileSync(join(stage, "package.json"), JSON.stringify({ ...cli, name: globalUpgradeName }, null, 2) + "\n")
  for (const name of cli.bundledDependencies) bundle(name, "node_modules", stage)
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
