// Reads skills out of downloaded archives and index files. Runs unchanged in the Worker (npm and GitHub
// imports) and in the browser (skill indexes), so it only touches fetch, streams and nanotar. Every read is
// bounded: a download stops at its byte limit and so does gzip output, before nanotar sees the archive.
import { parseTar } from "nanotar"

export interface ImportedSkill {
  name: string
  body: string
  source: string
}

export const LIMITS = {
  download: 16 * 1024 ** 2,
  unpacked: 48 * 1024 ** 2,
  skillFile: 256 * 1024,
  index: 512 * 1024,
  skills: 200,
  depth: 10,
}

export class ImportError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

export type Source =
  | { kind: "npm"; name: string; version?: string; path: string }
  | { kind: "github"; owner: string; repo: string; path: string; ref?: string }
  | { kind: "index"; url: string }

const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const NPM_VERSION = /^[A-Za-z0-9.+_-]{1,64}$/
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/
const GITHUB_REF = /^[A-Za-z0-9._/-]{1,200}$/
const SEGMENT = /^[A-Za-z0-9._@+-]+$/

function cleanPath(path: string) {
  const parts = path.split("/").filter(Boolean)
  if (parts.some((part) => part === "." || part === ".." || !SEGMENT.test(part))) throw new ImportError("That path has a part Everyplace can't read.")
  return parts.join("/")
}

/** `npm:@scope/name[@version][/path]`, `github:owner/repo[/path][#ref]` or `index:https://…`. */
export function parseSource(input: string): Source {
  const source = input.trim()
  const colon = source.indexOf(":")
  const kind = source.slice(0, colon)
  const rest = source.slice(colon + 1).trim()
  if (kind === "npm") {
    const scoped = rest.startsWith("@")
    const parts = rest.split("/")
    const head = scoped ? parts.slice(0, 2).join("/") : parts[0]!
    const path = cleanPath(parts.slice(scoped ? 2 : 1).join("/"))
    const at = head.lastIndexOf("@")
    const [name, version] = at > 0 ? [head.slice(0, at), head.slice(at + 1)] : [head, undefined]
    if (!NPM_NAME.test(name) || name.length > 214) throw new ImportError("That isn't an npm package name, like npm:@scope/package.")
    if (version !== undefined && !NPM_VERSION.test(version)) throw new ImportError("That npm version or tag isn't valid.")
    return { kind, name, version, path }
  }
  if (kind === "github") {
    const [spec = "", ref, extra] = rest.split("#")
    const [owner = "", rawRepo = "", ...path] = spec.split("/")
    const repo = rawRepo.replace(/\.git$/, "")
    if (!GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(repo) || repo === "." || repo === "..")
      throw new ImportError("Write a GitHub repository as github:owner/repo, with an optional /path.")
    if (extra !== undefined || (ref !== undefined && (!GITHUB_REF.test(ref) || ref.split("/").includes("..")))) throw new ImportError("That branch, tag or commit isn't valid.")
    return { kind, owner, repo, path: cleanPath(path.join("/")), ref }
  }
  if (kind === "index") {
    let url: URL
    try {
      url = new URL(rest)
    } catch {
      throw new ImportError("Write a skill index as index:https://example.com.")
    }
    if (url.protocol !== "https:" || url.username || url.password) throw new ImportError("A skill index must be a plain https:// address.")
    return { kind, url: url.toString() }
  }
  throw new ImportError("Start with npm:, github: or index:.")
}

/** The source string to store on a skill; pass the skill's folder as `path` so a refresh reads only it. */
export function formatSource(source: Source, path?: string): string {
  if (source.kind === "index") return `index:${source.url}`
  const full = path ?? source.path
  if (source.kind === "npm") return `npm:${source.name}${source.version ? `@${source.version}` : ""}${full ? `/${full}` : ""}`
  return `github:${source.owner}/${source.repo}${full ? `/${full}` : ""}${source.ref ? `#${source.ref}` : ""}`
}

