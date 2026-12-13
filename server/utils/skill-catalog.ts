import { and, eq } from "drizzle-orm"
import { serveSkills } from "vite-hub/skills"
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

export function publicReleases(db: Db, name?: string) {
  return db.select({ release: releases }).from(publicSkills).innerJoin(releases,
    and(eq(releases.itemId, publicSkills.itemId), eq(releases.version, publicSkills.version)))
    .where(name ? eq(publicSkills.name, name) : undefined)
}

export function serveCatalog(db: Db, request: Request) {
  return serveSkills(request, async () => (await publicReleases(db)).map(({ release }) => folderSkill(release)), { cacheControl: "no-store" })
}
