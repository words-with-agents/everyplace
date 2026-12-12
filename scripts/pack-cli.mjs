import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Pack the lockfile's copy so pairing a computer never needs the preview registry.
mkdirSync(".data", { recursive: true })
const stage = mkdtempSync(".data/cli-")
try {
  for (const path of ["bin", "src", "package.json"]) cpSync(join("cli", path), join(stage, path), { recursive: true })
  for (const name of ["evlog", "fleethosts"]) {
    cpSync(join("node_modules", name), join(stage, "node_modules", name), { recursive: true, dereference: true })
  }
  const archive = execFileSync("npm", ["pack", "--silent"], { cwd: stage, encoding: "utf8" }).trim()
  const packed = join(stage, archive)
  const bytes = readFileSync(packed)
  const digest = createHash("sha256").update(bytes).digest("hex")
  const directory = "public/loadout-cli"
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, `${digest}.tgz`), bytes)
  renameSync(packed, "public/loadout.tgz")
} finally {
  rmSync(stage, { recursive: true, force: true })
}
