import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { build } from "esbuild"

const manifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))

// Pack the lockfile's copies so pairing a computer never needs the preview registry.
mkdirSync(".data", { recursive: true })
const stage = mkdtempSync(".data/cli-")
const placed = new Map()

// Copied as they are: two read files of their own, and yaml is CommonJS. The rest keeps only the code the CLI imports.
const COPIED = ["@jitl/quickjs-ng-wasmfile-release-sync", "whatfrees", "yaml"]
const UNUSED = /\.(?:map|d\.[cm]?ts)$|\/yaml\/browser$/

/**
 * Copies `name` as pnpm installed it in `modules`, then its dependencies from beside it. Each
 * package goes to the top level unless another version is there already; then it nests under the
 * package that needs it.
 */
function copy(name, modules, parent) {
  const source = realpathSync(join(modules, name))
  const { version, dependencies = {} } = manifest(source)
  if (placed.get(name) === version) return
  const target = placed.has(name) ? join(parent, "node_modules", name) : join(stage, "node_modules", name)
  if (!placed.has(name)) placed.set(name, version)
  cpSync(source, target, { recursive: true, dereference: true, filter: path => !UNUSED.test(path) })
  // pnpm puts a package's dependencies beside it, in the same node_modules folder.
  const siblings = join(source, ...name.split("/").map(() => ".."))
  for (const dependency of Object.keys(dependencies)) copy(dependency, siblings, target)
}

const packageOf = path => path.split("/", path.startsWith("@") ? 2 : 1).join("/")
const esm = { bundle: true, platform: "node", format: "esm", target: "node22", metafile: true, logLevel: "error", mainFields: ["module", "main"], outExtension: { ".js": ".mjs" } }

/** The packages a build leaves outside, as its files import them. */
const outside = ({ metafile }) => Object.values(metafile.outputs)
  .flatMap(({ imports }) => imports.filter(({ path, external }) => external && !/^[./]/.test(path) && !isBuiltin(path)).map(({ path }) => path))

/** The name, version and license files of each package a build took code from. */
function licenses({ metafile }) {
  const dirs = new Set(Object.values(metafile.outputs).flatMap(({ inputs }) => Object.keys(inputs)).map(file => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)[0]))
  return [...dirs].map((dir) => {
    const { name, version } = manifest(dir)
    // A package that was bundled itself keeps the notices of what it took in `dist/third-party`.
    const files = readdirSync(dir, { recursive: true }).filter(file => /^(?:(?:licen[cs]e|notice|third-party)[^/]*|dist\/third-party\/[^/]+\/.+)$/i.test(file))
    if (!files.length) throw new Error(`${name} has no license file to ship.`)
    return [`${name}@${version}`, ...files.map(file => file.endsWith(".gz") ? gunzipSync(readFileSync(join(dir, file))) : readFileSync(join(dir, file), "utf8"))].join("\n")
  })
}

/** Gives each dependency the entries that the CLI, or another dependency, imports from it. */
async function bundleDependencies(names) {
  for (const name of COPIED) copy(name, "node_modules", stage)
  const wanted = new Map(names.map(name => [name, new Set()]))
  // `src/vitehub.mjs` imports ViteHub, which the package leaves out.
  const want = paths => paths.forEach(path => wanted.get(packageOf(path))?.add(path))
  const cli = { ...esm, entryPoints: [join(stage, "bin/*.mjs"), join(stage, "src/**/*.mjs")], outdir: stage, write: false }
  want(outside(await build({ ...cli, packages: "external" })))
  const built = new Map(COPIED.map(name => [name, Infinity]))
  for (let name; (name = names.find(each => wanted.get(each).size > (built.get(each) ?? 0)));) {
    const entries = [...wanted.get(name)]
    built.set(name, entries.length)
    const target = join(stage, "node_modules", name)
    rmSync(target, { recursive: true, force: true })
    const file = entry => entry.slice(name.length + 1) || "index"
    const result = await build({
      ...esm, splitting: true, outdir: target, external: names.filter(other => other !== name),
      // Some dependencies carry CommonJS code that requires Node's own modules.
      banner: { js: 'import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);' },
      entryPoints: Object.fromEntries(entries.map(entry => [file(entry), entry])),
    })
    const { version, license } = manifest(join("node_modules", name))
    const exports = Object.fromEntries(entries.map(entry => [entry.replace(name, "."), `./${file(entry)}.mjs`]))
    writeFileSync(join(target, "package.json"), JSON.stringify({ name, version, type: "module", license, exports }, null, 2) + "\n")
    writeFileSync(join(target, "LICENSES.txt"), licenses(result).join("\n"))
    want(outside(result))
  }
  // Fails when the CLI imports a name that an entry lost.
  await build({ ...cli, external: ["vite-hub/*"] })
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
        "local-store.mjs", "recovery-policy.mjs", "continuity.mjs", "t3-threads.mjs", "shared.mjs", "teleproxy-shared.mjs", "skill-folder.mjs", "gateway-data.mjs", "json-lines.mjs",
      ],
      external: ["valibot", "yaml"],
    },
    { entries: ["actions.mjs"], external: ["./local-store.mjs"] },
    { entries: ["redaction.mjs"], external: [] },
    { entries: ["skill-files.mjs"], external: [] },
    { entries: ["inert-skill.mjs"], external: ["yaml"] },
    { entries: ["usage/limitations.mjs"], external: ["valibot", "./label.mjs", "./workflow-report.mjs", "../redaction.mjs"] },
    { entries: ["teleproxy-commands.mjs"], external: ["./claude-launch.mjs", "whoacted"] },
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
  notices.push(readFileSync("shared/NOTICE", "utf8"))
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
  // Both archives carry the lockfile's copies, so every install runs the versions this release was tested with.
  const bundledDependencies = Object.keys(cli.dependencies)
  writeFileSync(join(stage, "package.json"), JSON.stringify(cli))
  await bundleDependencies(bundledDependencies)
  const npm = pack({ ...cli, bin: { everyplace: cli.bin.everyplace }, bundledDependencies })
  renameSync(npm, join(".data", `${cli.name}-${cli.version}.tgz`))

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
