import { createMcpHandler } from "@vite-hub/mcp/runtime"
import { and, eq, isNotNull, not, sql } from "drizzle-orm"
import { type Skill, serveSkills, skillArchive, skillDigest, skillsMcp } from "vite-hub/skills"
import { HTTPError } from "h3"
import { validateSkillFolder } from "../../cli/src/skill-folder.mjs"
import type { SkillFolder } from "../../shared/skill-releases.ts"
import { publicSkills, skillReleases as releases } from "../databases/default/everyplace.ts"
import { etagMatches, sha256, type Db } from "./everyplace.ts"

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
        async handler(uri) {
          const [error, file] = await skill.read(uri)
          if (error) throw new HTTPError({ status: 404, message: "Skill file unavailable." })
          return file
        },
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

export async function serveCatalog(db: Db, request: Request) {
  const { pathname } = new URL(request.url)
  const canRevalidate = request.method === "GET" || request.method === "HEAD"
  const ifNoneMatch = canRevalidate ? request.headers.get("if-none-match") : null

  if (canRevalidate && (pathname === "/.well-known/agent-skills/index.json" || pathname === "/.well-known/skills/index.json")) {
    const entries = await publicIndex(db)
    const summary = entries.map(entry => `${entry.name}:${entry.digest}`).sort().join("\n")
    const etag = `"sha256:${await sha256(summary)}"`
    if (etagMatches(ifNoneMatch, etag)) return notModified(etag)
    return withEtag(await serveSkills(request, {
      list: () => Promise.resolve(entries),
      archive: () => undefined,
      get: () => undefined,
    }, { cacheControl: CATALOG_CACHE_CONTROL }), etag)
  }

  const archiveMatch = canRevalidate ? pathname.match(/^\/\.well-known\/agent-skills\/([^/]+)\.tar\.gz$/) : null
  if (archiveMatch) {
    let name: string
    try { name = decodeURIComponent(archiveMatch[1]!) } catch { return emptyCatalog(request) }
    if (ifNoneMatch) {
      const [meta] = await db.select({ version: publicSkills.version, discovery: publicSkills.discovery })
        .from(publicSkills).where(eq(publicSkills.name, name))
      if (!meta) return emptyCatalog(request)
      if (meta.discovery?.version === meta.version) {
        const etag = `"${meta.discovery.metadata.digest}"`
        if (etagMatches(ifNoneMatch, etag)) return notModified(etag)
      }
    }
    let digest: string | undefined
    const response = await serveSkills(request, {
      list: () => [],
      async archive(skillName) {
        const [row] = await db.select({
          version: publicSkills.version,
          discovery: publicSkills.discovery,
          archive: sql`case when ${currentArchive} then ${publicSkills.archive} end`.mapWith(publicSkills.archive),
          release: releases,
        }).from(publicSkills).leftJoin(releases, and(not(currentArchive), visibleRelease))
          .where(eq(publicSkills.name, skillName))
        if (!row) return
        if (row.discovery?.version === row.version) digest = row.discovery.metadata.digest
        if (row.archive) return row.archive
        // Legacy rows and single-file skills have no stored archive.
        if (row.release) {
          const skill = folderSkill(row.release)
          if (!digest) digest = await skillDigest(skill)
          return skillArchive(skill)
        }
      },
      async get(skillName) {
        const [entry] = await db.select({
          version: publicSkills.version,
          discovery: publicSkills.discovery,
          release: releases,
        }).from(publicSkills).innerJoin(releases, visibleRelease)
          .where(eq(publicSkills.name, skillName))
        if (!entry) return
        const skill = folderSkill(entry.release)
        digest = entry.discovery?.version === entry.version ? entry.discovery.metadata.digest : await skillDigest(skill)
        return skill
      },
    }, { cacheControl: CATALOG_CACHE_CONTROL })
    if (!digest || response?.status !== 200) return response
    const etag = `"${digest}"`
    if (etagMatches(ifNoneMatch, etag)) return notModified(etag)
    return withEtag(response, etag)
  }

  const fileMatch = canRevalidate ? pathname.match(/^\/\.well-known\/(?:agent-skills|skills)\/([^/]+)\/(.+)$/) : null
  if (fileMatch) {
    let name: string
    let filePath: string
    try {
      name = decodeURIComponent(fileMatch[1]!)
      filePath = decodeURIComponent(fileMatch[2]!)
    } catch {
      return emptyCatalog(request)
    }
    if (ifNoneMatch) {
      const [meta] = await db.select({ version: publicSkills.version, discovery: publicSkills.discovery })
        .from(publicSkills).where(eq(publicSkills.name, name))
      if (!meta) return emptyCatalog(request)
      if (meta.discovery?.version === meta.version) {
        if (!meta.discovery.metadata.files.includes(filePath)) return emptyCatalog(request)
        const etag = `"${meta.discovery.metadata.digest}"`
        if (etagMatches(ifNoneMatch, etag)) return notModified(etag)
      }
    }
    let digest: string | undefined
    const response = await serveSkills(request, {
      list: () => [],
      archive: () => undefined,
      async get(skillName) {
        const [entry] = await db.select({
          version: publicSkills.version,
          discovery: publicSkills.discovery,
          release: releases,
        }).from(publicSkills).innerJoin(releases, visibleRelease)
          .where(eq(publicSkills.name, skillName))
        if (!entry) return
        const skill = folderSkill(entry.release)
        digest = entry.discovery?.version === entry.version ? entry.discovery.metadata.digest : await skillDigest(skill)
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
