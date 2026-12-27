import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const MAX_BYTES = 50 * 1024 * 1024

function git(cwd, args, input) {
  // Neither a parent's GIT_DIR nor the target user's hooks and filters belong in this checkout.
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, input, maxBuffer: MAX_BYTES, timeout: 60_000, stdio: "pipe",
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file" },
  })
}

function commit(hash) {
  if (typeof hash !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) throw new Error("Expected a full Git commit id.")
  return hash
}

function hasDiff(cwd, args) {
  try {
    git(cwd, args)
    return false
  } catch (error) {
    if (error && typeof error === "object" && error.status === 1) return true
    throw error
  }
}

function formatAlternate(path) {
  if (/[\n\r"]/.test(path) || path.startsWith("#")) return JSON.stringify(path)
  return path
}

/** Capture commits since a shared base. Require explicit staging of new files and opt-in for tracked changes. */
export function captureGit({ cwd, base, includeTracked = false }) {
  if (git(cwd, ["rev-parse", "--show-prefix"]).toString().trim()) throw new Error("Choose the repository root.")
  const tip = git(cwd, ["rev-parse", "HEAD"]).toString().trim()
  git(cwd, ["merge-base", "--is-ancestor", commit(base), tip])
  if (git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).length)
    throw new Error("Stage new files or remove untracked work before handing off.")
  if (git(cwd, ["ls-files", "--unmerged"]).length) throw new Error("Resolve conflicts before handing off.")
  let staged = Buffer.alloc(0)
  let patch = Buffer.alloc(0)
  if (includeTracked === true) {
    // git apply needs uncolored patches with path prefixes and context, regardless of local display settings.
    const diff = ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3"]
    staged = git(cwd, [...diff, "--cached", tip])
    patch = git(cwd, diff)
  } else {
    const quiet = ["diff", "--quiet", "--no-ext-diff", "--no-textconv"]
    if (hasDiff(cwd, [...quiet, "--cached", tip]) || hasDiff(cwd, quiet))
      throw new Error("Commit changes or opt in to tracked edits.")
  }
  const bundle = base === tip ? Buffer.alloc(0) : git(cwd, ["bundle", "create", "-", "HEAD", "^" + base])
  if (bundle.length + staged.length + patch.length > MAX_BYTES) throw new Error("Push commits before handing off more than 50 MiB.")
  return { base, tip, bundle: bundle.toString("base64"), staged: staged.toString("base64"), patch: patch.toString("base64") }
}

/** Stage into a new private checkout. The target supplies both paths, never the incoming work. */
export function stageGit({ repository, parent }, { base, tip, bundle, staged, patch }) {
  commit(base)
  commit(tip)
  if ([bundle, staged, patch].some(value => typeof value !== "string") ||
    [bundle, staged, patch].reduce((sum, value) => sum + Buffer.byteLength(value, "base64"), 0) > MAX_BYTES)
    throw new Error("Invalid Git payload.")
  const repo = resolve(repository)
  git(repo, ["cat-file", "-e", base + "^{commit}"])
  const commonDir = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).toString("utf8").trim()
  const directory = mkdtempSync(join(resolve(parent), "agent-"))
  const cwd = join(directory, "work")
  const discard = () => rmSync(directory, { recursive: true, force: true })
  try {
    git(directory, ["init", "--quiet", "--template=", "--object-format=" + (base.length === 64 ? "sha256" : "sha1"), cwd])
    const infoDir = join(cwd, ".git", "objects", "info")
    mkdirSync(infoDir, { recursive: true })
    writeFileSync(join(infoDir, "alternates"), formatAlternate(join(commonDir, "objects")) + "\n", { mode: 0o600 })
    if (bundle) {
      const file = join(directory, "commits.bundle")
      writeFileSync(file, Buffer.from(bundle, "base64"), { mode: 0o600 })
      git(cwd, ["bundle", "unbundle", file])
      rmSync(file)
    }
    git(cwd, ["merge-base", "--is-ancestor", base, tip])
    git(cwd, ["checkout", "--detach", tip])
    if (staged) git(cwd, ["apply", "--index", "--binary", "-"], Buffer.from(staged, "base64"))
    if (patch) git(cwd, ["apply", "--binary", "-"], Buffer.from(patch, "base64"))
    return { cwd, discard }
  } catch (error) {
    discard()
    throw error
  }
}
