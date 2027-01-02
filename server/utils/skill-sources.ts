// npm and GitHub imports for GET /api/import. The Worker only ever talks to registry.npmjs.org and
// codeload.github.com, builds each URL from validated parts, refuses redirects, and runs no code it downloads.
import { forgeArchive, forgeErrorStatus, repoRef } from "vite-hub/forge"
import { skillGithubProvider } from "./github.ts"
import { formatSource, ImportError, LIMITS, limitStream, readLimited, skillsInArchive, type ImportedSkill, type Source } from "../../shared/skill-import.ts"

const REGISTRY = "https://registry.npmjs.org/"
const MANIFEST_TIMEOUT = 15_000
const TARBALL_TIMEOUT = 30_000

const unreachable = (what: string) => new ImportError(`Couldn't reach ${what}. Try again in a minute.`, 502)

/** The same bytes. A connection that drops or times out on the way fails as unreachable, not as a corrupt archive. */
function download(body: ReadableStream<Uint8Array>, what: string) {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      } catch {
        controller.error(unreachable(what))
      }
    },
    cancel: reason => reader.cancel(reason),
  })
}

/** The timeout covers the whole answer, so reading the body can time out too. */
async function get(url: string, what: string, accept: string, timeout: number) {
  let response: Response
  try {
    response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeout), headers: { accept, "user-agent": "everyplace-import" } })
  } catch {
    throw unreachable(what)
  }
  if (response.ok) return response.body && download(response.body, what)
  // An unread body keeps its connection open.
  await response.body?.cancel().catch(() => {})
  if (response.status === 404) throw new ImportError(`${what} doesn't exist or isn't public.`, 404)
  throw new ImportError(`${what} answered ${response.status}.`, 502)
}

export async function importNpm(source: Extract<Source, { kind: "npm" }>): Promise<ImportedSkill[]> {
  const what = `npm package ${source.name}`
  const name = source.name.replace("/", "%2f")
  const manifest = await get(`${REGISTRY}${name}/${encodeURIComponent(source.version ?? "latest")}`, what, "application/json", MANIFEST_TIMEOUT)
  const parsed: unknown = JSON.parse(new TextDecoder().decode(await readLimited(manifest, LIMITS.index, what)))
  const dist = parsed && typeof parsed === "object" && "dist" in parsed && parsed.dist && typeof parsed.dist === "object"
    ? parsed.dist
    : undefined
  const tarball = dist && "tarball" in dist && typeof dist.tarball === "string" ? dist.tarball : ""
  // The tarball URL comes from the registry, so it must stay on the registry and name this package.
  if (!tarball.startsWith(`${REGISTRY}${source.name}/-/`))
    throw new ImportError(`${what} has a download Everyplace won't follow.`, 422)
  if (dist && "unpackedSize" in dist && typeof dist.unpackedSize === "number" && dist.unpackedSize > LIMITS.unpacked)
    throw new ImportError(`${what} is too large to import.`, 413)
  const archive = await get(tarball, what, "application/octet-stream", TARBALL_TIMEOUT)
  return skillsInArchive(limitStream(archive, LIMITS.download, what), { base: source.path, stripTop: true, source: (dir) => formatSource(source, dir) })
}

export async function importGithub(source: Extract<Source, { kind: "github" }>): Promise<ImportedSkill[]> {
  const slug = `${source.owner}/${source.repo}`
  const what = `GitHub repository ${slug}`
  const github = await skillGithubProvider()
  // The provider's own timeout ends when the headers arrive. This one also covers the body.
  const stream = await forgeArchive(github, repoRef(github, slug), { ref: source.ref ?? "HEAD", signal: AbortSignal.timeout(TARBALL_TIMEOUT) }).catch(error => {
    if (forgeErrorStatus(error) === 404) throw new ImportError(`${what} doesn't exist or isn't public.`, 404)
    throw unreachable(what)
  })
  return skillsInArchive(limitStream(download(stream, what), LIMITS.download, what), { base: source.path, stripTop: true, source: (dir) => formatSource(source, dir) })
}
