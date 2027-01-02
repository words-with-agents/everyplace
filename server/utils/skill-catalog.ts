import { createMcpHandler } from "@vite-hub/mcp/runtime"
import { and, eq, getColumns, isNotNull, not, sql } from "drizzle-orm"
import { type Skill, serveSkills, skillArchive, skillDigest, skillsMcp } from "vite-hub/skills"
import { HTTPError } from "h3"
import { skillDescription } from "../../shared/skill-fields.ts"
import { validateSkillFolder } from "../../shared/skill-folder.ts"
import type { SkillFolder } from "../../shared/skill-releases.ts"
import { publicSkills, skillReleases as releases } from "../databases/default/everyplace.ts"
import { etagMatches, parseIfNoneMatch, type Db } from "./everyplace.ts"
import { sha256 } from "./tokens.ts"

const MAX_MCP_PEEK_BYTES = 2 * 1024 * 1024
const mcpPeekDecoder = new TextDecoder()

const SKILL_MIME_TYPES: Record<string, string> = {
  css: "text/css",
  csv: "text/csv",
  gif: "image/gif",
  html: "text/html",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  js: "text/javascript",
  json: "application/json",
  md: "text/markdown",
  mjs: "text/javascript",
  pdf: "application/pdf",
  png: "image/png",
  svg: "image/svg+xml",
  txt: "text/plain",
  webp: "image/webp",
  yaml: "application/yaml",
  yml: "application/yaml",
}

function skillMimeType(path: string): string {
  const extension = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase()
  return (extension && SKILL_MIME_TYPES[extension]) || "text/plain"
}

export type ReleaseMcpPlan =
  | { kind: "meta" }
  | { kind: "list" }
  | { kind: "read"; skillName: string; path: string }
  | { kind: "full" }

export type ReleaseMcpData =
  | { kind: "meta"; itemId: string; version: number; name: string }
  | { kind: "list"; itemId: string; version: number; name: string; bodySize: number; frontmatter: string; fileMeta: [string, number][] }
  | { kind: "read"; itemId: string; version: number; name: string; uri: string; path: string; content: string | null }
  | { kind: "full"; itemId: string; version: number; name: string; body: string; files: Record<string, string> }

const META_ONLY_METHODS = new Set([
  "initialize",
  "server/discover",
  "ping",
  "tools/list",
  "tools/call",
  "resources/templates/list",
])

/** Peeks the JSON-RPC method and resource URI so the release query loads only the columns needed for this call. */
export async function peekReleaseMcpPlan(request: Request): Promise<ReleaseMcpPlan> {
  if (request.method !== "POST" || !request.body) return { kind: "meta" }
  const lengthHeader = request.headers.get("content-length")
  const length = lengthHeader !== null ? Number(lengthHeader) : Number.NaN
  if (Number.isFinite(length) && length > MAX_MCP_PEEK_BYTES) return { kind: "full" }
  let text: string
  if (Number.isFinite(length) && length >= 0) {
    try {
      text = await request.clone().text()
    } catch {
      return { kind: "full" }
    }
    if (text.length > MAX_MCP_PEEK_BYTES) return { kind: "full" }
  } else {
    const reader = request.clone().body?.getReader()
    if (!reader) return { kind: "meta" }
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_MCP_PEEK_BYTES) {
          void reader.cancel().catch(() => {})
          return { kind: "full" }
        }
        chunks.push(value)
      }
    } catch {
      return { kind: "full" }
    }
    let bytes: Uint8Array
    if (chunks.length === 0) {
      bytes = new Uint8Array(0)
    } else if (chunks.length === 1) {
      bytes = chunks[0]!
    } else {
      bytes = new Uint8Array(size)
      let at = 0
      for (const chunk of chunks) {
        bytes.set(chunk, at)
        at += chunk.byteLength
      }
    }
    text = mcpPeekDecoder.decode(bytes)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: "meta" }
  }
  if (Array.isArray(parsed)) return { kind: "full" }
  if (!parsed || typeof parsed !== "object") return { kind: "meta" }
  const method = "method" in parsed && typeof parsed.method === "string" ? parsed.method : undefined
  const hasId = "id" in parsed
  if (!hasId || !method || method.startsWith("notifications/") || META_ONLY_METHODS.has(method)) {
    return { kind: "meta" }
  }
  if (method === "resources/list") return { kind: "list" }
  if (method === "resources/read") {
    const params = "params" in parsed && parsed.params && typeof parsed.params === "object" && !Array.isArray(parsed.params)
      ? parsed.params
      : undefined
    const uri = params && "uri" in params && typeof params.uri === "string" ? params.uri : undefined
    if (!uri) return { kind: "meta" }
    const match = /^skill:\/\/([^/]+)\/(.+)$/.exec(uri)
    if (!match) return { kind: "meta" }
    return { kind: "read", skillName: match[1]!, path: match[2]! }
  }
  return { kind: "full" }
}