/** Reads a response body, failing once it passes `limit` bytes instead of buffering the rest. */
export async function readLimited(stream: ReadableStream<Uint8Array> | null, limit: number, what: string): Promise<Uint8Array> {
  if (!stream) return new Uint8Array()
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw new ImportError(`${what} is larger than ${Math.round(limit / 1024 ** 2) || 1} MB, which is more than Everyplace imports.`, 413)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

const isGzip = (data: Uint8Array) => data[0] === 0x1f && data[1] === 0x8b

/** Unpacks a tar or gzipped tar, keeping each file's bytes only for the paths `keep` wants. */
export async function untar(data: Uint8Array, keep: (path: string) => boolean) {
  const tar = isGzip(data)
    ? await readLimited(new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip")), LIMITS.unpacked, "The unpacked archive")
    : data
  if (tar.byteLength > LIMITS.unpacked) throw new ImportError("The unpacked archive is too large.", 413)
  // nanotar reads `data.buffer` from offset 0, so it needs a view that owns its whole buffer.
  const own = tar.byteOffset === 0 && tar.byteLength === tar.buffer.byteLength ? tar : tar.slice()
  try {
    return parseTar(own, { filter: (file) => file.type === "file" && keep(file.name) })
  } catch {
    throw new ImportError("That archive isn't a tar file Everyplace can read.", 422)
  }
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const slug = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)

/** The frontmatter `name` when it is a valid skill name, else the folder name made into one. */
export function skillName(body: string, folder: string) {
  const front = body.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]
  const named = front?.match(/^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m)?.[1]?.trim()
  if (named && SKILL_NAME.test(named)) return named
  return slug(named || folder) || "skill"
}

const decoder = new TextDecoder("utf-8", { fatal: true })

/**
 * Every SKILL.md under `base` in an archive. The archive's top folder (`package/` on npm, `repo-sha/` on
 * GitHub) is dropped when `stripTop`. Skills inside node_modules or .git are skipped; when two share a name,
 * the one nearer the top wins, as an `.agents/skills` copy of `skills/x` does not count twice.
 */
export async function skillsInArchive(data: Uint8Array, options: { base: string; stripTop: boolean; source: (dir: string) => string }) {
  const base = options.base ? `${options.base}/` : ""
  const relative = (name: string) => {
    const path = name.replace(/^\.\//, "")
    return options.stripTop ? path.slice(path.indexOf("/") + 1) : path
  }
  const wanted = (name: string) => {
    const path = relative(name)
    if (!path.startsWith(base) || !(path === "SKILL.md" || path.endsWith("/SKILL.md"))) return false
    const parts = path.split("/")
    return parts.length <= LIMITS.depth && !parts.some((part) => part === "node_modules" || part === ".git")
  }
  const files = await untar(data, wanted)
  const found = new Map<string, ImportedSkill & { depth: number }>()
  for (const file of files.sort((a, b) => a.name.split("/").length - b.name.split("/").length || a.name.localeCompare(b.name))) {
    if (!file.data || file.data.byteLength > LIMITS.skillFile) continue
    let body: string
    try {
      body = decoder.decode(file.data)
    } catch {
      continue
    }
    const path = relative(file.name)
    const dir = path.split("/").slice(0, -1).join("/")
    const name = skillName(body, dir.split("/").pop() || "skill")
    if (found.has(name)) continue
    found.set(name, { name, body, source: options.source(dir), depth: path.split("/").length })
    if (found.size >= LIMITS.skills) break
  }
  return [...found.values()].map(({ name, body, source }) => ({ name, body, source }))
}

/** Index entries as https://agentskills.io discovery v0.1 (`files`) and v0.2 (`type` + `url` + `digest`) write them. */
export type IndexEntry =
  | { name: string; type: "skill-md"; url: string; digest?: string }
  | { name: string; type: "archive"; url: string; digest?: string }
  | { name: string; type: "files"; url: string }

export function indexEntries(index: unknown, indexUrl: string): IndexEntry[] {
  const skills = (index as { skills?: unknown })?.skills
  if (!Array.isArray(skills)) throw new ImportError("That index has no skills list.", 422)
  const entries: IndexEntry[] = []
  for (const raw of skills.slice(0, LIMITS.skills)) {
    const entry = raw as { name?: unknown; type?: unknown; url?: unknown; digest?: unknown; files?: unknown }
    if (typeof entry?.name !== "string" || !SEGMENT.test(entry.name)) continue
    const digest = typeof entry.digest === "string" ? entry.digest : undefined
    if (typeof entry.url === "string") {
      if (!URL.canParse(entry.url, indexUrl)) continue
      const url = new URL(entry.url, indexUrl)
      if (url.protocol !== "https:") continue
      const type = entry.type === "skill-md" || /\.md$/i.test(url.pathname) ? "skill-md" : "archive"
      entries.push({ name: entry.name, type, url: url.toString(), digest })
    } else if (Array.isArray(entry.files) && entry.files.includes("SKILL.md")) {
      entries.push({ name: entry.name, type: "files", url: new URL(`${encodeURIComponent(entry.name)}/SKILL.md`, indexUrl).toString() })
    }
  }
  return entries
}

export async function checkDigest(data: Uint8Array, digest: string | undefined, name: string) {
  if (!digest?.startsWith("sha256:")) return
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource))
  const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")
  if (hex !== digest.slice(7).toLowerCase()) throw new ImportError(`The download of ${name} doesn't match the digest its index gives.`, 422)
}
