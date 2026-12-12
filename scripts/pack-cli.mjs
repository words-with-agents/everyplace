import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs"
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
  renameSync(join(stage, archive), "public/loadout.tgz")
} finally {
  rmSync(stage, { recursive: true, force: true })
}