export function extractFrontmatterDescription(markdown: string): string | null {
  const description = skillDescription(markdown)
  if (!description.trim() || description.length > 1024) return null
  return description
}

export function releaseMcpFromData(data: ReleaseMcpData) {
  if (data.kind === "full") return releaseMcp(data)
  if (data.kind === "meta") {
    return createMcpHandler({
      name: data.name, route: "/mcp", serverInfo: { version: String(data.version) }, tools: {},
      resources: {
        files: {
          uriTemplate: "skill://{+path}",
          list: () => [],
          handler: () => undefined,
        },
      },
    })
  }
  if (data.kind === "list") {
    const description = extractFrontmatterDescription(data.frontmatter)
    if (description === null) return null
    const others = data.fileMeta
      .filter(([path]) => path !== "SKILL.md")
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    const resources = [
      {
        description,
        mimeType: "text/markdown",
        name: `${data.name}/SKILL.md`,
        size: data.bodySize,
        title: `${data.name} skill`,
        uri: `skill://${data.name}/SKILL.md`,
      },
      ...others.map(([path, size]) => ({
        mimeType: skillMimeType(path),
        name: `${data.name}/${path}`,
        size,
        title: `${data.name}: ${path}`,
        uri: `skill://${data.name}/${path}`,
      })),
    ]
    return createMcpHandler({
      name: data.name, route: "/mcp", serverInfo: { version: String(data.version) }, tools: {},
      resources: {
        files: {
          uriTemplate: "skill://{+path}",
          list: () => resources,
          handler: () => undefined,
        },
      },
    })
  }
  return createMcpHandler({
    name: data.name, route: "/mcp", serverInfo: { version: String(data.version) }, tools: {},
    resources: {
      files: {
        uriTemplate: "skill://{+path}",
        list: () => [],
        handler: uri => uri === data.uri && data.content !== null
          ? { contents: [{ mimeType: skillMimeType(data.path), text: data.content, uri }] }
          : undefined,
      },
    },
  })
}

export function folderSkill(folder: SkillFolder) {
  try {
    return validateSkillFolder(folder)
  } catch (cause) {
    throw new HTTPError({ status: 400, message: cause instanceof Error ? cause.message : "Invalid skill folder." })
  }
}

export function releaseMcp(release: SkillFolder & { version: number }) {
  const skill = skillsMcp([folderSkill(release)])
  return createMcpHandler({
    name: release.name, route: "/mcp", serverInfo: { version: String(release.version) }, tools: {},
    resources: {
      files: {
        uriTemplate: "skill://{+path}",
        list: skill.resources,
        handler: async uri => (await skill.read(uri))[1],
      },
    },
  })
}

async function discoveryMetadata(skill: Skill) {
  return { description: skill.description, files: skill.files.map(file => file.path), digest: await skillDigest(skill) }
}

export async function publicEntry(release: SkillFolder & { version: number }) {
  // Gzip output can differ between runtimes. Share the archive that skillDigest cached for this skill.
  const skill = folderSkill(release)
  return {
    name: release.name, version: release.version,
    discovery: { version: release.version, metadata: await discoveryMetadata(skill) },
    archive: skill.files.length > 1 ? await skillArchive(skill) : null,
  }
}

