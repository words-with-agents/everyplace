// npm and GitHub imports for GET /api/import. The Worker only ever talks to registry.npmjs.org and
// codeload.github.com, builds each URL from validated parts, refuses redirects, and runs no code it downloads.
import { forgeArchive, forgeErrorStatus, repoRef } from "vite-hub/forge"
import { skillGithubProvider } from "./github.ts"
import { formatSource, ImportError, LIMITS, limitStream, readLimited, skillsInArchive, type ImportedSkill, type Source } from "../../shared/skill-import.ts"

const REGISTRY = "https://registry.npmjs.org/"

async function get(url: string, what: string, accept: string) {
  let response: Response
  try {
    response = await fetch(url, { redirect: "manual", headers: { accept, "user-agent": "everyplace-import" } })
  } catch {
    throw new ImportError(`Couldn't reach ${what}. Try again in a minute.`, 502)
  }
  if (response.status === 404) throw new ImportError(`${what} doesn't exist or isn't public.`, 404)
  if (!response.ok) throw new ImportError(`${what} answered ${response.status}.`, 502)
  return response
}

export async function importNpm(source: Extract<Source, { kind: "npm" }>): Promise<ImportedSkill[]> {
  const what = `npm package ${source.name}`
  const name = source.name.replace("/", "%2f")
  const manifest = await get(`${REGISTRY}${name}/${encodeURIComponent(source.version ?? "latest")}`, what, "application/json")
  const parsed: unknown = JSON.parse(new TextDecoder().decode(await readLimited(manifest.body, LIMITS.index, what)))
  const dist = parsed && typeof parsed === "object" && "dist" in parsed && parsed.dist && typeof parsed.dist === "object"
    ? parsed.dist
    : undefined
  const tarball = dist && "tarball" in dist && typeof dist.tarball === "string" ? dist.tarball : ""
  // The tarball URL comes from the registry, so it must stay on the registry and name this package.
  if (!tarball.startsWith(`${REGISTRY}${source.name}/-/`))
    throw new ImportError(`${what} has a download Everyplace won't follow.`, 422)
  if (dist && "unpackedSize" in dist && typeof dist.unpackedSize === "number" && dist.unpackedSize > LIMITS.unpacked)
    throw new ImportError(`${what} is too large to import.`, 413)
  const response = await get(tarball, what, "application/octet-stream")
  return skillsInArchive(limitStream(response.body, LIMITS.download, what), { base: source.path, stripTop: true, source: (dir) => formatSource(source, dir) })
}

export async function importGithub(source: Extract<Source, { kind: "github" }>): Promise<ImportedSkill[]> {
  const slug = `${source.owner}/${source.repo}`
  const what = `GitHub repository ${slug}`
  const github = await skillGithubProvider()
  const stream = await forgeArchive(github, repoRef(github, slug), { ref: source.ref ?? "HEAD" }).catch(error => {
    if (forgeErrorStatus(error) === 404) throw new ImportError(`${what} doesn't exist or isn't public.`, 404)
    throw new ImportError(`Couldn't reach ${what}. Try again in a minute.`, 502)
  })
  return skillsInArchive(limitStream(stream, LIMITS.download, what), { base: source.path, stripTop: true, source: (dir) => formatSource(source, dir) })
}
