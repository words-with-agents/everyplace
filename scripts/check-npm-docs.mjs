import { execFileSync, spawnSync } from "node:child_process"
import { globSync, readFileSync } from "node:fs"

const DOCS = ["README.md", "cli/README.md", "cli/MIGRATION.md", "docs/*.md"]
// A command that makes npm fetch the package by name. `npx everyplace` alone runs an installed copy, and
// `--package=<url>` names the site's archive, so neither counts.
const FETCH = /\b(?:npx(?: --yes| -y|(?= everyplace@))|npm (?:install|i|exec)(?: (?:-g|--global|--yes|-y))*|pnpm (?:add|dlx)(?: -g)?|yarn (?:add|dlx)|bunx|bun add) (everyplace(?:@[^\s`"']+)?)(?=[\s`"']|$)/g

/** Every place in `text` that tells a reader to get `everyplace` from the npm registry. */
export function npmReferences(text) {
  return text.split("\n").flatMap((line, index) =>
    [...line.matchAll(FETCH)].map(match => ({ line: index + 1, spec: match[1] })))
}

/**
 * What the docs promise that the registry does not serve. `resolve(spec)` answers the version npm installs for a
 * spec, or undefined. A version with no tag yet is a release in progress, so its docs may be ahead of npm.
 */
export function disagreements({ files, version, released, resolve }) {
  if (!released) return []
  return Object.entries(files).flatMap(([file, text]) => npmReferences(text).flatMap(({ line, spec }) => {
    const found = resolve(spec)
    if (!found) return [`${file}:${line} names ${spec}, and npm has no such version.`]
    if ((spec === "everyplace" || spec === "everyplace@latest") && found !== version)
      return [`${file}:${line} sends readers to npm, which serves ${found}. This is ${version}.`]
    return []
  }))
}

/** The version npm installs for `spec`: the newest that satisfies it, or undefined when none does. */
function served(spec) {
  const { stdout } = spawnSync("npm", ["view", spec, "version", "--json"], { encoding: "utf8" })
  const answer = JSON.parse(stdout)
  if (answer.error?.code === "E404") return undefined
  if (answer.error) throw new Error(answer.error.summary)
  return [answer].flat().at(-1)
}

if (import.meta.main) {
  const { version } = JSON.parse(readFileSync("cli/package.json", "utf8"))
  const tag = execFileSync("git", ["ls-remote", "--tags", "origin", `refs/tags/v${version}`], { encoding: "utf8" })
  const problems = disagreements({
    files: Object.fromEntries(globSync(DOCS).map(file => [file, readFileSync(file, "utf8")])),
    version,
    released: tag.trim() !== "",
    resolve: served,
  })
  for (const problem of new Set(problems)) console.error(problem)
  if (problems.length) {
    console.error("Publish the release to npm, or point these lines at the archive the site serves.")
    process.exitCode = 1
  }
}