const visibleRelease = and(eq(releases.itemId, publicSkills.itemId), eq(releases.version, publicSkills.version))
const currentDiscovery = sql`json_extract(${publicSkills.discovery}, '$.version') is ${publicSkills.version}`
const currentArchive = sql`${currentDiscovery} and ${isNotNull(publicSkills.archive)}`

export async function publicIndex(db: Db) {
  const rows = await db.select({
    name: publicSkills.name, version: publicSkills.version, discovery: publicSkills.discovery, legacy: releases,
  }).from(publicSkills).leftJoin(releases, and(not(currentDiscovery), visibleRelease))
  const entries = await Promise.all(rows.map(async ({ name, version, discovery, legacy }) => {
    const metadata = discovery?.version === version ? discovery.metadata : legacy && await discoveryMetadata(folderSkill(legacy))
    return metadata ? { name, version, ...metadata } : null
  }))
  return entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
}

export function publicReleases(db: Db, name?: string) {
  return db.select({ release: releases }).from(publicSkills).innerJoin(releases, visibleRelease)
    .where(name ? eq(publicSkills.name, name) : undefined)
}

const CATALOG_CACHE_CONTROL = "public, no-cache"

function withEtag(response: Response | undefined, etag: string) {
  if (!response || response.status !== 200) return response
  const headers = new Headers(response.headers)
  headers.set("etag", etag)
  headers.set("cache-control", CATALOG_CACHE_CONTROL)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function notModified(etag: string) {
  return new Response(null, {
    status: 304,
    headers: {
      etag,
      "cache-control": CATALOG_CACHE_CONTROL,
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
    },
  })
}

function emptyCatalog(request: Request) {
  return serveSkills(request, { list: () => [], archive: () => undefined, get: () => undefined }, { cacheControl: CATALOG_CACHE_CONTROL })
}

function discoveryMatchedSql(header: string | null) {
  const { wildcard, digests } = parseIfNoneMatch(header)
  if (wildcard) return currentDiscovery
  if (digests.length === 1) {
    return sql`(${currentDiscovery} and json_extract(${publicSkills.discovery}, '$.metadata.digest') is ${digests[0]})`
  }
  if (digests.length > 1) {
    return sql`(${currentDiscovery} and coalesce(json_extract(${publicSkills.discovery}, '$.metadata.digest') in (select value from json_each(${JSON.stringify(digests)})), 0))`
  }
  return sql`0`
}

async function indexEtag(entries: readonly { name: string; digest: string | null }[]) {
  const summary = entries.map(entry => `${entry.name}:${entry.digest}`).sort().join("\n")
  return `"sha256:${await sha256(summary)}"`
}

export async function serveCatalog(db: Db, request: Request) {
  const { pathname } = new URL(request.url)
  const canRevalidate = request.method === "GET" || request.method === "HEAD"
  const ifNoneMatch = canRevalidate ? request.headers.get("if-none-match") : null

  if (canRevalidate && (pathname === "/.well-known/agent-skills/index.json" || pathname === "/.well-known/skills/index.json")) {
    if (ifNoneMatch) {
      // Null for a skill whose stored discovery is not current. Its digest needs the whole release, so it takes the full query.
      const digests = await db.select({
        name: publicSkills.name,
        digest: sql<string | null>`case when ${currentDiscovery} then json_extract(${publicSkills.discovery}, '$.metadata.digest') end`.as("digest"),
      }).from(publicSkills)
      if (digests.every(row => row.digest !== null)) {
        const etag = await indexEtag(digests)
        if (etagMatches(ifNoneMatch, etag)) return notModified(etag)
      }
    }
    const entries = await publicIndex(db)
    const etag = await indexEtag(entries)
    if (etagMatches(ifNoneMatch, etag)) return notModified(etag)
    return withEtag(await serveSkills(request, {
      list: () => Promise.resolve(entries),
      archive: () => undefined,
      get: () => undefined,
    }, { cacheControl: CATALOG_CACHE_CONTROL }), etag)
  }

  const match = canRevalidate && (
    pathname.match(/^\/\.well-known\/agent-skills\/([^/]+)\.tar\.gz$/)
    ?? pathname.match(/^\/\.well-known\/(?:agent-skills|skills)\/([^/]+)\/(.+)$/)
  )
  if (match) {
    let name: string
    let filePath: string | undefined
    try {
      name = decodeURIComponent(match[1]!)
      if (match[2] !== undefined) filePath = decodeURIComponent(match[2])
    } catch {
      return emptyCatalog(request)
    }
    const discoveryMatched = discoveryMatchedSql(ifNoneMatch)
    let digest: string | undefined
    let archiveBytes: Uint8Array<ArrayBuffer> | null | undefined
    let releaseRow: typeof releases.$inferSelect | null | undefined

    if (filePath === undefined) {
      const fetchArchive = sql`${currentArchive} and not (${discoveryMatched})`
      const needRelease = sql`not (${currentArchive}) and not (${discoveryMatched})`
      const [row] = await db.select({
        version: publicSkills.version,
        discovery: publicSkills.discovery,
        archive: sql`case when ${fetchArchive} then ${publicSkills.archive} end`.mapWith(publicSkills.archive).as("archive"),
        release: releases,
      }).from(publicSkills)
        .leftJoin(releases, and(needRelease, visibleRelease))
        .where(eq(publicSkills.name, name))
      if (!row) return emptyCatalog(request)
      if (row.discovery?.version === row.version) {
        digest = row.discovery.metadata.digest
        const etag = `"${digest}"`
        if (etagMatches(ifNoneMatch, etag)) return notModified(etag)
      }
      archiveBytes = row.archive
      releaseRow = row.release
    } else {
      const hasFile = sql`exists (select 1 from json_each(json_extract(${publicSkills.discovery}, '$.metadata.files')) where value = ${filePath})`
      const needRelease = sql`not (${currentDiscovery}) or (${hasFile} and not (${discoveryMatched}))`
      // The digest covers the whole folder, so only a release without a current one needs every file.
      const files = sql`case when ${currentDiscovery} then (select json_group_object(key, value) from json_each(${releases.files}) where key = ${filePath}) else ${releases.files} end`.mapWith(releases.files).as("files")
      const [row] = await db.select({
        version: publicSkills.version,
        discovery: publicSkills.discovery,
        release: { ...getColumns(releases), files },
      }).from(publicSkills)
        .leftJoin(releases, and(needRelease, visibleRelease))
        .where(eq(publicSkills.name, name))
      if (!row) return emptyCatalog(request)
      if (row.discovery?.version === row.version) {
        if (!row.discovery.metadata.files.includes(filePath)) return emptyCatalog(request)
        digest = row.discovery.metadata.digest
        const etag = `"${digest}"`
        if (etagMatches(ifNoneMatch, etag)) return notModified(etag)
      }
      releaseRow = row.release
    }

    const response = await serveSkills(request, {
      list: () => [],
      async archive() {
        if (filePath !== undefined) return
        if (archiveBytes) return archiveBytes
        // Legacy rows and single-file skills have no stored archive.
        if (releaseRow) {
          const skill = folderSkill(releaseRow)
          if (!digest) digest = await skillDigest(skill)
          return skillArchive(skill)
        }
      },
      async get() {
        if (!releaseRow) return
        const skill = folderSkill(releaseRow)
        if (!digest) digest = await skillDigest(skill)
        return skill
      },
    }, { cacheControl: CATALOG_CACHE_CONTROL })
    if (!digest || response?.status !== 200) return response
    const etag = `"${digest}"`
    if (etagMatches(ifNoneMatch, etag)) return notModified(etag)
    return withEtag(response, etag)
  }

  return serveSkills(request, {
    list: () => publicIndex(db),
    async archive(name) {
      const [row] = await db.select({
        archive: sql`case when ${currentArchive} then ${publicSkills.archive} end`.mapWith(publicSkills.archive),
        release: releases,
      }).from(publicSkills).leftJoin(releases, and(not(currentArchive), visibleRelease))
        .where(eq(publicSkills.name, name))
      if (row?.archive) return row.archive
      // Legacy rows and single-file skills have no stored archive.
      if (row?.release) return skillArchive(folderSkill(row.release))
    },
    async get(name) {
      const [entry] = await publicReleases(db, name)
      return entry && folderSkill(entry.release)
    },
  }, { cacheControl: CATALOG_CACHE_CONTROL })
}
