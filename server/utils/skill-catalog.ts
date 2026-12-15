import { and, eq, isNotNull, not, sql } from "drizzle-orm"
import { type Skill, serveSkills, skillArchive, skillDigest } from "vite-hub/skills"
import { HTTPError } from "h3"
import { validateSkillFolder } from "../../cli/src/skill-folder.mjs"
import type { SkillFolder } from "../../shared/skill-releases.ts"
import { publicSkills, skillReleases as releases } from "../databases/default/everyplace.ts"
import type { Db } from "./everyplace.ts"

export function folderSkill(folder: SkillFolder) {
  try {
    return validateSkillFolder(folder)
  } catch (cause) {
    throw new HTTPError({ status: 400, message: cause instanceof Error ? cause.message : "Invalid skill folder." })
  }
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

export function serveCatalog(db: Db, request: Request) {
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
  }, { cacheControl: "no-store" })
}
