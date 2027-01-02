import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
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
  cpSync("LICENSE", join(stage, "LICENSE"))
  for (const path of ["bin", "src", "README.md", "MIGRATION.md"]) cpSync(join("cli", path), join(stage, path), { recursive: true })
  cpSync(new URL(import.meta.resolve("@everyplace/teleproxy/claude-launch.mjs")), join(stage, "src/claude-launch.mjs"))
  // Modules that import packages the CLI doesn't install get those packages bundled in.
  // Share code across entries with the same import rules. The Codex launcher runs outside the package.
  const groups = [
    {
      entries: [
        "usage/model-library.mjs", "usage/workflow-library.mjs", "usage/read.mjs", "usage/workflow-sources.mjs",
        "local-store.mjs", "recovery-policy.mjs", "continuity.mjs", "t3-threads.mjs", "shared.mjs", "teleproxy-shared.mjs", "skill-folder.mjs", "gateway-data.mjs", "connect.mjs", "json-lines.mjs",
      ],
      external: ["valibot", "yaml"],
    },
    { entries: ["actions.mjs"], external: ["./local-store.mjs"] },
    { entries: ["redaction.mjs"], external: [] },
    { entries: ["skill-files.mjs"], external: [] },
    { entries: ["usage/limitations.mjs"], external: ["valibot", "./label.mjs", "./workflow-report.mjs", "../redaction.mjs"] },
    { entries: ["teleproxy-commands.mjs"], external: ["./claude-launch.mjs"] },
    { entries: ["codex-launch.mjs"], external: [] },
    { entries: ["models.mjs"], external: ["valibot", "./files.mjs", "skillrc/*", "fleethosts/*"] },
    { entries: ["automation.mjs"], external: ["./t3-threads.mjs"] },
    { entries: ["agent-files.mjs"], external: ["./files.mjs", "./redaction.mjs"] },
  ]
  const packages = new Set()
  const results = await Promise.all(groups.map(({ entries, external }) => build({
    metafile: true,
    entryPoints: entries.map(entry => `cli/src/${entry}`),
    outbase: "cli/src", outdir: join(stage, "src"), outExtension: { ".js": ".mjs" },
    splitting: entries.length > 1,
    bundle: true, platform: "node", format: "esm", target: "node22", external,
  })))
  // Keep the license notices for the code that ships inside the CLI.
  for (const { metafile } of results) {
    for (const { inputs } of Object.values(metafile.outputs)) {
      for (const file of Object.keys(inputs)) {
        if (file.startsWith("node_modules/")) packages.add(file.split("/dist/")[0])
      }
    }
  }
  const notices = [...packages].map(dir => {
    const { name, version } = manifest(dir)
    const license = readFileSync(join(dir, ["valibot", "@valibot/to-json-schema", "jose"].includes(name) ? "LICENSE.md" : "LICENSE"), "utf8")
    const bundled = name === "confbox" ? gunzipSync(readFileSync(join(dir, "dist/THIRD-PARTY-LICENSES.md.gz"))) : ""
    return `${name}@${version}\n${license}\n${bundled}`
  })
  notices.push(readFileSync("packages/ai-context/NOTICE", "utf8"))
  notices.push(readFileSync("packages/ai-harnesses/NOTICE", "utf8"))
  writeFileSync(join(stage, "src/THIRD-PARTY-LICENSES.txt"), notices.join("\n"))

  writeFileSync(join(stage, "src/built.json"), execFileSync("git", ["log", "-1", "--format=%ct000"], { encoding: "utf8" }))

  const cli = manifest("cli")
  delete cli.private
  delete cli.scripts
  function pack(pkg) {
    writeFileSync(join(stage, "package.json"), JSON.stringify(pkg, null, 2) + "\n")
    const archive = execFileSync("npm", ["pack", "--silent"], { cwd: stage, encoding: "utf8" }).trim()
    return join(stage, archive)
  }
  const npm = pack({ ...cli, bin: { everyplace: cli.bin.everyplace } })
  renameSync(npm, join(".data", `${cli.name}-${cli.version}.tgz`))

  const bundledDependencies = Object.keys(cli.dependencies)
  for (const name of bundledDependencies) bundle(name, "node_modules", stage)
  const offline = { ...cli, private: true, bundledDependencies }
  const packed = pack(offline)
  const bytes = readFileSync(packed)
  const digest = createHash("sha256").update(bytes).digest("hex")
  const directory = "public/everyplace-cli"
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, `${digest}.tgz`), bytes)
  renameSync(packed, "public/everyplace.tgz")
} finally {
  rmSync(stage, { recursive: true, force: true })
}
